import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, one, withDb } from "../src/lib/server/db";
import { advanceClockForTests, resetClockForTests } from "../src/lib/server/clock";
import { castVote } from "../src/lib/server/governance/proposals";
import {
  cancelInvestment, createContribution, createDisposal, createInvestment, createPurchase, createRefund, createValuation, decideContribution,
  decideDisposal, decidePurchase, decideRefund, decideValuation, investmentDetail, listInvestments, poolClaims,
} from "../src/lib/server/finance/investments";
import { createExpense, decideExpense } from "../src/lib/server/finance/expenses";
import { processPending } from "../src/lib/server/finance/pending";
import { addDays, todayIstanbul } from "../src/lib/server/finance/dates";
import { D, type Dec } from "../src/lib/server/finance/money";
import { freshDatabase, login } from "./support/fixtures";
import { deposit, evidence, ledgerTotals, pastWeekdays, positions, setupFund, stepUp, unitsOf, type Fund, type Person } from "./support/finance";

let fund: Fund;
let A: Person, B: Person, C: Person;
let everyone: Person[];
const d = pastWeekdays(1, 10);
const today = () => todayIstanbul();

async function nav(): Promise<Dec> {
  return (await positions(today(), "sonra")).v.nav;
}
async function units(): Promise<Dec> {
  return (await positions(today(), "sonra")).v.unitsOutstanding;
}
async function code(c: string): Promise<Dec> {
  return new D(new Map((await ledgerTotals()).map((r) => [r.code, r.tl])).get(c) ?? "0");
}
async function invRow(id: string) {
  return (await listInvestments(A.actor)).find((x) => x.id === id)!;
}

/** Herkes evet der: yatırım üye oylamasıyla kabul edilir. */
async function approveByVote(investmentId: string) {
  const r = await invRow(investmentId);
  expect(r.proposal_status).toBe("acik");
  for (const p of everyone) {
    await stepUp(p);
    await castVote(p.actor, r.proposal_id!, "evet");
  }
  expect((await invRow(investmentId)).status).toBe("onaylandi");
}

async function contribute(p: Person, investmentId: string, amount: string) {
  await stepUp(p);
  const id = await createContribution(p.actor, { investmentId, custodyAccountId: fund.tryAccount, amount, valueDate: today(), receipt: evidence("dekont.png") });
  await stepUp(fund.deputy);
  await decideContribution(fund.deputy.actor, id, "onay");
  return id;
}

async function buy(investmentId: string, cost: string) {
  await stepUp(fund.admin);
  const id = await createPurchase(fund.admin.actor, { investmentId, cashAccountId: fund.tryAccount, cost, valueDate: today(), evidence: evidence("tapu.png") });
  await stepUp(fund.deputy);
  await decidePurchase(fund.deputy.actor, id, "onay");
  return id;
}

async function invExpense(investmentId: string, amount: string, treatment: "maliyet" | "gider") {
  await stepUp(fund.admin);
  const id = await createExpense(fund.admin.actor, { date: today(), amount, accountCode: "", cashAccountId: fund.tryAccount, description: `Yatırım masrafı (${treatment})`, investmentId, treatment });
  await stepUp(fund.deputy);
  await decideExpense(fund.deputy.actor, id, "onay");
}

async function valuation(investmentId: string, value: string) {
  await stepUp(fund.admin);
  const id = await createValuation(fund.admin.actor, { investmentId, date: today(), value, basis: "Ekspertiz raporu", evidence: evidence("rapor.png") });
  await stepUp(fund.deputy);
  await decideValuation(fund.deputy.actor, id, "onay");
}

async function sell(investmentId: string, proceeds: string, costs: string) {
  await stepUp(fund.admin);
  const id = await createDisposal(fund.admin.actor, { investmentId, cashAccountId: fund.tryAccount, saleDate: today(), proceeds, costs, evidence: evidence("satis.png") });
  await stepUp(fund.deputy);
  await decideDisposal(fund.deputy.actor, id, "onay");
  return id;
}

beforeAll(async () => {
  await freshDatabase();
  fund = await setupFund(["A Kuzen", "B Kuzen", "C Kuzen"]);
  [A, B, C] = fund.members as [Person, Person, Person];
  everyone = [fund.admin, fund.deputy, A, B, C];
  await deposit(fund, A, "100000", d[0]!);
  await deposit(fund, B, "100000", d[0]!);
  await deposit(fund, C, "50000", d[0]!);
  await stepUp(fund.admin);
  await processPending(fund.admin.actor);
});
afterAll(async () => {
  resetClockForTests();
  await closePool();
});

describe("Alt havuz hesabı (saf fonksiyon)", () => {
  it("haklar birim oranında ve aşağı yuvarlanır; toplam hiçbir zaman havuz değerini aşmaz; eksi değer sıfır sayılır", () => {
    const h = [{ memberId: null, units: new D(5000) }, { memberId: "a", units: new D(15000) }, { memberId: "b", units: new D(10000) }];
    expect(poolClaims(h, new D(40800)).map((c) => c.amount.toFixed())).toEqual(["20400", "13600"]);
    const odd = poolClaims([{ memberId: "a", units: new D(1) }, { memberId: "b", units: new D(1) }, { memberId: "c", units: new D(1) }], new D(100));
    expect(odd.map((c) => c.amount.toFixed())).toEqual(["33.33333333", "33.33333333", "33.33333333"]);
    expect(odd.reduce((a, c) => a.plus(c.amount), new D(0)).lte(100)).toBe(true);
    expect(poolClaims(h, new D(-5)).every((c) => c.amount.isZero())).toBe(true);
  });
});

let land: string;
let shop: string;

describe("Senaryo 11: yeni yatırım oluşturma (ortak KAF modeli)", () => {
  it("yalnızca ana yönetici teklif eder; oylamayla kabul edilmeden alım yapılamaz (veritabanı da reddeder)", async () => {
    await stepUp(A);
    await expect(createInvestment(A.actor, { name: "Arsa", type: "arsa", model: "ortak", description: "Köydeki arsa", plannedCost: "50000" })).rejects.toThrow(/yetki/i);
    await stepUp(fund.admin);
    land = await createInvestment(fund.admin.actor, { name: "Köy arsası", type: "arsa", model: "ortak", description: "Ada 12 parsel 4, 1.200 m²", plannedCost: "50000", evidence: evidence("ilan.png") });
    expect((await invRow(land)).status).toBe("oylamada");
    await stepUp(fund.admin);
    await expect(createPurchase(fund.admin.actor, { investmentId: land, cashAccountId: fund.tryAccount, cost: "50000", valueDate: today() })).rejects.toThrow(/oylamasıyla onaylanmış/);
    await expect(withDb((db) => db.query(
      "insert into investment_purchases (investment_id, cash_custody_account_id, cost, fund_amount, value_date, created_by, created_at) values ($1, $2, 50000, 50000, current_date, $3, now())",
      [land, fund.tryAccount, fund.admin.user.userId],
    ))).rejects.toThrow(/oylamasıyla onaylanmış/);
    await expect(withDb((db) => db.query("update investments set status = 'onaylandi' where id = $1", [land]))).rejects.toThrow(/kabul edilmiş üye oylamasıyla/);
    await approveByVote(land);
  });

  it("alım çift onaylıdır ve NAV'ı değiştirmez; maliyete eklenen masraf NAV'ı değiştirmez, gider yazılan düşürür; değer tespiti yansır", async () => {
    await stepUp(fund.admin);
    await expect(createPurchase(fund.admin.actor, { investmentId: land, cashAccountId: fund.tryAccount, cost: "60000", valueDate: today() })).rejects.toThrow(/aşamaz/);
    const before = await nav();
    await stepUp(fund.admin);
    const pid = await createPurchase(fund.admin.actor, { investmentId: land, cashAccountId: fund.tryAccount, cost: "50000", valueDate: today() });
    await stepUp(fund.admin);
    await expect(decidePurchase(fund.admin.actor, pid, "onay")).rejects.toThrow(/Kendi girdiğiniz/);
    await stepUp(fund.deputy);
    await decidePurchase(fund.deputy.actor, pid, "onay");
    expect((await invRow(land)).status).toBe("alindi");
    expect((await nav()).eq(before)).toBe(true);
    await invExpense(land, "500", "maliyet"); // tapu harcı
    expect((await nav()).eq(before)).toBe(true);
    expect((await invRow(land)).book_value).toBe("50500");
    await invExpense(land, "300", "gider"); // emlak vergisi
    expect((await nav()).eq(before.minus(300))).toBe(true);
    await valuation(land, "60000");
    expect((await nav()).eq(before.minus(300).plus(9500))).toBe(true);
    expect((await code("4003")).toFixed()).toBe("-9500");
    // Ortak modelde bütün üyeler birimleri oranında kazanır: A ve B eşit, C yarısı.
    const p = await positions(today(), "sonra");
    const va = p.byMember.get(A.user.memberId)!.value, vc = p.byMember.get(C.user.memberId)!.value;
    expect(va.div(vc).toDecimalPlaces(12).toFixed()).toBe("2");
  });
});

describe("Senaryo 12: yatırıma özel ek katkı (alt havuz)", () => {
  it("ek katkı gönüllüdür; katkı yapmayan borçlanmaz, KAF birimleri sulanmaz, fonun NAV'ı değişmez", async () => {
    await stepUp(fund.admin);
    shop = await createInvestment(fund.admin.actor, {
      name: "Çarşıdaki dükkân", type: "is_yeri", model: "ek_katki", description: "Kiraya verilecek dükkân", plannedCost: "30000", plannedFundAmount: "10000", callDeadline: addDays(today(), 20),
    });
    await stepUp(A);
    await expect(createContribution(A.actor, { investmentId: shop, custodyAccountId: fund.tryAccount, amount: "1000", valueDate: today() })).rejects.toThrow(/toplanmıyor/);
    await approveByVote(shop);
    await stepUp(A);
    await expect(createContribution(A.actor, { investmentId: land, custodyAccountId: fund.tryAccount, amount: "1000", valueDate: today() })).rejects.toThrow(/toplanmıyor/);
    const navBefore = await nav();
    const unitsBefore = await units();
    const cUnits = await unitsOf(C.user.memberId);
    await contribute(A, shop, "15000");
    await contribute(B, shop, "10000");
    const extra = await contribute(A, shop, "5000");
    expect((await nav()).eq(navBefore)).toBe(true); // para girdi ama üyelerin ek katkı hakkı olarak (yükümlülük)
    // Toplanan 30.000 > gereken 20.000 olmasın diye alımdan önce fazlası iade edilir.
    await stepUp(fund.admin);
    await expect(createPurchase(fund.admin.actor, { investmentId: shop, cashAccountId: fund.tryAccount, cost: "24000", valueDate: today() })).rejects.toThrow(/iade edilmeli/);
    await stepUp(fund.admin);
    const r = await createRefund(fund.admin.actor, { contributionId: extra, cashAccountId: fund.tryAccount, amount: "5000", valueDate: today(), bankReference: "EFT-1" });
    await stepUp(A);
    await expect(decideRefund(A.actor, r, "onay")).rejects.toThrow(/yetki/i);
    await stepUp(fund.deputy);
    await decideRefund(fund.deputy.actor, r, "onay");
    await buy(shop, "30000");
    const det = await investmentDetail(A.actor, shop);
    const holders = det.holders.map((h) => [h.member_name ?? "(fon)", h.units, h.share]).sort((x, y) => String(x[0]).localeCompare(String(y[0])));
    expect(holders).toEqual([
      ["(fon)", "5000.000000000000000000", "16.6667"], ["A Kuzen", "15000.000000000000000000", "50.0000"], ["B Kuzen", "10000.000000000000000000", "33.3333"],
    ]);
    expect((await invRow(shop)).pool_liability).toBe("25000");
    expect((await nav()).eq(navBefore)).toBe(true);
    expect((await units()).eq(unitsBefore)).toBe(true);
    expect((await unitsOf(C.user.memberId)).eq(cUnits)).toBe(true);
  });

  it("masraf ve değer artışı ortaklara havuz payıyla yansır; fonun NAV'ına yalnızca fonun payı girer", async () => {
    const n0 = await nav();
    await invExpense(shop, "600", "gider"); // fon öder, her ortak payı kadar üstlenir
    expect((await nav()).minus(n0).toFixed()).toBe("-100"); // 600 × 5/30
    expect((await invRow(shop)).pool_liability).toBe("24500"); // 25/30 × (30.000 − 600)
    await valuation(shop, "36000");
    expect((await nav()).minus(n0).toFixed()).toBe("900"); // −100 + 6.000 × 5/30
    expect((await invRow(shop)).pool_liability).toBe("29500");
  });

  it("toplama süresi uzatılabilir; iptalde ek katkılar iade edilir", async () => {
    await stepUp(fund.admin);
    const tiny = await createInvestment(fund.admin.actor, { name: "Ortak bağ evi", type: "gayrimenkul", model: "ek_katki", description: "Yeterli katkı çıkmazsa iptal", plannedCost: "100000", plannedFundAmount: "0", callDeadline: addDays(today(), 5) });
    await approveByVote(tiny);
    const n0 = await nav();
    const cid = await contribute(C, tiny, "2000");
    await stepUp(fund.admin);
    await cancelInvestment(fund.admin.actor, tiny, "Yeterli katkı toplanamadı");
    await stepUp(fund.admin);
    const r = await createRefund(fund.admin.actor, { contributionId: cid, cashAccountId: fund.tryAccount, amount: "2000", valueDate: today() });
    await stepUp(fund.deputy);
    await decideRefund(fund.deputy.actor, r, "onay");
    expect((await invRow(tiny)).pool_liability).toBe("0");
    expect((await nav()).eq(n0)).toBe(true);
    await stepUp(fund.admin);
    await expect(createRefund(fund.admin.actor, { contributionId: cid, cashAccountId: fund.tryAccount, amount: "1", valueDate: today() })).rejects.toThrow(/İade edilebilecek tutar 0,00/);
  });
});

describe("Senaryo 13: yatırımın satılması", () => {
  it("ortak yatırım: satış geliri ortak fona döner, kâr bütün üyelere birimleri oranında yansır", async () => {
    const n0 = await nav();
    const u0 = await units();
    await sell(land, "70000", "0");
    expect((await invRow(land)).status).toBe("satildi");
    expect((await invRow(land)).book_value).toBe("0");
    expect((await nav()).minus(n0).toFixed()).toBe("10000"); // defter değeri 60.000
    expect((await code("4002")).toFixed()).toBe("-10000");
    expect((await units()).eq(u0)).toBe(true);
  });

  it("ek katkılı yatırım: fon masrafını geri alır, kalan havuz birimleriyle bölünür; üyelerin payı o günün NAV'ıyla KAF birimine dönüşür", async () => {
    const n0 = await nav();
    const aUnits = await unitsOf(A.user.memberId);
    const cUnits = await unitsOf(C.user.memberId);
    await sell(shop, "42000", "600");
    const det = await investmentDetail(A.actor, shop);
    expect(det.disposals[0]!.members_share).toBe("34000.00000000"); // (41.400 − 600) × 25/30
    expect(det.settlements.map((s) => [s.member_name, s.amount, s.status])).toEqual([["A Kuzen", "20400.00000000", "bekliyor"], ["B Kuzen", "13600.00000000", "bekliyor"]]);
    expect((await nav()).minus(n0).toFixed()).toBe("900"); // net 41.400 − defter 36.000 − üyelerin hakkındaki artış 4.500
    expect((await code("4002")).toFixed()).toBe("-10900");
    // Gün bitince payı o günün resmi NAV'ıyla birime dönüşür.
    const saleDay = today();
    const before = await positions(saleDay, "once");
    advanceClockForTests(24 * 3600_000 + 60_000);
    for (const p of everyone) p.actor = (await login(p.user)).actor;
    await stepUp(fund.admin);
    const r = await processPending(fund.admin.actor);
    expect(r.units).toBe(2);
    const snap = await withDb((db) => one<{ nav: string; units_outstanding: string }>(db, "select nav::text, units_outstanding::text from nav_snapshots where nav_date = $1", [saleDay]));
    expect(new D(snap.nav).eq(before.v.nav)).toBe(true);
    const gotA = (await unitsOf(A.user.memberId)).minus(aUnits);
    const expected = new D(20400).times(snap.units_outstanding).div(snap.nav).toDecimalPlaces(18, D.ROUND_FLOOR);
    expect(gotA.eq(expected)).toBe(true);
    expect((await unitsOf(C.user.memberId)).eq(cUnits)).toBe(true);
    expect((await invRow(shop)).pool_liability).toBe("0");
    // Mutabakat: üye birimleri toplamı = dolaşımdaki birim; değerler toplamı = NAV.
    const p = await positions(saleDay, "sonra");
    expect(p.list.reduce((a, x) => a.plus(x.units), new D(0)).eq(p.v.unitsOutstanding)).toBe(true);
    expect(p.list.reduce((a, x) => a.plus(x.value), new D(0)).minus(p.v.nav).abs().lt("1e-20")).toBe(true);
  });
});
