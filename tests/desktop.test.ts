import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, many, one, withDb } from "../src/lib/server/db";
import { resolveSession } from "../src/lib/server/auth/session";
import { createCustodyAccount } from "../src/lib/server/finance/accounts";
import { addDays, isWeekend, todayIstanbul } from "../src/lib/server/finance/dates";
import { memberPositions, valuate } from "../src/lib/server/finance/nav";
import { monthEnd } from "../src/lib/server/reports/build";
import { listMonthlyReports } from "../src/lib/server/reports/closing";
import {
  addMember, closeMonth, desktopLogin, desktopStatus, enterBankBalance, listDesktopMembers, recordDeposit, setupOperator,
} from "../src/lib/server/desktop/service";
import type { Actor } from "../src/lib/server/actor";
import { freshDatabase, META } from "./support/fixtures";

const OWNER = process.env.TEST_OWNER_DATABASE_URL!;
const APP = process.env.DATABASE_URL!;
const PASSWORD = "Kuzen-Fonu-Masaustu-2026!";
const today = todayIstanbul();
const month = (() => { const t = new Date(`${today.slice(0, 7)}-01T00:00:00Z`); t.setUTCMonth(t.getUTCMonth() - 2); return t.toISOString().slice(0, 7); })();
const first = `${month}-01`;
const end = monthEnd(first);
const weekdays = (() => { const out: string[] = []; for (let x = first; x <= end; x = addDays(x, 1)) if (!isWeekend(x)) out.push(x); return out; })();
const day1 = weekdays[1]!;
const day2 = weekdays[6]!;

let actor: Actor;
let tl: string;
let members: { a: string; b: string; op: string };

async function asOwner<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: OWNER });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  await freshDatabase();
});
afterAll(async () => {
  await closePool();
});

describe("Masaüstü kurulumu ve giriş", () => {
  it("tek kullanıcı biçimi yalnızca tablo sahibi rolüyle açılır; uygulama rolü açamaz ve değiştiremez", async () => {
    expect(await desktopStatus()).toEqual({ desktop: false, setupDone: false });
    await expect(setupOperator({ fullName: "Murat Yönetici", password: PASSWORD, passwordConfirm: PASSWORD })).rejects.toThrow(/masaüstü/);
    const app = new pg.Client({ connectionString: APP });
    await app.connect();
    try {
      await expect(app.query("insert into kurulum_ayari (tek_kullanici) values (true)")).rejects.toThrow(/permission denied/);
    } finally {
      await app.end();
    }
    await asOwner((c) => c.query("insert into kurulum_ayari (tek_kullanici) values (true)"));
    await asOwner(async (c) => {
      await expect(c.query("update kurulum_ayari set tek_kullanici = false")).rejects.toThrow(/UPDATE|değiştirilemez/);
      await expect(c.query("insert into kurulum_ayari (tek_kullanici) values (false)")).rejects.toThrow(/duplicate key/);
    });
    expect(await desktopStatus()).toEqual({ desktop: true, setupDone: false });
  });

  it("ilk açılışta yönetici hesabı bir kez oluşturulur; zayıf veya uyuşmayan şifre kabul edilmez", async () => {
    await expect(setupOperator({ fullName: "Murat Yönetici", password: "kisa", passwordConfirm: "kisa" })).rejects.toThrow();
    await expect(setupOperator({ fullName: "Murat Yönetici", password: PASSWORD, passwordConfirm: PASSWORD + "x" })).rejects.toThrow(/aynı değil/);
    await setupOperator({ fullName: "Murat Yönetici", password: PASSWORD, passwordConfirm: PASSWORD });
    await expect(setupOperator({ fullName: "Başka Biri", password: PASSWORD, passwordConfirm: PASSWORD })).rejects.toThrow(/zaten kurulmuş/);
    expect(await desktopStatus()).toEqual({ desktop: true, setupDone: true });
  });

  it("şifreyle giriş; 5 hatalı denemede kilit", async () => {
    const bad = await desktopLogin("yanlis-sifre-123456", META);
    expect(bad).toEqual({ ok: false, message: "Şifre hatalı." });
    const ok = await desktopLogin(PASSWORD, META);
    if (!ok.ok) throw new Error(ok.message);
    const a = await resolveSession(ok.sessionToken, META);
    expect(a).not.toBeNull();
    actor = a!;
    for (let i = 0; i < 5; i += 1) await desktopLogin("yanlis-sifre-123456", META);
    const locked = await desktopLogin(PASSWORD, META);
    expect(locked.ok).toBe(false);
    if (!locked.ok) expect(locked.message).toMatch(/kilit|dakika/i);
    // Açık oturum etkilenmez.
    expect(await resolveSession(ok.sessionToken, META)).not.toBeNull();
  });
});

describe("Masaüstü: üye, para girişi, ay sonu kapanışı", () => {
  it("üye eklenir (giriş yapamaz); aynı adla ikinci üye eklenmez", async () => {
    tl = await createCustodyAccount(actor, { name: "Fon TL hesabı", institutionName: "Ziraat Bankası", assetType: "TRY" });
    const a = await addMember(actor, { fullName: "Ali Kuzen", phone: "0555 000 00 00" });
    const b = await addMember(actor, { fullName: "Ayşe Kuzen" });
    await expect(addMember(actor, { fullName: "ali kuzen" })).rejects.toThrow(/zaten var/);
    const list = await listDesktopMembers(actor);
    expect(list.map((m) => m.fullName)).toEqual(["Ali Kuzen", "Ayşe Kuzen", "Murat Yönetici"]);
    members = { a, b, op: list.find((m) => m.isOperator)!.memberId };
    // Üye hesaplarıyla giriş yapılamaz (şifre özeti hiçbir şifreyle eşleşmez).
    const hashes = await withDb((db) => many<{ h: string }>(db, "select password_hash as h from users where email like 'uye-%@kaf.yerel'"));
    expect(hashes.map((x) => x.h)).toEqual(["!giris-yok", "!giris-yok"]);
  });

  it("para girişi tek adımda kaydedilir, onaylanır ve birime çevrilir; yönetici kendi parasını da girer", async () => {
    await expect(recordDeposit(actor, { memberId: members.a, custodyAccountId: tl, amount: "4999,99", date: day1 })).rejects.toThrow(/en az 5.000/);
    const r1 = await recordDeposit(actor, { memberId: members.a, custodyAccountId: tl, amount: "10000", date: day1 });
    expect(r1.outcome.status).toBe("birime_donustu");
    expect(r1.message).toMatch(/Ali Kuzen için 10.000,00 TL kaydedildi ve .* birime çevrildi/);
    await recordDeposit(actor, { memberId: members.b, custodyAccountId: tl, amount: "20000", date: day1 });
    await recordDeposit(actor, { memberId: members.op, custodyAccountId: tl, amount: "5000", date: day2 });
    const pos = await withDb(async (db) => memberPositions(db, await valuate(db, end, "sonra"), "sonra"));
    const val = Object.fromEntries(pos.map((p) => [p.fullName, p.displayValue.toFixed(2)]));
    expect(val).toEqual({ "Ali Kuzen": "10000.00", "Ayşe Kuzen": "20000.00", "Murat Yönetici": "5000.00" });
    // Her adım denetim kaydında; e-posta kuyruğuna bir şey yazılmaz.
    const actions = await withDb((db) => many<{ action: string }>(db, "select action from audit_log where action like 'para_yatirma%' order by seq"));
    expect(actions.map((x) => x.action)).toEqual(["para_yatirma_bildirildi", "para_yatirma_onaylandi", "para_yatirma_bildirildi", "para_yatirma_onaylandi", "para_yatirma_bildirildi", "para_yatirma_onaylandi"]);
    expect((await withDb((db) => one<{ n: number }>(db, "select count(*)::int as n from email_outbox"))).n).toBe(0);
  });

  it("banka bakiyesi girilmeden veya tutmazken ay kapanmaz; tutunca kapanır ve o aya kayıt yazılamaz", async () => {
    await expect(closeMonth(actor, month)).rejects.toThrow(/Mutabakat tamam değil.*Banka bakiyeleri/);
    const wrong = await enterBankBalance(actor, { custodyAccountId: tl, date: end, balance: "34999,99" });
    expect(wrong).toEqual({ ledger: "35000", entered: "34999.99", matches: false });
    await expect(closeMonth(actor, month)).rejects.toThrow(/Mutabakat tamam değil/);
    const right = await enterBankBalance(actor, { custodyAccountId: tl, date: end, balance: "35000,00" });
    expect(right.matches).toBe(true);
    await closeMonth(actor, month);
    const reports = await listMonthlyReports(actor);
    expect(reports[0]).toMatchObject({ status: "onaylandi" });
    const period = await withDb((db) => one<{ status: string }>(db, "select status from periods where month = $1", [first]));
    expect(period.status).toBe("kapali");
    await expect(recordDeposit(actor, { memberId: members.a, custodyAccountId: tl, amount: "5000", date: day2 })).rejects.toThrow(/kapandı|kapalı/);
    // Girilmiş bakiye kaydı değiştirilemez.
    await withDb(async (db) => {
      await expect(db.query("update bank_balance_entries set balance = 1")).rejects.toThrow();
      await expect(db.query("delete from bank_balance_entries")).rejects.toThrow();
    });
  });
});
