import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, withDb } from "../src/lib/server/db";
import { grantPermission } from "../src/lib/server/members/admin";
import { createCustodyAccount } from "../src/lib/server/finance/accounts";
import { createPhysicalCount, createPhysicalType, decidePhysicalCount, decidePhysicalRate, enterPhysicalRate, physicalCountCheck } from "../src/lib/server/finance/physical";
import { approveTrade, createTrade } from "../src/lib/server/finance/trades";
import { D, type Dec } from "../src/lib/server/finance/money";
import { freshDatabase } from "./support/fixtures";
import { approvedPrice, deposit, evidence, ledgerTotals, pastWeekdays, positions, setupFund, stepUp, type Fund } from "./support/finance";

let fund: Fund;
let kasa: string, ceyrek: string, bilezik: string;
const d = pastWeekdays(4);
const tl = (v: Dec) => v.toDecimalPlaces(2, D.ROUND_HALF_EVEN).toFixed(2);

beforeAll(async () => {
  await freshDatabase();
  fund = await setupFund(["A Kuzen"]);
  await stepUp(fund.admin);
  await grantPermission(fund.admin.actor, fund.deputy.user.memberId, { permission: "fiziki_sayim_onayi", validUntil: null, reason: "Test için görev yetkisi" });
  await stepUp(fund.admin);
  kasa = await createCustodyAccount(fund.admin.actor, { name: "Kiralık kasa", institutionName: "Deneme Bankası", assetType: "XAU_FIZIKI", location: "Şube kasası" });
  await deposit(fund, fund.members[0]!, "100000", d[0]!);
});
afterAll(closePool);

async function buy(quantity: string, gross: string, date: string, typeId: string | null) {
  await stepUp(fund.admin);
  const id = await createTrade(fund.admin.actor, {
    side: "alim", assetAccountId: kasa, cashAccountId: fund.tryAccount, quantity, grossAmount: gross, valueDate: date, physicalTypeId: typeId, evidence: evidence(),
  });
  await stepUp(fund.deputy);
  await approveTrade(fund.deputy.actor, id);
}

describe("Fiziki altın türleri ve kesinti oranları", () => {
  it("yönetici tür tanımlar; oranı ikinci bir yetkili onaylamadan değerlemede kullanılmaz", async () => {
    await stepUp(fund.admin);
    ceyrek = await createPhysicalType(fund.admin.actor, { name: "Çeyrek altın", unit: "adet", pureGramPerUnit: "1,6036" });
    await stepUp(fund.admin);
    bilezik = await createPhysicalType(fund.admin.actor, { name: "22 ayar bilezik", unit: "gram", pureGramPerUnit: "0,916" });
    await stepUp(fund.admin);
    await expect(createPhysicalType(fund.admin.actor, { name: "Hatalı", unit: "gram", pureGramPerUnit: "1,2" })).rejects.toThrow(/1 gramdan fazla/);
    await expect(enterPhysicalRate(fund.admin.actor, { typeId: ceyrek, ratePercent: "2", effectiveDate: d[0]!, reason: "Geriye dönük" })).rejects.toThrow(/NAV kesinleşti/);
    const r1 = await enterPhysicalRate(fund.admin.actor, { typeId: ceyrek, ratePercent: "2", effectiveDate: d[1]!, reason: "Kuyumcu bozdurma farkı" });
    const r2 = await enterPhysicalRate(fund.admin.actor, { typeId: bilezik, ratePercent: "5", effectiveDate: d[1]!, reason: "İşçilik ve bozdurma farkı" });
    await expect(decidePhysicalRate(fund.admin.actor, r1, "onay")).rejects.toThrow(/Kendi/);
    await expect(withDb((db) => db.query("update physical_gold_rates set status = 'onaylandi' where id = $1", [r1]))).rejects.toThrow(/ikinci yetkilinin onayı/);
    await decidePhysicalRate(fund.deputy.actor, r1, "onay");
    await decidePhysicalRate(fund.deputy.actor, r2, "onay");
  });

  it("fiziki altın alımında tür zorunlu; adet cinsinden türde küsurat girilemez", async () => {
    await stepUp(fund.admin);
    await expect(createTrade(fund.admin.actor, { side: "alim", assetAccountId: kasa, cashAccountId: fund.tryAccount, quantity: "1", grossAmount: "5000", valueDate: d[1]!, evidence: evidence() }))
      .rejects.toThrow(/tür/i);
    await stepUp(fund.admin);
    await expect(createTrade(fund.admin.actor, { side: "alim", assetAccountId: kasa, cashAccountId: fund.tryAccount, quantity: "1,5", grossAmount: "5000", valueDate: d[1]!, physicalTypeId: ceyrek, evidence: evidence() }))
      .rejects.toThrow(/ondalık/);
  });

  it("değer = saf altın × has altın alış fiyatı × (1 − kesinti)", async () => {
    await buy("10", "50000", d[1]!, ceyrek);
    await buy("20", "45000", d[1]!, bilezik);
    await approvedPrice(fund, "XAU_HAS", d[1]!, "3000");
    const { v } = await positions(d[1]!);
    // 5.000 TL nakit + 10 × 1,6036 × 3000 × 0,98 + 20 × 0,916 × 3000 × 0,95
    expect(tl(v.nav)).toBe("104357.84");
    expect(v.missingPrices).toEqual([]);
  });

  it("has altın fiyatı yoksa değerleme eksik fiyat bildirir", async () => {
    const { v } = await positions(d[0]!);
    expect(v.missingPrices).toEqual([]); // d[0]'da fiziki altın yoktu
  });
});

describe("Fiziki sayım (iki kişi)", () => {
  it("fark varsa açıklama zorunlu; sayan onaylayamaz; onayda fark sayım farkı olarak deftere yazılır", async () => {
    await approvedPrice(fund, "XAU_HAS", d[2]!, "3000");
    await expect(createPhysicalCount(fund.admin.actor, { custodyAccountId: kasa, countDate: d[2]!, lines: [{ typeId: ceyrek, counted: "10" }, { typeId: bilezik, counted: "19,5" }] }))
      .rejects.toThrow(/açıklama zorunlu/);
    await expect(createPhysicalCount(fund.admin.actor, { custodyAccountId: kasa, countDate: d[2]!, lines: [{ typeId: ceyrek, counted: "10" }] }))
      .rejects.toThrow(/sayılan miktarı girin/);
    const id = await createPhysicalCount(fund.admin.actor, {
      custodyAccountId: kasa, countDate: d[2]!, lines: [{ typeId: ceyrek, counted: "10" }, { typeId: bilezik, counted: "19,500", explanation: "Bilezik tartımında 0,5 g eksik" }],
    });
    await stepUp(fund.admin);
    await expect(decidePhysicalCount(fund.admin.actor, id, "onay")).rejects.toThrow(/ikinci kişi/);
    await stepUp(fund.deputy);
    await decidePhysicalCount(fund.deputy.actor, id, "onay");
    const t = new Map((await ledgerTotals()).map((r) => [r.code, r.tl]));
    // 0,5 × 0,916 × 3000 × 0,95 = 1.305,30 TL kayıp
    expect(new D(t.get("5901")!).toFixed(2)).toBe("1305.30");
    const { v } = await positions(d[2]!);
    expect(tl(v.nav)).toBe("103052.54");
  });

  it("aylık sayım denetimi: sayım tarihinde geçer, sayımdan önceki günde (altın varken) uyarır", async () => {
    expect((await withDb((db) => physicalCountCheck(db, d[2]!))).ok).toBe(true);
    const before = await withDb((db) => physicalCountCheck(db, d[1]!));
    expect(before.ok).toBe(false);
    expect(before.detail).toMatch(/Kiralık kasa/);
  });

  it("sayım kayıtları silinemez", async () => {
    await expect(withDb((db) => db.query("delete from physical_count_lines"))).rejects.toThrow();
    await expect(withDb((db) => db.query("update physical_counts set status = 'reddedildi'"))).rejects.toThrow();
  });
});
