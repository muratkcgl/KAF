import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, one, withDb } from "../src/lib/server/db";
import { advanceClockForTests, resetClockForTests } from "../src/lib/server/clock";
import { createExpense, decideExpense } from "../src/lib/server/finance/expenses";
import { limitAt, limitOverview, setLimit } from "../src/lib/server/finance/limits";
import { processPending } from "../src/lib/server/finance/pending";
import {
  approvePayout, approveWithdrawal, cancelWithdrawal, createPayout, redemptionFor, rejectWithdrawal, requestWithdrawal,
} from "../src/lib/server/finance/withdrawals";
import { getSnapshot } from "../src/lib/server/finance/nav";
import { todayIstanbul } from "../src/lib/server/finance/dates";
import { D, type Dec } from "../src/lib/server/finance/money";
import { freshDatabase, login } from "./support/fixtures";
import { deposit, evidence, ledgerTotals, pastWeekdays, positions, setupFund, stepUp, unitsOf, type Fund, type Person } from "./support/finance";

let fund: Fund;
let A: Person, B: Person, C: Person;
const d = pastWeekdays(2, 10);
const tl = (v: Dec) => v.toDecimalPlaces(2, D.ROUND_HALF_EVEN).toFixed(2);
const DAY = 24 * 3600_000 + 60_000;

async function code(c: string): Promise<Dec> {
  return new D(new Map((await ledgerTotals()).map((r) => [r.code, r.tl])).get(c)!);
}

/** Saat ilerleyince oturumlar düşer; herkes yeniden girer. */
async function nextDay() {
  advanceClockForTests(DAY);
  for (const p of [fund.admin, fund.deputy, ...fund.members]) {
    if ((await memberStatus(p)) !== "ayrildi") p.actor = (await login(p.user)).actor;
  }
}

async function memberStatus(p: Person): Promise<string> {
  return withDb(async (db) => (await one<{ status: string }>(db, "select status from members where id = $1", [p.user.memberId])).status);
}

beforeAll(async () => {
  await freshDatabase();
  fund = await setupFund();
  [A, B, C] = fund.members as [Person, Person, Person];
  await deposit(fund, A, "100000", d[0]!);
  await deposit(fund, B, "100000", d[0]!);
  await deposit(fund, C, "50000", d[0]!);
  // Birim fiyatını küsuratlı yapan gider: NAV 249.666,67 TL, 250 birim.
  await stepUp(fund.admin);
  const e = await createExpense(fund.admin.actor, { date: d[1]!, amount: "333,33", accountCode: "5199", cashAccountId: fund.tryAccount, description: "Küsurat yaratan gider" });
  await stepUp(fund.deputy);
  await decideExpense(fund.deputy.actor, e, "onay");
});
afterAll(async () => {
  resetClockForTests();
  await closePool();
});

describe("Hesap kuralları (saf fonksiyon)", () => {
  it("kısmi çekimde birim fon lehine yukarı, tam çekimde tutar kuruşta aşağı yuvarlanır", () => {
    const nav = new D("249666.67"), U = new D(250);
    const k = redemptionFor("kismi", nav, U, new D(100), new D(10000));
    expect(k.amount.toFixed()).toBe("10000");
    expect(k.units.times(nav).div(U).gte(10000)).toBe(true);
    expect(k.units.decimalPlaces()).toBeLessThanOrEqual(18);
    const t = redemptionFor("tam", nav, U, new D(50), null);
    expect(t.amount.toFixed()).toBe("49933.33");
    expect(() => redemptionFor("kismi", nav, U, new D(1), new D(5000))).toThrow(/aşıyor/);
  });
});

describe("Limitler ve 24 saat kuralı", () => {
  it("kuruluş limitleri: ödeme 5.000, alım-satım 10.000, gider 1.000 TL; uygulama rolü anında geçerli limit yazamaz", async () => {
    const seed = await withDb((db) => db.query<{ tx_type: string; m: string }>(
      "select tx_type, max_amount::text as m from approval_policies where created_by is null and reason like 'Kuruluş%' order by tx_type",
    ));
    expect(seed.rows).toEqual([{ tx_type: "alim_satim", m: "10000.00000000" }, { tx_type: "gider", m: "1000.00000000" }, { tx_type: "odeme", m: "5000.00000000" }]);
    await expect(withDb((db) => db.query(
      "insert into approval_policies (tx_type, max_amount, effective_at, reason, created_by, created_at) values ('gider', 1e9, now(), 'hemen', null, now())",
    ))).rejects.toThrow(/24 saat/);
    // Kuruluş limiti, test limitinden önceki anda geçerli olandır ve aşan tutarı reddeder.
    await withDb(async (db) => {
      expect((await limitAt(db, "gider", new Date("2026-01-01T12:00:00+03:00")))!.toFixed()).toBe("1000");
    });
  });

  it("limit değişikliği gerekçesiz yapılamaz, 24 saat sonra yürürlüğe girer, veritabanı da erken yürürlüğü reddeder", async () => {
    await stepUp(fund.admin);
    await expect(setLimit(fund.admin.actor, "odeme", "5000", "")).rejects.toThrow(/Gerekçe/);
    await stepUp(fund.admin);
    const { effectiveAt } = await setLimit(fund.admin.actor, "odeme", "5000", "Tek seferde en fazla 5.000 TL ödeme");
    expect(effectiveAt.getTime() - Date.now()).toBeGreaterThan(23.9 * 3600_000);
    const o = await limitOverview(fund.admin.actor);
    const odeme = o.current.find((c) => c.type === "odeme")!;
    expect(odeme.current!.max_amount).toBe("1000000000000.00000000");
    expect(odeme.pending).toHaveLength(1);
    await expect(withDb((db) => db.query(
      "insert into approval_policies (tx_type, max_amount, effective_at, reason, created_by, created_at) values ('gider', 1, now(), 'hemen', $1, now())", [fund.admin.actor.userId],
    ))).rejects.toThrow(/approval_policies/);
    await expect(withDb((db) => db.query("update approval_policies set max_amount = 1"))).rejects.toThrow();
  });
});

describe("Senaryo 9: kısmi para çekme", () => {
  let wid: string;
  let bBefore: Dec;

  it("A 10.000 TL ister; onay gününün gün sonu NAV'ı beklenir", async () => {
    wid = await requestWithdrawal(A.actor, { kind: "kismi", amount: "10000" });
    await expect(requestWithdrawal(A.actor, { kind: "kismi", amount: "1" })).rejects.toThrow(/Sonuçlanmamış/);
    await stepUp(fund.admin);
    const r = await approveWithdrawal(fund.admin.actor, wid);
    expect(r.status).toBe("bekliyor");
    expect(await withDb((db) => one<{ s: string }>(db, "select status as s from withdrawal_requests where id = $1", [wid]))).toEqual({ s: "onaylandi" });
  });

  it("gün bitince itfa: birim yukarı yuvarlanır, 10.000 TL üyelere ödenecek hesabına geçer, kalanların hakkı azalmaz", async () => {
    const today = todayIstanbul();
    await nextDay();
    bBefore = (await positions(today, "once")).byMember.get(B.user.memberId)!.value;
    const r = await processPending(fund.admin.actor);
    expect(r).toMatchObject({ units: 0, redeemed: 1 });
    const snap = (await withDb((db) => getSnapshot(db, today)))!;
    const units = new D(10000).times(snap.units_outstanding).div(snap.nav).toDecimalPlaces(18, D.ROUND_CEIL);
    expect((await unitsOf(A.user.memberId)).toFixed()).toBe(new D(100).minus(units).toFixed());
    expect(tl((await code("2101")).negated())).toBe("10000.00");
    const after = await positions(today, "sonra");
    const bAfter = after.byMember.get(B.user.memberId)!.value;
    expect(bAfter.gte(bBefore)).toBe(true);
    expect(bAfter.minus(bBefore).lt("0.000001")).toBe(true);
    expect(tl(after.list.reduce((a, p) => a.plus(p.value), new D(0)))).toBe(tl(after.v.nav));
    expect(tl(after.v.nav)).toBe(tl(new D("249666.67").minus(10000)));
  });

  it("ödeme: limit (artık yürürlükte) aşılırsa reddedilir; ödemeyi giren onaylayamaz; iki parça ödemeyle kapanır", async () => {
    await stepUp(fund.deputy);
    await expect(createPayout(fund.deputy.actor, { withdrawalId: wid, cashAccountId: fund.tryAccount, amount: "6000", valueDate: todayIstanbul(), evidence: evidence() }))
      .rejects.toThrow(/üst limit 5\.000,00 TL/);
    await stepUp(fund.deputy);
    await expect(createPayout(fund.deputy.actor, { withdrawalId: wid, cashAccountId: fund.tryAccount, amount: "5000", valueDate: todayIstanbul(), evidence: null }))
      .rejects.toThrow(/dekont/);
    await stepUp(fund.deputy);
    const p1 = await createPayout(fund.deputy.actor, { withdrawalId: wid, cashAccountId: fund.tryAccount, amount: "5000", valueDate: todayIstanbul(), evidence: evidence() });
    await stepUp(fund.deputy);
    const p2 = await createPayout(fund.deputy.actor, { withdrawalId: wid, cashAccountId: fund.tryAccount, amount: "5000", valueDate: todayIstanbul(), evidence: evidence() });
    await stepUp(fund.deputy);
    await expect(createPayout(fund.deputy.actor, { withdrawalId: wid, cashAccountId: fund.tryAccount, amount: "0,01", valueDate: todayIstanbul(), evidence: evidence() }))
      .rejects.toThrow(/kalan tutar 0,00/);
    await stepUp(fund.deputy);
    await expect(approvePayout(fund.deputy.actor, p1)).rejects.toThrow(/Kendi girdiğiniz/);
    await stepUp(fund.admin);
    await approvePayout(fund.admin.actor, p1);
    await stepUp(fund.admin);
    await approvePayout(fund.admin.actor, p2);
    expect((await code("2101")).isZero()).toBe(true);
    expect(await withDb((db) => one<{ s: string }>(db, "select status as s from withdrawal_requests where id = $1", [wid]))).toEqual({ s: "odendi" });
    expect(tl(await code("1001"))).toBe("239666.67");
  });

  it("veritabanı: ödenmiş çekime yeni ödeme girilemez, uygulanmış ödeme değiştirilemez", async () => {
    await expect(withDb((db) => db.query(
      "insert into payouts (withdrawal_request_id, cash_custody_account_id, amount, value_date, created_by) values ($1, $2, 1, current_date, $3)",
      [wid, fund.tryAccount, fund.deputy.actor.userId],
    ))).rejects.toThrow(/itfa edilmiş ve ödenmemiş/);
    await expect(withDb((db) => db.query("update payouts set status = 'iptal' where withdrawal_request_id = $1", [wid]))).rejects.toThrow(/sonuçlanmış/);
  });
});

describe("Senaryo 10: üyelikten tam çıkış", () => {
  let wid: string;

  it("C 'tümü' ister; onayla 'ayrılıyor' olur; itfada bütün birimleri, kuruşta aşağı yuvarlanmış tutarla itfa edilir", async () => {
    const before = await unitsOf(C.user.memberId);
    wid = await requestWithdrawal(C.actor, { kind: "tam" });
    await stepUp(fund.admin);
    await approveWithdrawal(fund.admin.actor, wid);
    expect(await memberStatus(C)).toBe("ayriliyor");
    const today = todayIstanbul();
    await nextDay();
    const r = await processPending(fund.deputy.actor);
    expect(r.redeemed).toBe(1);
    const snap = (await withDb((db) => getSnapshot(db, today)))!;
    const expected = before.times(snap.nav).div(snap.units_outstanding).toDecimalPlaces(2, D.ROUND_FLOOR);
    expect((await unitsOf(C.user.memberId)).isZero()).toBe(true);
    expect((await code("2101")).negated().toFixed(2)).toBe(expected.toFixed(2));
    // Kuruş altı fark fonda kalır: kalan üyelerin değerleri toplamı = NAV.
    const after = await positions(today, "sonra");
    expect(tl(after.list.reduce((a, p) => a.plus(p.value), new D(0)))).toBe(tl(after.v.nav));
  });

  it("ödeme tamamlanınca C 'ayrıldı' olur", async () => {
    const due = (await code("2101")).negated();
    const half = due.div(2).toDecimalPlaces(2, D.ROUND_FLOOR);
    // Limit 5.000: ödeme birden çok parçaya bölünür.
    let left = due;
    while (left.gt(0)) {
      const part = D.min(left, new D(5000));
      await stepUp(fund.admin);
      const p = await createPayout(fund.admin.actor, { withdrawalId: wid, cashAccountId: fund.tryAccount, amount: part.toFixed(2).replace(".", ","), valueDate: todayIstanbul(), evidence: evidence() });
      await stepUp(fund.deputy);
      await approvePayout(fund.deputy.actor, p);
      left = left.minus(part);
    }
    expect(half.gt(0)).toBe(true);
    expect((await code("2101")).isZero()).toBe(true);
    expect(await memberStatus(C)).toBe("ayrildi");
  });
});

describe("Onaylanmış ama itfa edilemeyen talep", () => {
  it("gün sonu değeri istenen tutarın altındaysa itfa beklemede kalır; gerekçeyle reddedilebilir", async () => {
    const wid = await requestWithdrawal(B.actor, { kind: "kismi", amount: "150000" });
    await stepUp(fund.admin);
    await approveWithdrawal(fund.admin.actor, wid);
    await nextDay();
    const r = await processPending(fund.admin.actor);
    expect(r.redeemed).toBe(0);
    expect(r.waiting[0]!.reason).toMatch(/aşıyor/);
    await rejectWithdrawal(fund.admin.actor, wid, "Değer yetmedi; daha düşük tutarla yenilenecek");
    const w2 = await requestWithdrawal(B.actor, { kind: "kismi", amount: "100" });
    await cancelWithdrawal(B.actor, w2);
  });
});
