import { D, INITIAL_UNIT_PRICE, ZERO, type Dec } from "../finance/money";

/**
 * Getiri hesapları (saf fonksiyonlar). Tasarım belgesi:
 * - Fon performansı zaman ağırlıklıdır: iki resmi NAV kaydı arasındaki birim fiyatı değişimi (katkı ve çekimler birim
 *   fiyatını değiştirmez, bu yüzden getiriyi bozmaz). Birim fiyatı yuvarlanmış değer yerine NAV / birim ile hesaplanır.
 * - Üyenin genel getirisi para ağırlıklıdır: yıllık iç verim oranı (XIRR). Nakit akışları: her katkı (−), her çekim (+)
 *   ve bugünkü değer (+).
 * Sonuçlar yalnızca gösterim içindir; hiçbir hak hesabında kullanılmaz.
 */

export interface PricePoint {
  date: string;
  nav: Dec;
  units: Dec;
}

/** Bir NAV kaydının tam birim fiyatı. Dolaşımda birim yoksa başlangıç fiyatı (Karar 7). */
export function exactUnitPrice(p: { nav: Dec; units: Dec }): Dec {
  return p.units.isZero() ? INITIAL_UNIT_PRICE : p.nav.dividedBy(p.units);
}

/** Zaman ağırlıklı getiri: bitiş fiyatı / başlangıç fiyatı − 1. */
export function timeWeightedReturn(start: Dec, end: Dec): Dec {
  if (start.lte(0)) throw new Error("Başlangıç birim fiyatı pozitif olmalı");
  return end.dividedBy(start).minus(1);
}

export interface CashFlow {
  date: string;
  /** Üyenin cebinden çıkan para eksi, üyeye dönen (veya bugünkü değer) artı. */
  amount: Dec;
}

const X = D.clone({ precision: 40, rounding: D.ROUND_HALF_EVEN });
type XDec = InstanceType<typeof X>;

function days(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

function npv(rate: XDec, flows: { t: XDec; a: XDec }[]): XDec {
  const base = rate.plus(1);
  return flows.reduce((s, f) => s.plus(f.a.dividedBy(base.pow(f.t))), new X(0));
}

/**
 * Yıllık iç verim oranı (gün/365). Yarılama yöntemiyle 1e-10 hassasiyetle bulunur; sonuç tektir çünkü akışlar
 * önce eksi sonra artıdır. Hesaplanamıyorsa (tek yönlü akış, bir günden kısa süre) null döner.
 */
export function xirr(cashFlows: CashFlow[]): Dec | null {
  const flows = cashFlows.filter((f) => !f.amount.isZero()).sort((a, b) => a.date.localeCompare(b.date));
  if (flows.length < 2) return null;
  if (!flows.some((f) => f.amount.lt(0)) || !flows.some((f) => f.amount.gt(0))) return null;
  const first = flows[0]!.date;
  if (days(first, flows[flows.length - 1]!.date) < 1) return null;
  const xs = flows.map((f) => ({ t: new X(days(first, f.date)).dividedBy(365), a: new X(f.amount.toFixed()) }));
  let lo = new X("-0.9999");
  let hi = new X(10);
  const fLo = npv(lo, xs);
  let fHi = npv(hi, xs);
  // Çok yüksek getirilerde üst sınırı genişlet.
  for (let i = 0; i < 6 && fLo.times(fHi).gt(0); i++) {
    hi = hi.times(10);
    fHi = npv(hi, xs);
  }
  if (fLo.times(fHi).gt(0)) return null;
  for (let i = 0; i < 200 && hi.minus(lo).gt("1e-12"); i++) {
    const mid = lo.plus(hi).dividedBy(2);
    const fm = npv(mid, xs);
    if (fm.isZero()) return new D(mid.toFixed());
    if (fm.times(fLo).gt(0)) lo = mid;
    else hi = mid;
  }
  return new D(lo.plus(hi).dividedBy(2).toDecimalPlaces(10).toFixed());
}

export interface Lot {
  id: string;
  date: string;
  amount: Dec;
  units: Dec;
  source: "katki" | "yatirim_payi";
}

export interface LotState extends Lot {
  remainingUnits: Dec;
}

/**
 * Edinim kayıtlarının kalan birimleri: çekimler en eski edinimden başlayarak düşülür (ilk giren ilk çıkar).
 * removals: tarih sırasıyla itfa edilen (veya düzeltmeyle düşülen) birimler (pozitif sayı).
 */
export function remainingLots(lots: Lot[], removals: { date: string; units: Dec }[]): LotState[] {
  const out = [...lots].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id)).map((l) => ({ ...l, remainingUnits: l.units }));
  for (const r of [...removals].sort((a, b) => a.date.localeCompare(b.date))) {
    let left = r.units;
    for (const l of out) {
      if (left.lte(0)) break;
      if (l.date > r.date || l.remainingUnits.lte(0)) continue;
      const take = D.min(left, l.remainingUnits);
      l.remainingUnits = l.remainingUnits.minus(take);
      left = left.minus(take);
    }
  }
  return out;
}

/** Bir edinimin bugünkü durumu: kalan birimlerin değeri ve kalan kısmın maliyetine göre kazanç. */
export function lotPerformance(l: LotState, nav: Dec, unitsOutstanding: Dec): { value: Dec; cost: Dec; gain: Dec; pct: Dec | null } {
  const value = unitsOutstanding.isZero() ? ZERO : nav.times(l.remainingUnits).dividedBy(unitsOutstanding);
  const cost = l.units.isZero() ? ZERO : l.amount.times(l.remainingUnits).dividedBy(l.units);
  const gain = value.minus(cost);
  return { value, cost, gain, pct: cost.isZero() ? null : gain.dividedBy(cost) };
}
