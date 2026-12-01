import Decimal from "decimal.js";
import { KafError } from "../errors";

/**
 * Finansal hesaplar için ayrı bir Decimal örneği: 60 anlamlı basamak. Varsayılan yuvarlama
 * yalnızca ara işlemlerde devreye girer; kurala bağlı yuvarlamalar (birim ihracında 18. ondalıkta
 * aşağı, ödemede kuruşta aşağı) her zaman açıkça yapılır.
 */
export const D = Decimal.clone({ precision: 60, rounding: Decimal.ROUND_HALF_EVEN, toExpNeg: -40, toExpPos: 60 });
export type Dec = InstanceType<typeof D>;

export const ZERO = new D(0);
export const UNIT_DECIMALS = 18;
export const TL_DECIMALS = 2;
/** Karar 7: ilk katkıda birim fiyatı 1.000 TL. */
export const INITIAL_UNIT_PRICE = new D(1000);

export function dec(v: string | number | Dec): Dec {
  return new D(v);
}

/** Veritabanına yazmak için tam hassasiyetli metin (bilimsel gösterim yok). */
export function toDb(v: Dec): string {
  return v.toFixed();
}

/** Belirtilen ondalıkta aşağı (sıfıra doğru değil, eksi sonsuza doğru) yuvarlar. */
export function floorTo(v: Dec, dp: number): Dec {
  return v.toDecimalPlaces(dp, D.ROUND_FLOOR);
}

/**
 * Kullanıcının girdiği tutarı katı biçimde okur. "1234,56" ve "1234.56" kabul edilir; binlik
 * ayırıcı, bilimsel gösterim ve izin verilenden fazla ondalık reddedilir (sessiz yuvarlama yok).
 */
export function parseAmount(raw: string, maxDecimals: number, label = "Tutar"): Dec {
  const s = raw.trim().replace(",", ".");
  if (!/^\d{1,15}(\.\d+)?$/.test(s)) throw new KafError("tutar", `${label} geçerli bir sayı olmalı (ör. 1250,50).`);
  const frac = s.split(".")[1] ?? "";
  if (frac.length > maxDecimals) {
    throw new KafError("tutar", `${label} en fazla ${maxDecimals} ondalık basamak içerebilir.`);
  }
  const v = new D(s);
  if (v.lte(0)) throw new KafError("tutar", `${label} sıfırdan büyük olmalı.`);
  return v;
}

/** İşaretli tutar okur (düzeltme satırları için): "-125,50" veya "125,50". Sıfır kabul edilmez. */
export function parseSignedAmount(raw: string, maxDecimals: number, label = "Tutar"): Dec {
  const t = raw.trim();
  const neg = t.startsWith("-");
  const v = parseAmount(neg ? t.slice(1) : t, maxDecimals, label);
  return neg ? v.negated() : v;
}

/**
 * "En büyük kalan" yöntemi: her değeri dp ondalığa aşağı yuvarlar, kalan en küçük birimleri en
 * büyük kesirli kalana sahip olanlara dağıtır. Sonuçların toplamı, toplamın dp'ye yuvarlanmış
 * haline tam olarak eşit olur. Eşitlikte giriş sırası korunur (belirlenimci).
 */
export function largestRemainder(values: Dec[], dp = TL_DECIMALS): Dec[] {
  if (values.length === 0) return [];
  const total = values.reduce((a, b) => a.plus(b), ZERO);
  const target = total.toDecimalPlaces(dp, D.ROUND_HALF_EVEN);
  const floors = values.map((v) => floorTo(v, dp));
  const step = new D(1).dividedBy(new D(10).pow(dp));
  let missing = target.minus(floors.reduce((a, b) => a.plus(b), ZERO)).dividedBy(step).toNumber();
  const order = values
    .map((v, i) => ({ i, rem: v.minus(floors[i]!) }))
    .sort((a, b) => b.rem.comparedTo(a.rem) || a.i - b.i);
  const out = [...floors];
  for (let k = 0; missing > 0 && k < order.length; k++, missing--) {
    out[order[k]!.i] = out[order[k]!.i]!.plus(step);
  }
  return out;
}

/** Türkçe para gösterimi: 1.234,56 */
export function formatTl(v: Dec | string, dp = 2): string {
  const d = typeof v === "string" ? new D(v) : v;
  const fixed = d.toDecimalPlaces(dp, D.ROUND_HALF_EVEN).toFixed(dp);
  const [int, frac] = fixed.split(".");
  const neg = int!.startsWith("-");
  const digits = neg ? int!.slice(1) : int!;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${neg ? "-" : ""}${grouped}${frac ? "," + frac : ""}`;
}
