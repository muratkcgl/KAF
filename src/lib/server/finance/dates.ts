import { now } from "../clock";

const TZ = "Europe/Istanbul";
const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });

/** Bir anın İstanbul saatine göre tarihi (YYYY-MM-DD). */
export function istanbulDate(at: Date): string {
  return fmt.format(at);
}

export function todayIstanbul(): string {
  return istanbulDate(now());
}

export function isIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** İstanbul'da o günün bittiği an (ertesi gün 00:00). Türkiye 2016'dan beri sürekli UTC+3. */
export function istanbulDayEnd(iso: string): Date {
  return new Date(`${addDays(iso, 1)}T00:00:00+03:00`);
}

/** Gün sonu geçti mi? Resmi NAV gün sonu fiyatlarıyla, gün bittikten sonra hesaplanır. */
export function dayHasEnded(iso: string): boolean {
  return now().getTime() >= istanbulDayEnd(iso).getTime();
}

export function isWeekend(iso: string): boolean {
  const wd = new Date(`${iso}T00:00:00Z`).getUTCDay();
  return wd === 0 || wd === 6;
}

/** pg "date" tipini metin olarak okumak için. */
export function dateToIso(v: Date | string): string {
  if (typeof v === "string") return v.slice(0, 10);
  return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}`;
}
