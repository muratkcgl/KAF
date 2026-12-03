import { requireActiveMember } from "../authz/roles";
import { many, withDb } from "../db";
import type { Actor } from "../actor";
import { todayIstanbul } from "../finance/dates";
import { D, INITIAL_UNIT_PRICE, ZERO, formatTl, type Dec } from "../finance/money";
import type { MemberPosition, Valuation } from "../finance/nav";
import { exactUnitPrice } from "../reports/returns";

/**
 * Ana sayfa grafiklerinin verisi. Yalnızca kayıtlı gerçek hareketlerden üretilir; tahmin, doldurma veya örnek veri yoktur.
 * Her nokta iki biçimde taşınır: çizim için sayı (yalnızca konum hesaplar) ve gösterim için kesin ondalıktan biçimlenmiş metin.
 * Ekranda okunan bütün tutarlar metin alanlarından gelir, böylece grafik yüzünden yuvarlama farkı görünmez.
 */

export interface SeriesPoint {
  date: string;
  dateLabel: string;
  value: number;
  label: string;
}

export interface Slice {
  key: string;
  name: string;
  value: number;
  label: string;
  /** Yüzde, iki ondalıkla biçimlenmiş (ör. "42,17"). */
  percent: string;
}

export interface MonthFlow {
  month: string;
  monthLabel: string;
  inflow: number;
  inflowLabel: string;
  outflow: number;
  outflowLabel: string;
}

export interface DashboardCharts {
  /** Resmi gün sonu kayıtlarından birim değeri ve fon büyüklüğü (eskiden yeniye). */
  unitPrice: SeriesPoint[];
  navHistory: SeriesPoint[];
  /** Fonun varlıklarının türlere göre dağılımı (bugünün değerlemesi). */
  allocation: Slice[];
  liabilitiesLabel: string | null;
  /** Üyelerin payları (büyükten küçüğe). */
  shares: Slice[];
  /** Son 12 ay içinde, hareket olan ilk aydan bu aya kadar aylık para girişi ve çıkışı. */
  flows: MonthFlow[];
  /** Son resmi gün sonu birim değerinin başlangıç değerine (1.000 TL) göre değişimi; resmi kayıt yoksa null. */
  sinceInception: { percent: string; positive: boolean; asOf: string } | null;
  /**
   * Kaydedilmiş ama henüz birime çevrilmemiş para girişleri. Bu para, valör gününün resmi gün sonu değeri belli olup
   * birime çevrilince deftere ve fon değerine girer; o zamana kadar fon değerinde görünmez.
   */
  pendingDeposits: { count: number; totalLabel: string; todayCount: number; olderCount: number } | null;
}

const MONTHS = ["Oca", "Şub", "Mar", "Nis", "May", "Haz", "Tem", "Ağu", "Eyl", "Eki", "Kas", "Ara"];
const LONG_MONTHS = ["Ocak", "Şubat", "Mart", "Nisan", "Mayıs", "Haziran", "Temmuz", "Ağustos", "Eylül", "Ekim", "Kasım", "Aralık"];

export function shortDate(iso: string): string {
  return `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}`;
}

function monthLabel(month: string): string {
  return `${LONG_MONTHS[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;
}

/** Bir ayı n ay kaydırır (YYYY-MM). */
export function shiftMonth(month: string, n: number): string {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7)) - 1 + n;
  const yy = y + Math.floor(m / 12);
  const mm = ((m % 12) + 12) % 12;
  return `${yy}-${String(mm + 1).padStart(2, "0")}`;
}

/** Yüzdeyi kesin ondalıkla hesaplar; toplam sıfırsa "0,00". */
export function percentOf(part: Dec, total: Dec): string {
  return total.isZero() ? "0,00" : formatTl(part.div(total).times(100), 2);
}

const ASSET_GROUPS: Record<string, { key: string; name: string }> = {
  TRY: { key: "TRY", name: "Türk lirası" },
  USD: { key: "USD", name: "Dolar" },
  EUR: { key: "EUR", name: "Euro" },
  XAU_BANKA: { key: "XAU_BANKA", name: "Banka altını" },
  XAU_YATIRIM: { key: "XAU_YATIRIM", name: "Yatırım hesabı altını" },
  XAU_FIZIKI: { key: "XAU_FIZIKI", name: "Fiziki altın" },
};

/** Varlık satırlarını türlere göre toplar. Değeri olmayan (fiyatı eksik) satır varsa dağılım gösterilmez. */
export function allocationOf(v: Valuation): { slices: Slice[]; liabilities: Dec } | null {
  const sums = new Map<string, { name: string; value: Dec }>();
  for (const l of v.lines) {
    if (l.kind !== "varlik") continue;
    if (l.value === null) return null;
    const g = ASSET_GROUPS[l.assetType] ?? { key: l.assetType, name: l.assetType };
    const cur = sums.get(g.key) ?? { name: g.name, value: ZERO };
    cur.value = cur.value.plus(l.value);
    sums.set(g.key, cur);
  }
  const total = v.totalAssets;
  const slices = [...sums.entries()]
    .filter(([, s]) => !s.value.isZero())
    .sort((a, b) => b[1].value.comparedTo(a[1].value))
    .map(([key, s]) => ({ key, name: s.name, value: s.value.toNumber(), label: formatTl(s.value), percent: percentOf(s.value, total) }));
  return { slices, liabilities: v.totalLiabilities };
}

export function sharesOf(positions: MemberPosition[], unitsOutstanding: Dec): Slice[] {
  return positions
    .filter((p) => !p.units.isZero())
    .sort((a, b) => b.units.comparedTo(a.units))
    .map((p) => ({ key: p.memberId, name: p.fullName, value: p.displayValue.toNumber(), label: formatTl(p.displayValue), percent: percentOf(p.units, unitsOutstanding) }));
}

/** Aylık girişleri ve çıkışları, hareket olan ilk aydan bu aya kadar boşluksuz sıralar (en çok 12 ay). */
export function monthlyFlows(rows: { month: string; inflow: string; outflow: string }[], currentMonth: string): MonthFlow[] {
  if (rows.length === 0) return [];
  const from = shiftMonth(currentMonth, -11);
  const byMonth = new Map(rows.map((r) => [r.month, r]));
  const first = rows.map((r) => r.month).filter((m) => m >= from).sort()[0];
  if (!first) return [];
  const out: MonthFlow[] = [];
  for (let m = first; m <= currentMonth; m = shiftMonth(m, 1)) {
    const r = byMonth.get(m);
    const inflow = new D(r?.inflow ?? "0");
    const outflow = new D(r?.outflow ?? "0");
    out.push({ month: m, monthLabel: monthLabel(m), inflow: inflow.toNumber(), inflowLabel: formatTl(inflow), outflow: outflow.toNumber(), outflowLabel: formatTl(outflow) });
  }
  return out;
}

/**
 * Ana sayfa grafikleri. Dağılım ve paylar, ana sayfanın zaten hesapladığı bugünkü değerlemeden alınır
 * (aynı sayılar iki kez, iki farklı yoldan hesaplanmasın diye); fiyat eksikse bu iki grafik boş kalır.
 */
export async function dashboardCharts(
  actor: Actor,
  current: { valuation: Valuation; positions: MemberPosition[] } | null,
): Promise<DashboardCharts> {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    const snaps = await many<{ nav_date: string; nav: string; units_outstanding: string }>(
      db,
      "select nav_date, nav::text, units_outstanding::text from nav_snapshots order by nav_date",
    );
    const currentMonth = todayIstanbul().slice(0, 7);
    const flowRows = await many<{ month: string; inflow: string; outflow: string }>(
      db,
      `select month, sum(inflow)::text as inflow, sum(outflow)::text as outflow from (
         select to_char(acquired_date, 'YYYY-MM') as month, amount_tl as inflow, 0::numeric as outflow from unit_lots
         union all
         select to_char(nav_date, 'YYYY-MM'), 0, amount_tl from withdrawal_requests where units_redeemed is not null and amount_tl is not null
       ) x group by month order by month`,
    );
    const today = todayIstanbul();
    const pend = await many<{ value_date: string; amount: string }>(
      db,
      `select c.value_date, c.actual_amount::text as amount from deposit_notices d
         join deposit_confirmations c on c.deposit_notice_id = d.id and c.decision = 'onay' where d.status = 'onaylandi'`,
    );
    const pendingDeposits = pend.length === 0 ? null : {
      count: pend.length,
      totalLabel: formatTl(pend.reduce((a, r) => a.plus(r.amount), ZERO)),
      todayCount: pend.filter((r) => r.value_date >= today).length,
      olderCount: pend.filter((r) => r.value_date < today).length,
    };
    const unitPrice: SeriesPoint[] = [];
    const navHistory: SeriesPoint[] = [];
    for (const s of snaps) {
      const nav = new D(s.nav);
      const price = exactUnitPrice({ nav, units: new D(s.units_outstanding) });
      const dateLabel = shortDate(s.nav_date);
      unitPrice.push({ date: s.nav_date, dateLabel, value: price.toNumber(), label: formatTl(price, 4) });
      navHistory.push({ date: s.nav_date, dateLabel, value: nav.toNumber(), label: formatTl(nav) });
    }
    const last = snaps.at(-1);
    let sinceInception: DashboardCharts["sinceInception"] = null;
    if (last) {
      const change = exactUnitPrice({ nav: new D(last.nav), units: new D(last.units_outstanding) }).div(INITIAL_UNIT_PRICE).minus(1);
      sinceInception = { percent: formatTl(change.times(100), 2), positive: !change.isNegative(), asOf: shortDate(last.nav_date) };
    }
    const alloc = current ? allocationOf(current.valuation) : null;
    return {
      unitPrice,
      navHistory,
      allocation: alloc?.slices ?? [],
      liabilitiesLabel: alloc && !alloc.liabilities.isZero() ? formatTl(alloc.liabilities) : null,
      shares: current ? sharesOf(current.positions, current.valuation.unitsOutstanding) : [],
      flows: monthlyFlows(flowRows, currentMonth),
      sinceInception,
      pendingDeposits,
    };
  });
}
