import { describe, expect, it } from "vitest";
import { allocationOf, monthlyFlows, percentOf, sharesOf, shiftMonth, shortDate } from "../src/lib/server/desktop/charts";
import { axisLabel, niceTicks } from "../src/components/charts/Charts";
import { D, ZERO } from "../src/lib/server/finance/money";
import type { Valuation } from "../src/lib/server/finance/nav";

const line = (assetType: string, value: string | null, kind: "varlik" | "yukumluluk" = "varlik") => ({
  ledgerAccountId: assetType + value, code: assetType, name: assetType, kind, assetType, quantity: new D(1), priceId: null, price: null, value: value === null ? null : new D(value),
});
const valuation = (lines: ReturnType<typeof line>[], liabilities = "0"): Valuation => {
  const assets = lines.filter((l) => l.kind === "varlik").reduce((a, l) => a.plus(l.value ?? 0), ZERO);
  return { date: "2026-11-30", lines, missingPrices: [], totalAssets: assets, totalLiabilities: new D(liabilities), nav: assets.minus(liabilities), unitsOutstanding: new D(100) };
};

describe("Ana sayfa grafik verisi", () => {
  it("ay kaydırma yıl sınırını doğru geçer", () => {
    expect(shiftMonth("2026-01", -1)).toBe("2025-12");
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
    expect(shiftMonth("2026-03", -14)).toBe("2025-01");
    expect(shortDate("2026-09-05")).toBe("5 Eyl 2026");
  });

  it("aylık hareket: ilk hareketli aydan bu aya boşluksuz, en çok 12 ay; tutarlar kesin ondalıkla yazılır", () => {
    const f = monthlyFlows([{ month: "2026-08", inflow: "10000.10", outflow: "0" }, { month: "2026-10", inflow: "0", outflow: "2999.995" }], "2026-11");
    expect(f.map((x) => x.month)).toEqual(["2026-08", "2026-09", "2026-10", "2026-11"]);
    expect(f[0]!.inflowLabel).toBe("10.000,10");
    expect(f[1]!.inflowLabel).toBe("0,00");
    expect(f[2]!.outflowLabel).toBe("3.000,00");
    const old = monthlyFlows([{ month: "2024-01", inflow: "1", outflow: "0" }, { month: "2026-05", inflow: "5", outflow: "0" }], "2026-11");
    expect(old[0]!.month).toBe("2026-05");
    expect(monthlyFlows([{ month: "2024-01", inflow: "1", outflow: "0" }], "2026-11")).toEqual([]);
    expect(monthlyFlows([], "2026-11")).toEqual([]);
  });

  it("varlık dağılımı türlere göre toplanır, büyükten küçüğe sıralanır; yüzdeler toplam varlığa göredir", () => {
    const a = allocationOf(valuation([line("TRY", "600"), line("USD", "100"), line("XAU_BANKA", "250"), line("TRY", "50")]))!;
    expect(a.slices.map((s) => [s.key, s.label, s.percent])).toEqual([["TRY", "650,00", "65,00"], ["XAU_BANKA", "250,00", "25,00"], ["USD", "100,00", "10,00"]]);
    expect(a.liabilities.toFixed()).toBe("0");
  });

  it("fiyatı eksik bir varlık varsa dağılım hiç çizilmez (eksik veriyle yanlış oran gösterilmez)", () => {
    expect(allocationOf(valuation([line("TRY", "600"), line("USD", null)]))).toBeNull();
  });

  it("üye payları birim oranından hesaplanır ve büyükten küçüğe sıralanır; birimi olmayan üye çıkarılır", () => {
    const pos = [
      { memberId: "a", fullName: "A", units: new D("1"), value: new D("10"), displayValue: new D("10") },
      { memberId: "b", fullName: "B", units: new D("2"), value: new D("20"), displayValue: new D("20") },
      { memberId: "c", fullName: "C", units: new D("0"), value: new D("0"), displayValue: new D("0") },
    ];
    expect(sharesOf(pos, new D(3)).map((s) => [s.name, s.percent])).toEqual([["B", "66,67"], ["A", "33,33"]]);
    expect(percentOf(new D(1), ZERO)).toBe("0,00");
  });

  it("eksen aralıkları veriyi kapsar ve yuvarlak adımlıdır; eksen yazısı kısaltılır", () => {
    const t = niceTicks(1003.2, 1071.9);
    expect(t[0]).toBeLessThanOrEqual(1003.2);
    expect(t[t.length - 1]).toBeGreaterThanOrEqual(1071.9);
    expect(t).toEqual([1000, 1020, 1040, 1060, 1080]);
    const flat = niceTicks(1000, 1000);
    expect(flat[0]).toBeLessThan(1000);
    expect(flat[flat.length - 1]).toBeGreaterThan(1000);
    expect(axisLabel(1_250_000)).toBe("1,3 Mn");
    expect(axisLabel(45_000)).toBe("45 B");
    expect(axisLabel(1080)).toBe("1.080");
  });
});
