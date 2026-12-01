import { KafError } from "../errors";
import { D, INITIAL_UNIT_PRICE, UNIT_DECIMALS, ZERO, floorTo, type Dec } from "./money";

/**
 * Bir katkının alacağı birim (saf fonksiyon, veritabanından bağımsız test edilir).
 * - nav ve unitsOutstanding: o günün katkıları eklenmeden önceki NAV ve dolaşımdaki birim.
 * - Fonda hiç birim yoksa başlangıç birim fiyatı 1.000 TL'dir (Karar 7); bu durumda NAV sıfır olmalı.
 * - Birim sayısı 18. ondalıkta aşağı yuvarlanır (Karar 8). Yuvarlanmış birim fiyatı kullanılmaz:
 *   birim = tutar × U / NAV. Birime dönüşmeyen çok küçük kalan fonda kalır ve kayda geçer.
 */
export function unitsForContribution(amount: Dec, nav: Dec, unitsOutstanding: Dec): { units: Dec; remainder: Dec } {
  if (amount.lte(0)) throw new Error("Katkı tutarı pozitif olmalı");
  if (unitsOutstanding.isZero()) {
    if (!nav.isZero()) {
      throw new KafError("nav_tutarsiz", "Fonda dolaşımda birim yokken net varlık sıfır değil; birim fiyatı belirlenemez. Yöneticiye bildirin.");
    }
    const units = floorTo(amount.dividedBy(INITIAL_UNIT_PRICE), UNIT_DECIMALS);
    return { units, remainder: amount.minus(units.times(INITIAL_UNIT_PRICE)) };
  }
  if (nav.lte(0)) throw new KafError("nav_negatif", "Fonun net varlık değeri sıfır veya negatif; katkı birime dönüştürülemez.");
  const units = floorTo(amount.times(unitsOutstanding).dividedBy(nav), UNIT_DECIMALS);
  if (units.lte(0)) throw new KafError("tutar_kucuk", "Katkı tutarı bir birimin çok küçük bir kesrine bile yetmiyor.");
  // Kalan = (tutar·U − birim·NAV) / U ; pay kesin, sonuç negatif olamaz.
  const remainder = amount.times(unitsOutstanding).minus(units.times(nav)).dividedBy(unitsOutstanding);
  return { units, remainder: remainder.lt(0) ? ZERO : remainder };
}

/** Bilgi amaçlı birim fiyatı (hesaplarda kullanılmaz). */
export function unitPrice(nav: Dec, unitsOutstanding: Dec): Dec {
  return unitsOutstanding.isZero() ? INITIAL_UNIT_PRICE : nav.dividedBy(unitsOutstanding).toDecimalPlaces(UNIT_DECIMALS, D.ROUND_HALF_EVEN);
}

/** Üye değeri: NAV × u / U (birim fiyatı üzerinden değil). */
export function memberValue(nav: Dec, unitsOutstanding: Dec, memberUnits: Dec): Dec {
  if (unitsOutstanding.isZero()) return ZERO;
  return nav.times(memberUnits).dividedBy(unitsOutstanding);
}
