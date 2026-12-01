import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, many, one, withDb } from "../src/lib/server/db";
import { grantPermission } from "../src/lib/server/members/admin";
import { confirmDeposit, createDepositNotice } from "../src/lib/server/finance/deposits";
import { cancelExpense, createExpense, createIncome, decideExpense, decideIncome } from "../src/lib/server/finance/expenses";
import { getSnapshot } from "../src/lib/server/finance/nav";
import {
  bankReconciliationCheck, importStatement, matchLineManually, rematchOpenLines, resolveReview, reviewQueue, reviewQueueCheck,
} from "../src/lib/server/finance/statements";
import { D, type Dec } from "../src/lib/server/finance/money";
import { freshDatabase } from "./support/fixtures";
import { deposit, evidence, ledgerTotals, memberValueOf, pastWeekdays, positions, setupFund, stepUp, unitsOf, type Fund } from "./support/finance";

let fund: Fund;
let A: Fund["members"][number], B: Fund["members"][number], C: Fund["members"][number];
const d = pastWeekdays(8);
const tl = (v: Dec) => v.toDecimalPlaces(2, D.ROUND_HALF_EVEN).toFixed(2);
const tr = (iso: string) => iso.split("-").reverse().join(".");
const refs: Record<string, string> = {};

async function codeTotal(code: string): Promise<string> {
  return new D(new Map((await ledgerTotals()).map((r) => [r.code, r.tl])).get(code)!).toFixed(2);
}

function csv(rows: [string, string, string, string][]): { data: Buffer; originalName: string } {
  const body = ["İşlem Tarihi;Açıklama;Tutar;Bakiye", ...rows.map((r) => `${tr(r[0])};${r[1]};${r[2]};${r[3]}`)].join("\n");
  return { data: Buffer.from(body, "utf8"), originalName: "ekstre.csv" };
}

beforeAll(async () => {
  await freshDatabase();
  fund = await setupFund();
  [A, B, C] = fund.members as [typeof A, typeof B, typeof C];
  await stepUp(fund.admin);
  await grantPermission(fund.admin.actor, fund.deputy.user.memberId, { permission: "ekstre_inceleme", validUntil: null, reason: "Test için görev yetkisi" });
});
afterAll(closePool);

describe("Senaryo 14: giderlerin NAV'a etkisi", () => {
  it("A ve B 100.000'er TL yatırır; 1.000 TL gider (çift onaylı) NAV'ı 199.000'e, birim fiyatını 995'e düşürür", async () => {
    refs.A = (await deposit(fund, A, "100000", d[0]!)).reference;
    refs.B = (await deposit(fund, B, "100000", d[0]!)).reference;
    await stepUp(fund.admin);
    const id = await createExpense(fund.admin.actor, { date: d[1]!, amount: "1000,00", accountCode: "5101", cashAccountId: fund.tryAccount, description: "Banka hesap işletim ücreti", evidence: evidence() });
    // Onaylanmadan defterde yok, NAV değişmez.
    expect(tl((await positions(d[1]!)).v.nav)).toBe("200000.00");
    await stepUp(fund.deputy);
    await decideExpense(fund.deputy.actor, id, "onay");
    const { v } = await positions(d[1]!);
    expect(tl(v.nav)).toBe("199000.00");
    expect(tl(v.nav.div(v.unitsOutstanding))).toBe("995.00");
    expect(tl(await memberValueOf(A.user.memberId, d[1]!))).toBe("99500.00");
    expect(await codeTotal("5101")).toBe("1000.00");
  });

  it("gider sonrası katılan C, düşmüş birim fiyatından birim alır; eski üyelerin hakkı değişmez", async () => {
    refs.C = (await deposit(fund, C, "99500", d[2]!)).reference;
    expect((await unitsOf(C.user.memberId)).toFixed()).toBe("100");
    expect(tl(await memberValueOf(A.user.memberId, d[2]!))).toBe("99500.00");
    const { v, list } = await positions(d[2]!);
    expect(tl(list.reduce((a, p) => a.plus(p.value), new D(0)))).toBe(tl(v.nav));
  });

  it("NAV'ı kesinleşmiş bir güne gider yazılamaz (tarihsel düzeltme Aşama 4'te)", async () => {
    await stepUp(fund.admin);
    await expect(createExpense(fund.admin.actor, { date: d[1]!, amount: "10", accountCode: "5199", cashAccountId: fund.tryAccount, description: "Geç gelen masraf" }))
      .rejects.toThrow(/NAV kesinleşti/);
  });
});

describe("Senaryo 18: çift onay", () => {
  it("gideri giren kişi onaylayamaz; reddedilen ve iptal edilen gider deftere yazılmaz", async () => {
    await stepUp(fund.admin);
    const id = await createExpense(fund.admin.actor, { date: d[3]!, amount: "50", accountCode: "5199", cashAccountId: fund.tryAccount, description: "Kendi onayı denemesi" });
    await stepUp(fund.admin);
    await expect(decideExpense(fund.admin.actor, id, "onay")).rejects.toThrow(/Kendi girdiğiniz/);
    await decideExpense(fund.deputy.actor, id, "red", "Belge yok");
    await stepUp(fund.admin);
    const id2 = await createExpense(fund.admin.actor, { date: d[3]!, amount: "60", accountCode: "5199", cashAccountId: fund.tryAccount, description: "İptal denemesi" });
    await cancelExpense(fund.admin.actor, id2);
    expect(await codeTotal("5199")).toBe("0.00");
  });

  it("veritabanı, ikinci yetkilinin onay kaydı olmadan gideri 'uygulandı' yapmayı reddeder", async () => {
    await stepUp(fund.admin);
    const id = await createExpense(fund.admin.actor, { date: d[3]!, amount: "70", accountCode: "5199", cashAccountId: fund.tryAccount, description: "Doğrudan veritabanı denemesi" });
    const entry = await withDb((db) => one<{ id: string }>(db, "select id from journal_entries limit 1"));
    await expect(withDb((db) => db.query("update expenses set status = 'uygulandi', journal_entry_id = $2 where id = $1", [id, entry.id])))
      .rejects.toThrow(/ikinci yetkilinin onayı/);
    // Kendi onayını yazmak da işe yaramaz.
    await withDb(async (db) => {
      await db.query("begin");
      try {
        await db.query("insert into approvals (subject_type, subject_id, subject_created_by, approver_id, decision, decided_at) values ('expense', $1, $2, $2, 'onay', now())", [id, fund.admin.actor.userId])
          .catch(() => undefined);
      } finally {
        await db.query("rollback");
      }
    });
    await expect(withDb((db) => db.query("update expenses set status = 'uygulandi', journal_entry_id = $2 where id = $1", [id, entry.id])))
      .rejects.toThrow(/ikinci yetkilinin onayı/);
    await cancelExpense(fund.admin.actor, id);
  });
});

describe("Senaryo 8: banka ekstresi eşleştirme", () => {
  let statementLines: { id: string; description: string; amount: string }[] = [];

  it("ekstre yüklenir: referanslı ve referanssız katkılar ile gider otomatik eşleşir; bilinmeyen giriş 2001'e yazılır", async () => {
    const before = (await positions(d[3]!)).v.nav;
    await stepUp(fund.deputy);
    const r = await importStatement(fund.deputy.actor, {
      custodyAccountId: fund.tryAccount,
      file: csv([
        [d[0]!, `FAST ${refs.A} A KUZEN`, "100.000,00", "100.000,00"],
        [d[0]!, "HAVALE B KUZEN", "100.000,00", "200.000,00"],
        [d[1]!, "HESAP ISLETIM UCRETI", "-1.000,00", "199.000,00"],
        [d[2]!, `EFT ${refs.C!.replace(/-/g, " ")}`, "99.500,00", "298.500,00"],
        [d[3]!, "GELEN HAVALE BILINMEYEN", "250,00", "298.750,00"],
        [d[3]!, "EFT MASRAFI", "-7,50", "298.742,50"],
      ]),
    });
    expect(r).toMatchObject({ lines: 6, duplicates: 0, matched: 4, tanimsiz: 1, review: 1 });
    statementLines = await withDb((db) => many(db, "select id, description, amount::text from statement_lines order by line_no"));
    const matches = await withDb((db) => many<{ description: string; target_type: string }>(
      db, "select l.description, m.target_type from statement_matches m join statement_lines l on l.id = m.statement_line_id order by l.line_no",
    ));
    expect(matches.map((m) => m.target_type)).toEqual(["deposit_notice", "deposit_notice", "expense", "deposit_notice", "tanimsiz"]);
    // Bilinmeyen para bankada ve 2001'de; NAV değişmez.
    expect(await codeTotal("2001")).toBe("-250.00");
    expect(tl((await positions(d[3]!)).v.nav)).toBe(tl(before));
    expect((await reviewQueue(fund.deputy.actor)).map((x) => x.review_reason)).toEqual(["tanimsiz_giris", "eslesmedi"]);
  });

  it("aynı dosya ikinci kez yüklenemez", async () => {
    await stepUp(fund.deputy);
    const f = csv([[d[0]!, `FAST ${refs.A} A KUZEN`, "100.000,00", "100.000,00"]]);
    await importStatement(fund.deputy.actor, { custodyAccountId: fund.tryAccount, file: f }).catch(() => undefined);
    await expect(importStatement(fund.deputy.actor, { custodyAccountId: fund.tryAccount, file: f })).rejects.toThrow(/zaten yüklenmiş/);
  });

  it("banka mutabakatı farkı gösterir; masraf gider olarak girilip yeniden eşleştirilince fark kapanır", async () => {
    const bad = await withDb((db) => bankReconciliationCheck(db, d[3]!));
    expect(bad.ok).toBe(false);
    expect(bad.detail).toMatch(/banka 298\.742,50 TL, defter 298\.750,00 TL/);
    await stepUp(fund.admin);
    const id = await createExpense(fund.admin.actor, { date: d[3]!, amount: "7,50", accountCode: "5199", cashAccountId: fund.tryAccount, description: "EFT masrafı" });
    await stepUp(fund.deputy);
    await decideExpense(fund.deputy.actor, id, "onay");
    await stepUp(fund.deputy);
    expect((await rematchOpenLines(fund.deputy.actor)).matched).toBe(1);
    expect((await withDb((db) => bankReconciliationCheck(db, d[3]!))).ok).toBe(true);
  });

  it("tanımsız giriş, gerçek bir kayda bağlanmadan kapatılamaz", async () => {
    const item = (await reviewQueue(fund.deputy.actor))[0]!;
    await expect(resolveReview(fund.deputy.actor, item.review_id!, "Sonra bakılacak")).rejects.toThrow(/2001/);
  });

  it("aynı tutarda bildirim onaylanınca tanımsız satıra bağlanır: para iki kez sayılmaz, 2001 sıfırlanır", async () => {
    const n = await createDepositNotice(A.actor, { custodyAccountId: fund.tryAccount, amount: "250", date: d[3]!, receipt: evidence() });
    await stepUp(fund.admin);
    const r = await confirmDeposit(fund.admin.actor, n.id, { valueDate: d[3]!, actualAmount: "250" });
    expect(r.status).toBe("birime_donustu");
    expect(await codeTotal("2001")).toBe("0.00");
    const rc = await withDb((db) => bankReconciliationCheck(db, d[3]!)); expect(rc.detail ?? "").toBe(""); expect(rc.ok).toBe(true);
    expect((await withDb((db) => reviewQueueCheck(db, d[3]!))).ok).toBe(true);
    const snap = await withDb((db) => getSnapshot(db, d[3]!));
    expect(snap).not.toBeNull();
    // Toplam haklar = NAV, defter bankayla aynı.
    expect(await codeTotal("1001")).toBe("298742.50");
  });

  it("çakışan dönemli ikinci ekstrede eski satırlar mükerrer işaretlenir; yeni bilinmeyen giriş gelir olarak bağlanır", async () => {
    await stepUp(fund.deputy);
    const r = await importStatement(fund.deputy.actor, {
      custodyAccountId: fund.tryAccount,
      file: csv([
        [d[3]!, "GELEN HAVALE BILINMEYEN", "250,00", "298.750,00"],
        [d[3]!, "EFT MASRAFI", "-7,50", "298.742,50"],
        [d[4]!, "MEVDUAT FAIZI", "500,00", "299.242,50"],
      ]),
    });
    expect(r).toMatchObject({ lines: 3, duplicates: 2, matched: 0, tanimsiz: 1, review: 0 });
    const line = (await reviewQueue(fund.deputy.actor))[0]!;
    expect(line.description).toBe("MEVDUAT FAIZI");
    const navBefore = (await positions(d[4]!)).v.nav;
    await stepUp(fund.admin);
    await expect(createIncome(fund.admin.actor, { date: d[4]!, amount: "400", cashAccountId: fund.tryAccount, description: "Faiz", statementLineId: line.id }))
      .rejects.toThrow(/aynı olmalı/);
    await stepUp(fund.admin);
    const inc = await createIncome(fund.admin.actor, { date: d[4]!, amount: "500", cashAccountId: fund.tryAccount, description: "Mevduat faizi", statementLineId: line.id });
    await stepUp(fund.deputy);
    await decideIncome(fund.deputy.actor, inc, "onay");
    expect(await codeTotal("2001")).toBe("0.00");
    expect(await codeTotal("4001")).toBe("-500.00");
    expect(await codeTotal("1001")).toBe("299242.50");
    expect(tl((await positions(d[4]!)).v.nav.minus(navBefore))).toBe("500.00");
    expect(await reviewQueue(fund.deputy.actor)).toHaveLength(0);
  });

  it("elle eşleştirme: zaten bağlı satır ve tutarı tutmayan kayıt reddedilir", async () => {
    const expenseId = (await withDb((db) => one<{ id: string }>(db, "select id from expenses where status = 'uygulandi' order by created_at limit 1"))).id;
    await stepUp(fund.deputy);
    await expect(matchLineManually(fund.deputy.actor, statementLines[0]!.id, "expense", expenseId)).rejects.toThrow(/zaten bir kayda bağlı/);
  });

  it("tanımsız satır, parayı ayrıca deftere yazmış bir kayda elle bağlanınca tanımsız giriş ters kayıtla kapanır", async () => {
    await stepUp(fund.deputy);
    await importStatement(fund.deputy.actor, { custodyAccountId: fund.tryAccount, file: csv([[d[5]!, "KIRA GELIRI", "300,00", "299.542,50"]]) });
    expect(await codeTotal("2001")).toBe("-300.00");
    // Gelir ekstre satırı seçilmeden girilip onaylanır: para defterde iki kez görünür, mutabakat bozulur.
    await stepUp(fund.admin);
    const inc = await createIncome(fund.admin.actor, { date: d[5]!, amount: "300", cashAccountId: fund.tryAccount, description: "Kira geliri" });
    await stepUp(fund.deputy);
    await decideIncome(fund.deputy.actor, inc, "onay");
    expect((await withDb((db) => bankReconciliationCheck(db, d[5]!))).ok).toBe(false);
    const line = (await reviewQueue(fund.deputy.actor))[0]!;
    await stepUp(fund.deputy);
    await matchLineManually(fund.deputy.actor, line.id, "income", inc);
    expect(await codeTotal("2001")).toBe("0.00");
    expect(await codeTotal("1001")).toBe("299542.50");
    expect((await withDb((db) => bankReconciliationCheck(db, d[5]!))).ok).toBe(true);
    expect(await reviewQueue(fund.deputy.actor)).toHaveLength(0);
    const kinds = await withDb((db) => many<{ kind: string }>(db, "select kind from journal_entries where source_type like 'statement_line%' order by entry_no"));
    expect(kinds.map((k) => k.kind)).toEqual(["tanimsiz_giris", "tanimsiz_giris", "tanimsiz_giris", "tanimsiz_kapama"]);
  });

  it("yetkisi olmayan üye ekstre yükleyemez", async () => {
    await expect(importStatement(A.actor, { custodyAccountId: fund.tryAccount, file: csv([[d[0]!, "x", "1,00", "1,00"]]) })).rejects.toThrow();
  });

  it("ekstre kayıtları değiştirilemez ve silinemez (veritabanı)", async () => {
    await expect(withDb((db) => db.query("update statement_lines set amount = 1"))).rejects.toThrow();
    await expect(withDb((db) => db.query("delete from statement_matches"))).rejects.toThrow();
    await expect(withDb((db) => db.query("update review_items set reason = 'mukerrer'"))).rejects.toThrow();
  });
});
