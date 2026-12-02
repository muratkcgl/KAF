import { requireActiveMember } from "../authz/roles";
import { many, maybeOne, withDb } from "../db";
import { KafError } from "../errors";
import type { Actor } from "../actor";
import { todayIstanbul } from "../finance/dates";
import { D, ZERO, type Dec } from "../finance/money";
import { memberPositions, valuate } from "../finance/nav";
import { fundPerformance, type PerformanceRow } from "./build";
import { exactUnitPrice, lotPerformance, remainingLots, xirr, type CashFlow, type LotState } from "./returns";

/**
 * Üye paneli (talimat Madde 18). Bütün üyeler birbirinin panelini görebilir (şeffaflık); sıralama veya karşılaştırma yoktur.
 * Değerler bugünün onaylı fiyatlarıyla, günün bütün hareketleri dahil hesaplanır; fiyat eksikse değer gösterilmez.
 */
export interface MemberPanel {
  memberId: string;
  name: string;
  status: string;
  today: string;
  missingPrices: string[];
  units: Dec;
  share: Dec | null;
  unitPrice: Dec | null;
  value: Dec | null;
  invested: Dec;
  withdrawn: Dec;
  gain: Dec | null;
  gainRate: Dec | null;
  xirr: Dec | null;
  lots: (LotState & { navDate: string; acquiredPrice: Dec; value: Dec | null; cost: Dec; gain: Dec | null; rate: Dec | null })[];
  corrections: { date: string; units: Dec }[];
  withdrawals: { date: string; units: Dec; amount: Dec }[];
  monthly: { month: string; amount: Dec; count: number }[];
  performance: PerformanceRow[];
  /** Varlık dağılımı: fonun varlıklarının türlere dağılımı ve üyenin değerinin aynı oranla dağılımı. */
  assets: { assetType: string; value: Dec; share: Dec }[];
}

export async function memberPanel(actor: Actor, memberId: string): Promise<MemberPanel | null> {
  if (!/^[0-9a-f-]{36}$/.test(memberId)) return null;
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    const m = await maybeOne<{ id: string; full_name: string; status: string }>(
      db, "select m.id, u.full_name, m.status from members m join users u on u.id = m.user_id where m.id = $1", [memberId],
    );
    if (!m) throw new KafError("bulunamadi", "Üye bulunamadı.");
    const today = todayIstanbul();
    const v = await valuate(db, today, "sonra");
    const priced = v.missingPrices.length === 0;
    const pos = priced ? (await memberPositions(db, v, "sonra")).find((p) => p.memberId === memberId) : undefined;
    const lotRows = await many<{ id: string; acquired_date: string; amount_tl: string; units: string; settlement: boolean; nav: string | null; uo: string | null; nav_date: string }>(
      db,
      `select l.id, l.acquired_date, l.amount_tl::text, l.units::text, (l.settlement_id is not null) as settlement, s.nav::text, s.units_outstanding::text as uo, s.nav_date
         from unit_lots l join nav_snapshots s on s.id = l.nav_snapshot_id where l.member_id = $1 order by l.acquired_date, l.created_at`,
      [memberId],
    );
    const tx = await many<{ effective_date: string; kind: string; units_delta: string; amount: string | null }>(
      db,
      `select t.effective_date, t.kind, t.units_delta::text, w.amount_tl::text as amount
         from unit_transactions t left join withdrawal_requests w on w.id = t.withdrawal_request_id
        where t.member_id = $1 and t.kind <> 'ihrac' order by t.effective_date, t.created_at`,
      [memberId],
    );
    const units = new D((await maybeOne<{ u: string }>(db, "select coalesce(sum(units_delta), 0)::text as u from unit_transactions where member_id = $1", [memberId]))!.u);
    const withdrawals = tx.filter((t) => t.kind === "itfa").map((t) => ({ date: t.effective_date, units: new D(t.units_delta).negated(), amount: new D(t.amount ?? 0) }));
    const corrections = tx.filter((t) => t.kind === "duzeltme").map((t) => ({ date: t.effective_date, units: new D(t.units_delta) }));
    const removals = [...withdrawals.map((w) => ({ date: w.date, units: w.units })), ...corrections.filter((c) => c.units.lt(0)).map((c) => ({ date: c.date, units: c.units.negated() }))];
    const states = remainingLots(
      lotRows.map((l) => ({ id: l.id, date: l.acquired_date, amount: new D(l.amount_tl), units: new D(l.units), source: l.settlement ? "yatirim_payi" as const : "katki" as const })),
      removals,
    );
    const byId = new Map(lotRows.map((l) => [l.id, l]));
    const lots = states.map((l) => {
      const r = byId.get(l.id)!;
      const acquiredPrice = exactUnitPrice({ nav: new D(r.nav ?? 0), units: new D(r.uo ?? 0) });
      if (!priced) return { ...l, navDate: r.nav_date, acquiredPrice, value: null, cost: l.amount.times(l.remainingUnits).dividedBy(l.units), gain: null, rate: null };
      const p = lotPerformance(l, v.nav, v.unitsOutstanding);
      return { ...l, navDate: r.nav_date, acquiredPrice, value: p.value, cost: p.cost, gain: p.gain, rate: p.pct };
    });
    const invested = lots.reduce((a, l) => a.plus(l.amount), ZERO);
    const withdrawn = withdrawals.reduce((a, w) => a.plus(w.amount), ZERO);
    const value = priced ? (pos?.displayValue ?? ZERO) : null;
    const gain = value === null ? null : value.plus(withdrawn).minus(invested);
    const flows: CashFlow[] = [...lots.map((l) => ({ date: l.date, amount: l.amount.negated() })), ...withdrawals.map((w) => ({ date: w.date, amount: w.amount }))];
    if (value !== null && value.gt(0)) flows.push({ date: today, amount: value });
    const monthlyMap = new Map<string, { amount: Dec; count: number }>();
    for (const l of lots.filter((x) => x.source === "katki")) {
      const k = l.date.slice(0, 7);
      const cur = monthlyMap.get(k) ?? { amount: ZERO, count: 0 };
      monthlyMap.set(k, { amount: cur.amount.plus(l.amount), count: cur.count + 1 });
    }
    const share = priced && !v.unitsOutstanding.isZero() ? units.dividedBy(v.unitsOutstanding) : priced ? ZERO : null;
    const byType = new Map<string, Dec>();
    if (priced) for (const l of v.lines) if (l.kind === "varlik") byType.set(l.assetType, (byType.get(l.assetType) ?? ZERO).plus(l.value!));
    const assets = [...byType.entries()].map(([assetType, total]) => ({
      assetType, share: v.totalAssets.isZero() ? ZERO : total.dividedBy(v.totalAssets),
      value: v.totalAssets.isZero() ? ZERO : (value ?? ZERO).times(total).dividedBy(v.totalAssets),
    }));
    return {
      memberId, name: m.full_name, status: m.status, today, missingPrices: v.missingPrices, units, share,
      unitPrice: priced ? exactUnitPrice({ nav: v.nav, units: v.unitsOutstanding }) : null, value, invested, withdrawn, gain,
      gainRate: gain === null || invested.isZero() ? null : gain.dividedBy(invested),
      xirr: value === null ? null : xirr(flows),
      lots, corrections, withdrawals,
      monthly: [...monthlyMap.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([month, x]) => ({ month, ...x })),
      performance: await fundPerformance(db, today),
      assets,
    };
  });
}

/** Panel seçimi için üyeler (ada göre; sıralama veya karşılaştırma yok). */
export async function panelMembers(actor: Actor) {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    return many<{ id: string; full_name: string; status: string }>(
      db,
      "select m.id, u.full_name, m.status from members m join users u on u.id = m.user_id where m.status <> 'aday' order by u.full_name, m.id",
    );
  });
}
