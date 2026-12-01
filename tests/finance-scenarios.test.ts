import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, maybeOne, one, withDb } from "../src/lib/server/db";
import { confirmDeposit, createDepositNotice, listDeposits, unitizePending } from "../src/lib/server/finance/deposits";
import { decidePrice, enterValuationPrice } from "../src/lib/server/finance/prices";
import { approveTrade, cancelTrade, createTrade, rejectTrade } from "../src/lib/server/finance/trades";
import { getSnapshot } from "../src/lib/server/finance/nav";
import { todayIstanbul } from "../src/lib/server/finance/dates";
import { D, type Dec } from "../src/lib/server/finance/money";
import { freshDatabase } from "./support/fixtures";
import {
  approvedPrice, deposit, evidence, ledgerTotals, memberValueOf, pastWeekdays, positions, setupFund, snapshotCount, stepUp, trade, unitsOf, type Fund,
} from "./support/finance";

let fund: Fund;
let A: Fund["members"][number], B: Fund["members"][number], C: Fund["members"][number];
const d = pastWeekdays(8);

beforeAll(async () => {
  await freshDatabase();
  fund = await setupFund();
  [A, B, C] = fund.members as [typeof A, typeof B, typeof C];
});
afterAll(closePool);

const tl = (v: Dec) => v.toDecimalPlaces(2, D.ROUND_HALF_EVEN).toFixed(2);

describe("Senaryo 1: ilk fonun oluşturulması", () => {
  it("hesaplar açılınca defter hesapları otomatik oluşur, fon boştur", async () => {
    const codes = (await ledgerTotals()).map((r) => r.code);
    expect(codes).toEqual(expect.arrayContaining(["1001", "1002", "1003", "2001", "2101", "3001", "5001"]));
    const { v, list } = await positions(d[0]!);
    expect(v.nav.isZero()).toBe(true);
    expect(v.unitsOutstanding.isZero()).toBe(true);
    expect(list.every((p) => p.units.isZero())).toBe(true);
    expect(await snapshotCount()).toBe(0);
  });
});

describe("Senaryo 2: ilk üyelerin para yatırması (aynı gün)", () => {
  it("A ve B aynı gün 100.000 TL yatırır; ilk birim fiyatı 1.000 TL, ikisi de 100 birim alır", async () => {
    const a = await deposit(fund, A, "100000", d[0]!);
    expect(a.status).toBe("birime_donustu");
    const b = await deposit(fund, B, "100000,00", d[0]!);
    expect(b.status).toBe("birime_donustu");
    expect((await unitsOf(A.user.memberId)).toFixed()).toBe("100");
    expect((await unitsOf(B.user.memberId)).toFixed()).toBe("100");
    // İkisi de aynı resmi NAV'ı (gün başı, 0 TL / 0 birim) kullandı; tek anlık görüntü var.
    expect(await snapshotCount()).toBe(1);
    const { v } = await positions(d[0]!);
    expect(tl(v.nav)).toBe("200000.00");
    expect(tl(await memberValueOf(A.user.memberId, d[0]!))).toBe("100000.00");
  });

  it("defter dengede ve birimler katkıyla aynı kayıtta", async () => {
    const t = new Map((await ledgerTotals()).map((r) => [r.code, r]));
    expect(t.get("1001")!.tl).toBe("200000.00000000");
    expect(t.get("3001")!.tl).toBe("-200000.00000000");
    const n = await withDb((db) => one<{ n: number }>(db, "select count(*)::int as n from unit_transactions where journal_entry_id is null"));
    expect(n.n).toBe(0);
  });
});

describe("Senaryo 4 ve 6 (alım): fon varlıklarının değer kazanması", () => {
  it("200.000 TL ile 50 gram altın alınır (çift onay), altın 4.800 TL olunca fon 240.000 TL, A ve B 120.000'er TL", async () => {
    await trade(fund, "alim", fund.goldAccount, "50", "200000", d[1]!);
    await approvedPrice(fund, "XAU_BANKA", d[1]!, "4000");
    await approvedPrice(fund, "XAU_BANKA", d[2]!, "4800");
    const { v } = await positions(d[2]!, "once");
    expect(tl(v.nav)).toBe("240000.00");
    expect(tl(await memberValueOf(A.user.memberId, d[2]!))).toBe("120000.00");
    expect(tl(await memberValueOf(B.user.memberId, d[2]!))).toBe("120000.00");
  });
});

describe("Senaryo 3 ve 5: ikinci üyenin sonradan katılması, yeni katkının güncel NAV'dan birime dönmesi", () => {
  it("C 120.000 TL yatırır; güncel birim fiyatı 1.200 TL, 100 birim alır; A ve B'nin hakları değişmez", async () => {
    const beforeA = await memberValueOf(A.user.memberId, d[2]!);
    const r = await deposit(fund, C, "120000", d[2]!);
    expect(r.status).toBe("birime_donustu");
    expect((await unitsOf(C.user.memberId)).toFixed()).toBe("100");
    const snap = await withDb((db) => getSnapshot(db, d[2]!));
    expect(new D(snap!.nav).toFixed()).toBe("240000");
    expect(new D(snap!.unit_price).toFixed()).toBe("1200");
    const { v } = await positions(d[2]!);
    expect(tl(v.nav)).toBe("360000.00");
    expect(await memberValueOf(A.user.memberId, d[2]!)).toEqual(beforeA);
    expect(tl(await memberValueOf(C.user.memberId, d[2]!))).toBe("120000.00");
  });
});

describe("Senaryo 6: altın satımı", () => {
  it("25 gram 125.000 TL'ye satılır, 100 TL masraf; NAV ve üye payları doğru", async () => {
    await trade(fund, "satim", fund.goldAccount, "25", "125000", d[3]!, "100");
    await approvedPrice(fund, "XAU_BANKA", d[3]!, "5000");
    const { v, list } = await positions(d[3]!);
    // Nakit: 200.000 − 200.000 + 120.000 + 124.900 = 244.900; altın 25 × 5.000 = 125.000
    expect(tl(v.nav)).toBe("369900.00");
    for (const m of [A, B, C]) expect(tl(await memberValueOf(m.user.memberId, d[3]!))).toBe("123300.00");
    const t = new Map((await ledgerTotals()).map((r) => [r.code, r]));
    expect(new D(t.get("1002")!.q).toFixed()).toBe("25");
    expect(new D(t.get("5001")!.tl).toFixed()).toBe("100");
    expect(list.reduce((a, p) => a.plus(p.displayValue), new D(0)).toFixed(2)).toBe("369900.00");
  });
});

describe("Senaryo 7: döviz alımı ve satımı", () => {
  it("1.000 USD alınır ve satılır; kur farkı ve masraf NAV'a yansır", async () => {
    await approvedPrice(fund, "XAU_BANKA", d[4]!, "5000");
    await trade(fund, "alim", fund.usdAccount, "1000", "34500", d[4]!, "50");
    await approvedPrice(fund, "USD", d[4]!, "34,40");
    let { v } = await positions(d[4]!);
    // Nakit 244.900 − 34.550 = 210.350; USD 1.000 × 34,40 = 34.400; altın 125.000
    expect(tl(v.nav)).toBe("369750.00");
    await approvedPrice(fund, "XAU_BANKA", d[5]!, "5000");
    await approvedPrice(fund, "USD", d[5]!, "35");
    await trade(fund, "satim", fund.usdAccount, "1000", "35000", d[5]!);
    ({ v } = await positions(d[5]!));
    // Nakit 210.350 + 35.000 = 245.350; USD 0; altın 125.000
    expect(tl(v.nav)).toBe("370350.00");
    const t = new Map((await ledgerTotals()).map((r) => [r.code, r]));
    expect(new D(t.get("1003")!.q).isZero()).toBe(true);
  });
});

describe("Çift onay ve bakiye kuralları", () => {
  it("işlemi giren kişi kendi işlemini onaylayamaz; veritabanı da onaysız uygulamayı reddeder", async () => {
    await stepUp(fund.admin);
    const id = await createTrade(fund.admin.actor, { side: "alim", assetAccountId: fund.goldAccount, cashAccountId: fund.tryAccount, quantity: "1", grossAmount: "5000", valueDate: d[6]!, evidence: evidence() });
    await stepUp(fund.admin);
    await expect(approveTrade(fund.admin.actor, id)).rejects.toThrow(/Kendi girdiğiniz/);
    await expect(approveTrade(A.actor, id)).rejects.toThrow();
    await expect(
      withDb((db) => db.query("update trades set status = 'uygulandi', journal_entry_id = (select id from journal_entries limit 1) where id = $1", [id])),
    ).rejects.toThrow(/çift onay/);
    await expect(rejectTrade(fund.admin.actor, id, "deneme")).rejects.toThrow(/Kendi işleminizi/);
    await cancelTrade(fund.admin.actor, id);
    const row = await withDb((db) => one<{ status: string }>(db, "select status from trades where id = $1", [id]));
    expect(row.status).toBe("iptal");
  });

  it("hesapta olmayan altın satılamaz, TL bakiyesini aşan alım yapılamaz", async () => {
    await stepUp(fund.admin);
    const sell = await createTrade(fund.admin.actor, { side: "satim", assetAccountId: fund.goldAccount, cashAccountId: fund.tryAccount, quantity: "25,0001", grossAmount: "1000", valueDate: d[6]!, evidence: evidence() });
    await stepUp(fund.deputy);
    await expect(approveTrade(fund.deputy.actor, sell)).rejects.toThrow(/yok/);
    await rejectTrade(fund.deputy.actor, sell, "Bakiye yetersiz");
    await stepUp(fund.admin);
    const buy = await createTrade(fund.admin.actor, { side: "alim", assetAccountId: fund.goldAccount, cashAccountId: fund.tryAccount, quantity: "100", grossAmount: "245350", feeAmount: "0,01", valueDate: d[6]!, evidence: evidence() });
    await stepUp(fund.deputy);
    await expect(approveTrade(fund.deputy.actor, buy)).rejects.toThrow(/yeterli bakiye/);
    await rejectTrade(fund.deputy.actor, buy, "Bakiye yetersiz");
  });

  it("yetkisiz üye işlem giremez, fiyat giremez, ödeme onaylayamaz (Senaryo 19)", async () => {
    await expect(createTrade(A.actor, { side: "alim", assetAccountId: fund.goldAccount, cashAccountId: fund.tryAccount, quantity: "1", grossAmount: "1", valueDate: d[6]!, evidence: evidence() })).rejects.toThrow();
    await expect(enterValuationPrice(A.actor, { assetType: "USD", value: "35", validAt: `${d[6]}T17:00`, reason: "deneme", evidence: evidence() })).rejects.toThrow();
    const n = await createDepositNotice(B.actor, { custodyAccountId: fund.tryAccount, amount: "10", date: d[6]! });
    await expect(confirmDeposit(A.actor, n.id, { valueDate: d[6]!, actualAmount: "10" })).rejects.toThrow();
    // Yardımcı yönetici kendi bildirimini onaylayamaz.
    const own = await createDepositNotice(fund.deputy.actor, { custodyAccountId: fund.tryAccount, amount: "10", date: d[6]! });
    await stepUp(fund.deputy);
    await expect(confirmDeposit(fund.deputy.actor, own.id, { valueDate: d[6]!, actualAmount: "10" })).rejects.toThrow(/Kendi/);
  });

  it("fiyatı giren kişi onaylayamaz", async () => {
    const id = await enterValuationPrice(fund.admin.actor, { assetType: "USD", value: "35", validAt: `${d[6]}T17:00`, reason: "Banka ekranı", evidence: evidence() });
    await expect(decidePrice(fund.admin.actor, id, "onay")).rejects.toThrow(/Kendi girdiğiniz/);
    await decidePrice(fund.deputy.actor, id, "red", "Yanlış saat");
  });
});

describe("Fiyat yoksa tahmin yapılmaz; birime dönüşüm bekler", () => {
  it("o güne altın fiyatı yokken katkı onaylanır ama birime dönüşmez; fiyat onaylanınca dönüşür", async () => {
    const day = d[7]!;
    const n = await createDepositNotice(A.actor, { custodyAccountId: fund.tryAccount, amount: "1234,56", date: day });
    await stepUp(fund.admin);
    const r = await confirmDeposit(fund.admin.actor, n.id, { valueDate: day, actualAmount: "1234,56" });
    expect(r.status).toBe("bekliyor");
    if (r.status === "bekliyor") expect(r.reason).toMatch(/fiyat/i);
    expect(await withDb((db) => getSnapshot(db, day))).toBeNull();
    await approvedPrice(fund, "XAU_BANKA", day, "5100");
    // d[6]'daki bekleyen bildirimler hâlâ "bildirildi"; birime dönüşecek olan yalnızca onaylanmış olanlar.
    const res = await unitizePending(fund.admin.actor);
    expect(res.done).toBe(1);
    const row = (await listDeposits(A.actor, { mine: true })).find((x) => x.id === n.id)!;
    expect(row.status).toBe("birime_donustu");
    // NAV(önce) = 245.350 + 25 × 5.100 = 372.850; U = 300 → birim fiyatı 1.242,8333…
    const snap = await withDb((db) => getSnapshot(db, day));
    expect(new D(snap!.nav).toFixed()).toBe("372850");
    const units = new D(row.units!);
    expect(units.toFixed()).toBe(new D("1234.56").times(300).div(372850).toDecimalPlaces(18, D.ROUND_FLOOR).toFixed());
    // Yeni katkı mevcut üyeleri sulandırmaz: her biri 124.283,33… TL'de kalır.
    const v = (await positions(day)).byMember;
    expect(v.get(B.user.memberId)!.value.minus(new D(372850).div(3)).abs().lt("1e-12")).toBe(true);
  });

  it("bugünün katkısı gün bitmeden birime dönüşmez", async () => {
    const today = todayIstanbul();
    const n = await createDepositNotice(C.actor, { custodyAccountId: fund.tryAccount, amount: "500", date: today });
    await stepUp(fund.admin);
    const r = await confirmDeposit(fund.admin.actor, n.id, { valueDate: today, actualAmount: "500" });
    expect(r.status).toBe("bekliyor");
    if (r.status === "bekliyor") expect(r.reason).toMatch(/günü bitince/);
  });

  it("kesinleşmiş NAV tarihine geriye dönük alım-satım yazılamaz", async () => {
    await stepUp(fund.admin);
    await expect(
      createTrade(fund.admin.actor, { side: "alim", assetAccountId: fund.goldAccount, cashAccountId: fund.tryAccount, quantity: "1", grossAmount: "1000", valueDate: d[2]!, evidence: evidence() }),
    ).rejects.toThrow(/kesinleşti/);
  });
});

describe("Mutabakat", () => {
  it("her an üye değerlerinin toplamı NAV'a, birimlerin toplamı dolaşımdaki birime eşit", async () => {
    for (const day of d) {
      const { v, list } = await positions(day);
      const sumUnits = list.reduce((a, p) => a.plus(p.units), new D(0));
      const sumValue = list.reduce((a, p) => a.plus(p.value), new D(0));
      const sumDisplay = list.reduce((a, p) => a.plus(p.displayValue), new D(0));
      expect(sumUnits.eq(v.unitsOutstanding)).toBe(true);
      if (!v.unitsOutstanding.isZero()) {
        expect(sumValue.minus(v.nav).abs().lt("1e-20")).toBe(true);
        expect(sumDisplay.eq(v.nav.toDecimalPlaces(2, D.ROUND_HALF_EVEN))).toBe(true);
      }
    }
  });

  it("dondurulmuş NAV kayıtlarında bütün kontroller geçti", async () => {
    const rows = await withDb((db) => db.query<{ checks: { status: string }[] }>("select checks from nav_snapshots"));
    expect(rows.rows.length).toBeGreaterThan(0);
    for (const r of rows.rows) expect(r.checks.every((c) => c.status !== "kaldi")).toBe(true);
    expect(await withDb((db) => maybeOne(db, "select 1 from unit_lots where rounding_remainder_tl < 0"))).toBeNull();
  });
});
