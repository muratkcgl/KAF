import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, withDb } from "../src/lib/server/db";
import { createTrade, approveTrade } from "../src/lib/server/finance/trades";
import { addDays, todayIstanbul } from "../src/lib/server/finance/dates";
import { D, largestRemainder, parseAmount, type Dec } from "../src/lib/server/finance/money";
import { memberValue, unitsForContribution } from "../src/lib/server/finance/units";
import { redemptionFor } from "../src/lib/server/finance/withdrawals";
import { freshDatabase } from "./support/fixtures";
import { approvedPrice, deposit, evidence, pastWeekdays, positions, setupFund, stepUp, trade, type Fund } from "./support/finance";

/** TL tutarı: 0,01 – 10.000.000,00 */
const amountArb = fc.bigInt({ min: 1n, max: 1_000_000_000n }).map((k) => new D(k.toString()).div(100));
/** NAV: 0,01 – 100.000.000 TL, 8 ondalığa kadar */
const navArb = fc.bigInt({ min: 1_000_000n, max: 10_000_000_000_000_000n }).map((k) => new D(k.toString()).div(1e8));
/** Dolaşımdaki birim: 18 ondalıklı, 0,001 – 10.000.000 */
const unitsArb = fc.bigInt({ min: 10n ** 15n, max: 10n ** 25n }).map((k) => new D(k.toString()).div(new D(10).pow(18)));

describe("çekim hesabı (rastgele, saf fonksiyon)", () => {
  it("kısmi ve tam çekimde kalan üyelerin birim değeri düşmez; üye istediğini alır veya kuruş altı farkı fonda bırakır", () => {
    fc.assert(
      fc.property(navArb, unitsArb, fc.integer({ min: 1, max: 1000 }), amountArb, fc.boolean(), (nav, U, share, requested, full) => {
        const memberUnits = U.times(share).div(1000).toDecimalPlaces(18, D.ROUND_FLOOR);
        if (memberUnits.lte(0)) return true;
        let r: { units: Dec; amount: Dec };
        try {
          r = redemptionFor(full ? "tam" : "kismi", nav, U, memberUnits, full ? null : requested);
        } catch {
          // Reddedilen durumlar: istenen tutar üyenin değerini aşıyor veya pay bir kuruştan az.
          const value = memberUnits.times(nav).div(U);
          return full ? value.lt("0.01") : requested.times(U).div(nav).toDecimalPlaces(18, D.ROUND_CEIL).gt(memberUnits);
        }
        if (r.units.gt(memberUnits) || r.amount.decimalPlaces() > 2) return false;
        // Üyeye ödenen, itfa edilen birimlerin değerini aşmaz.
        if (r.amount.gt(r.units.times(nav).div(U))) return false;
        if (full) {
          if (!r.units.eq(memberUnits)) return false;
          if (r.units.times(nav).div(U).minus(r.amount).gte("0.01")) return false;
        } else if (!r.amount.eq(requested)) return false;
        const uAfter = U.minus(r.units);
        if (uAfter.isZero()) return nav.minus(r.amount).gte(0);
        return nav.minus(r.amount).div(uAfter).gte(nav.div(U));
      }),
      { numRuns: 3000 },
    );
  });
});

describe("birim hesabı (rastgele, saf fonksiyon)", () => {
  it("yeni katkı mevcut üyelerin birim değerini düşürmez, yeni üyeye katkısından fazla değer vermez", () => {
    fc.assert(
      fc.property(amountArb, navArb, unitsArb, (amount, nav, U) => {
        let r: { units: Dec; remainder: Dec };
        try {
          r = unitsForContribution(amount, nav, U);
        } catch {
          // Katkı bir birimin 1e-18'ine bile yetmiyorsa reddedilir; bu da güvenli taraf.
          return amount.times(U).div(nav).lt("1e-18");
        }
        const navAfter = nav.plus(amount);
        const uAfter = U.plus(r.units);
        // Mevcut üyeler: birim başına değer azalmaz (nav/U ≤ navAfter/uAfter)
        const noDilution = nav.times(uAfter).lte(navAfter.times(U));
        // Yeni üye: değeri katkısını aşmaz ve kaybı en fazla 1e-18 birimin değeri kadar
        const newValue = memberValue(navAfter, uAfter, r.units);
        const tick = nav.div(U).times("1e-18");
        const fair = newValue.lte(amount) && amount.minus(newValue).lte(tick.times(2));
        // Kalan tutar kayda geçen değer: katkı = birim × NAV/U + kalan
        const exact = r.units.times(nav).div(U).plus(r.remainder).minus(amount).abs().lt("1e-40");
        return noDilution && fair && exact && r.remainder.gte(0);
      }),
      { numRuns: 3000 },
    );
  });

  it("ilk katkı 1.000 TL birim fiyatından birime döner", () => {
    fc.assert(
      fc.property(amountArb, (amount) => {
        const r = unitsForContribution(amount, new D(0), new D(0));
        return r.units.times(1000).plus(r.remainder).eq(amount) && r.remainder.gte(0) && r.remainder.lt("1e-15");
      }),
    );
  });

  it("en büyük kalan yöntemi: gösterilen kuruşların toplamı tam olarak toplamın yuvarlanmışına eşit", () => {
    fc.assert(
      fc.property(fc.array(fc.bigInt({ min: 0n, max: 10n ** 30n }), { minLength: 1, maxLength: 40 }), (raw) => {
        const values = raw.map((k) => new D(k.toString()).div(new D(10).pow(18)));
        const out = largestRemainder(values);
        const total = values.reduce((a, b) => a.plus(b), new D(0));
        const sumOut = out.reduce((a, b) => a.plus(b), new D(0));
        return sumOut.eq(total.toDecimalPlaces(2, D.ROUND_HALF_EVEN)) && out.every((o, i) => o.minus(values[i]!).abs().lt("0.01"));
      }),
      { numRuns: 2000 },
    );
  });

  it("tutar girişi sessizce yuvarlanmaz", () => {
    expect(() => parseAmount("10,005", 2)).toThrow(/ondalık/);
    expect(() => parseAmount("1.000,50", 2)).toThrow();
    expect(() => parseAmount("1e5", 2)).toThrow();
    expect(() => parseAmount("-5", 2)).toThrow();
    expect(() => parseAmount("0", 2)).toThrow();
    expect(parseAmount("1234,5", 2).toFixed()).toBe("1234.5");
  });
});

/** Tekrarlanabilir rastgele sayı üreteci (mulberry32). Başarısızlıkta tohum yazdırılır. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("rastgele işlem dizisi gerçek veritabanında: haklar = NAV, kimse sulandırılmaz", () => {
  const SEED = Number(process.env.KAF_TEST_SEED ?? 20261201);
  const days = pastWeekdays(14, 40);
  let fund: Fund;

  beforeAll(async () => {
    await freshDatabase();
    fund = await setupFund(["Üye 1", "Üye 2", "Üye 3", "Üye 4", "Üye 5"]);
  });
  afterAll(closePool);

  it(`tohum ${SEED}: her gün sonunda üye değerlerinin toplamı NAV'a eşit, katkılar mevcut üyeleri etkilemez`, { timeout: 120_000 }, async () => {
    const rand = rng(SEED);
    const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)]!;
    const money = (min: number, max: number) => (min + Math.floor(rand() * (max - min) * 100) / 100).toFixed(2);
    let gold = new D(0);
    let deposits = 0;
    for (const [i, day] of days.entries()) {
      const price = money(3000, 6000);
      await approvedPrice(fund, "XAU_BANKA", day, price);
      // Ara sıra alım/satım (aynı gün, katkılardan önce)
      if (i > 0 && rand() < 0.5) {
        const { v } = await positions(day, "sonra");
        const cash = v.lines.find((l) => l.code === "1001")?.quantity ?? new D(0);
        if (rand() < 0.6 && cash.gt(1000)) {
          const qty = cash.times(rand() * 0.8).div(price).toDecimalPlaces(4, D.ROUND_FLOOR);
          if (qty.gt(0)) {
            const gross = qty.times(price).toDecimalPlaces(2, D.ROUND_FLOOR);
            await trade(fund, "alim", fund.goldAccount, qty.toFixed(), gross.toFixed(), day, money(0, 20));
            gold = gold.plus(qty);
          }
        } else if (gold.gt(0)) {
          const qty = gold.times(rand()).toDecimalPlaces(4, D.ROUND_FLOOR);
          if (qty.gt(0)) {
            await trade(fund, "satim", fund.goldAccount, qty.toFixed(), qty.times(price).toDecimalPlaces(2, D.ROUND_FLOOR).toFixed(), day, money(0, 5));
            gold = gold.minus(qty);
          }
        }
      }
      const before = await positions(day, "once");
      const depositors = new Set<string>();
      const n = i === 0 ? 2 : Math.floor(rand() * 4);
      for (let k = 0; k < n; k++) {
        const m = pick(fund.members);
        const r = await deposit(fund, m, money(1, 60000), day);
        expect(r.status, JSON.stringify(r)).toBe("birime_donustu");
        depositors.add(m.user.memberId);
        deposits += 1;
      }
      const after = await positions(day, "sonra");
      // 1) Toplamlar
      const sumUnits = after.list.reduce((a, p) => a.plus(p.units), new D(0));
      const sumValue = after.list.reduce((a, p) => a.plus(p.value), new D(0));
      const sumDisplay = after.list.reduce((a, p) => a.plus(p.displayValue), new D(0));
      expect(sumUnits.eq(after.v.unitsOutstanding), `tohum ${SEED} gün ${day}: birim toplamı`).toBe(true);
      expect(sumValue.minus(after.v.nav).abs().lt("1e-20"), `tohum ${SEED} gün ${day}: değer toplamı`).toBe(true);
      expect(sumDisplay.eq(after.v.nav.toDecimalPlaces(2, D.ROUND_HALF_EVEN)), `tohum ${SEED} gün ${day}: kuruş toplamı`).toBe(true);
      // 2) Katkı yapmayan üyelerin değeri katkılardan etkilenmez (yalnızca birime dönüşmeyen çok küçük kalan kadar artabilir)
      for (const p of before.list) {
        if (depositors.has(p.memberId)) continue;
        const diff = after.byMember.get(p.memberId)!.value.minus(p.value);
        expect(diff.gte(0) && diff.lt("1e-9"), `tohum ${SEED} gün ${day}: ${p.fullName} değeri ${diff.toFixed()} değişti`).toBe(true);
      }
    }
    expect(deposits).toBeGreaterThan(5);
    // 3) Defter: altın miktarı beklenenle aynı
    const last = await positions(days[days.length - 1]!, "sonra");
    expect((last.v.lines.find((l) => l.code === "1002")?.quantity ?? new D(0)).eq(gold)).toBe(true);
  });

  it("geçmiş tarihli alım, sonraki bir günde hesabı eksiye düşürecekse onaylanmaz", async () => {
    const today = todayIstanbul();
    const yesterday = addDays(today, -1);
    const { v } = await positions(days[days.length - 1]!, "sonra");
    const cash = v.lines.find((l) => l.code === "1001")!.quantity;
    // Bugün nakdin 1.000 TL dışında tamamıyla altın alınır.
    await trade(fund, "alim", fund.goldAccount, "1", cash.minus(1000).toFixed(2), today);
    // Dün için 2.000 TL'lik alım: dünkü bakiye yeterli, ama bugünkü alımdan sonra hesap eksiye düşerdi.
    await stepUp(fund.admin);
    const id = await createTrade(fund.admin.actor, {
      side: "alim", assetAccountId: fund.goldAccount, cashAccountId: fund.tryAccount, quantity: "0,5", grossAmount: "2000", valueDate: yesterday, evidence: evidence(),
    });
    await stepUp(fund.deputy);
    await expect(approveTrade(fund.deputy.actor, id)).rejects.toThrow(/yeterli bakiye/);
    const n = await withDb(async (db) => (await db.query("select count(*)::int as n from trades where status = 'onay_bekliyor'")).rows[0].n);
    expect(n).toBe(1);
  });
});
