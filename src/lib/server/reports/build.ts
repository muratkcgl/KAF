import { now } from "../clock";
import { many, maybeOne, type Db } from "../db";
import { KafError } from "../errors";
import { addDays, isIsoDate } from "../finance/dates";
import { D, ZERO, type Dec } from "../finance/money";
import { memberPositions, reconciliationChecks, valuate, type ReconciliationCheck, type Valuation } from "../finance/nav";
import { exactUnitPrice, timeWeightedReturn } from "./returns";

/**
 * Rapor verisi. Bütün rakamlar defterden, NAV kayıtlarından ve onaylı fiyatlardan türetilir; elle yazılan sayı yoktur.
 * Tutarlar tam hassasiyetli metin olarak tutulur (yuvarlama yalnızca gösterimde yapılır). Aynı veri ekranda, PDF'te ve
 * Excel'de kullanılır; aylık raporda sunulduğu andaki hâli saklanır.
 */
export interface ReportSummary {
  date: string;
  totalAssets: string;
  totalLiabilities: string;
  nav: string;
  units: string;
  unitPrice: string;
}

export interface PerformanceRow {
  label: string;
  startDate: string | null;
  endDate: string | null;
  startPrice: string | null;
  endPrice: string | null;
  /** Oran (0,05 = %5). Hesaplanamıyorsa null. */
  rate: string | null;
  note?: string;
}

export interface ReportData {
  schema: 1;
  from: string;
  to: string;
  generatedAt: string;
  opening: ReportSummary;
  closing: ReportSummary;
  official: { date: string; nav: string; units: string; unitPrice: string } | null;
  performance: PerformanceRow[];
  bridge: {
    openingNav: string; contributions: string; redemptions: string; otherEquity: string; income: string; expense: string;
    valuation: string; closingNav: string; balanced: boolean;
  };
  pnl: { code: string; name: string; kind: "gelir" | "gider"; amount: string }[];
  valuationChanges: { code: string; name: string; assetType: string; amount: string }[];
  flows: { date: string; memberId: string; member: string; kind: "katki" | "yatirim_payi" | "itfa" | "duzeltme"; amount: string | null; units: string }[];
  members: {
    memberId: string; name: string; status: string; openingUnits: string; closingUnits: string; openingValue: string; closingValue: string;
    share: string; contributed: string; withdrawn: string;
  }[];
  assets: { code: string; name: string; assetType: string; quantity: string; price: string; value: string; share: string }[];
  investments: { name: string; type: string; model: string; status: string; bookValue: string; poolLiability: string }[];
  bank: { account: string; statementDate: string | null; bankBalance: string | null; ledgerAtStatement: string | null; difference: string | null; ledgerAtEnd: string }[];
  checks: ReconciliationCheck[];
}

const s = (v: Dec) => v.toFixed();

function summary(v: Valuation): ReportSummary {
  return {
    date: v.date, totalAssets: s(v.totalAssets), totalLiabilities: s(v.totalLiabilities), nav: s(v.nav), units: s(v.unitsOutstanding),
    unitPrice: s(exactUnitPrice({ nav: v.nav, units: v.unitsOutstanding }).toDecimalPlaces(18, D.ROUND_HALF_EVEN)),
  };
}

export function addMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  const target = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, last));
  return target.toISOString().slice(0, 10);
}

export function monthEnd(month: string): string {
  return addDays(addMonths(`${month.slice(0, 7)}-01`, 1), -1);
}

interface Snap { nav_date: string; nav: string; units_outstanding: string }

async function snapshotAtOrBefore(db: Db, date: string): Promise<Snap | null> {
  return maybeOne<Snap>(db, "select nav_date, nav::text, units_outstanding::text from nav_snapshots where nav_date <= $1 order by nav_date desc limit 1", [date]);
}

const price = (x: Snap) => exactUnitPrice({ nav: new D(x.nav), units: new D(x.units_outstanding) });
const p18 = (v: Dec) => s(v.toDecimalPlaces(18, D.ROUND_HALF_EVEN));

/** Zaman ağırlıklı fon getirileri: dönem, son 3, 6, 12 ay ve kuruluştan beri (resmi NAV kayıtlarıyla). */
export async function fundPerformance(db: Db, to: string, periodFrom?: string): Promise<PerformanceRow[]> {
  const end = await snapshotAtOrBefore(db, to);
  const first = await maybeOne<Snap>(db, "select nav_date, nav::text, units_outstanding::text from nav_snapshots order by nav_date limit 1");
  const rows: PerformanceRow[] = [];
  const row = async (label: string, startDate: string | null): Promise<PerformanceRow> => {
    if (!end || !first) return { label, startDate, endDate: null, startPrice: null, endPrice: null, rate: null, note: "Henüz resmi NAV kaydı yok" };
    const endPrice = price(end);
    if (startDate === null) {
      // Kuruluştan beri: ilk birimler başlangıç fiyatıyla (1.000 TL) verildi.
      const start = exactUnitPrice({ nav: ZERO, units: ZERO });
      return { label, startDate: first.nav_date, endDate: end.nav_date, startPrice: p18(start), endPrice: p18(endPrice), rate: s(timeWeightedReturn(start, endPrice)) };
    }
    const st = await snapshotAtOrBefore(db, startDate);
    if (!st) {
      if (first.nav_date > startDate && label === "Dönem") {
        const start = exactUnitPrice({ nav: ZERO, units: ZERO });
        return { label, startDate: first.nav_date, endDate: end.nav_date, startPrice: p18(start), endPrice: p18(endPrice), rate: s(timeWeightedReturn(start, endPrice)), note: "Fon dönem içinde kuruldu" };
      }
      return { label, startDate, endDate: end.nav_date, startPrice: null, endPrice: p18(endPrice), rate: null, note: "Fon bu süreden daha yeni" };
    }
    const sp = price(st);
    return { label, startDate: st.nav_date, endDate: end.nav_date, startPrice: p18(sp), endPrice: p18(endPrice), rate: s(timeWeightedReturn(sp, endPrice)) };
  };
  if (periodFrom) rows.push(await row("Dönem", addDays(periodFrom, -1)));
  rows.push(await row("Son 3 ay", addMonths(to, -3)));
  rows.push(await row("Son 6 ay", addMonths(to, -6)));
  rows.push(await row("Son 1 yıl", addMonths(to, -12)));
  rows.push(await row("Kuruluştan beri", null));
  return rows;
}

/** [from, to] aralığının raporu (iki uç dahil). Aralığın iki ucunda da değerleme fiyatı eksiksiz olmalıdır. */
export async function buildReport(db: Db, from: string, to: string): Promise<ReportData> {
  if (!isIsoDate(from) || !isIsoDate(to) || from > to) throw new KafError("tarih", "Rapor tarih aralığı geçersiz.");
  const openingDate = addDays(from, -1);
  const open = await valuate(db, openingDate, "sonra");
  const close = await valuate(db, to, "sonra");
  for (const [v, label] of [[open, "başlangıç"], [close, "bitiş"]] as const) {
    if (v.missingPrices.length) {
      throw new KafError("fiyat_eksik", `Rapor hazırlanamadı: ${v.date} (${label}) için onaylı fiyat yok: ${v.missingPrices.join(", ")}. Tahmin yapılmaz; önce fiyat girilip onaylanmalı.`);
    }
  }

  // Defter hareketleri (aralık içi): hesap bazında TL toplamı ve özkaynak hareketlerinin kayıt türüne göre dağılımı.
  const moves = await many<{ id: string; code: string; name: string; kind: string; asset_type: string; tl: string }>(
    db,
    `select a.id, a.code, a.name, a.kind, a.asset_type, sum(l.tl_amount)::text as tl
       from journal_lines l join journal_entries e on e.id = l.entry_id join ledger_accounts a on a.id = l.account_id
      where e.value_date between $1 and $2 group by a.id, a.code, a.name, a.kind, a.asset_type order by a.code`,
    [from, to],
  );
  const equityByKind = await many<{ kind: string; tl: string }>(
    db,
    `select e.kind, sum(l.tl_amount)::text as tl from journal_lines l join journal_entries e on e.id = l.entry_id join ledger_accounts a on a.id = l.account_id
      where a.kind = 'ozkaynak' and e.value_date between $1 and $2 group by e.kind`,
    [from, to],
  );
  let contributions = ZERO, redemptions = ZERO, otherEquity = ZERO;
  for (const r of equityByKind) {
    const v = new D(r.tl).negated(); // özkaynak alacak (eksi) bakiyelidir
    if (r.kind === "katki") contributions = contributions.plus(v);
    else if (r.kind === "itfa") redemptions = redemptions.minus(v);
    else otherEquity = otherEquity.plus(v);
  }
  const pnl: ReportData["pnl"] = [];
  let income = ZERO, expense = ZERO;
  for (const m of moves) {
    if (m.kind === "gelir") {
      const v = new D(m.tl).negated();
      income = income.plus(v);
      pnl.push({ code: m.code, name: m.name, kind: "gelir", amount: s(v) });
    } else if (m.kind === "gider") {
      const v = new D(m.tl);
      expense = expense.plus(v);
      pnl.push({ code: m.code, name: m.name, kind: "gider", amount: s(v) });
    }
  }
  // Değerleme farkı: varlık/yükümlülük hesabının değer değişiminden deftere yazılan hareket çıkarılır (kayda geçmeyen fiyat etkisi).
  // Satır değeri işaretlidir: yükümlülük miktarı eksi olduğu için değeri de eksidir; NAV = bütün satır değerlerinin toplamı.
  const value = (v: Valuation) => new Map(v.lines.map((l) => [l.ledgerAccountId, { value: l.value! }]));
  const ov = value(open), cv = value(close);
  const booked = new Map(moves.map((m) => [m.id, new D(m.tl)]));
  const accounts = new Map<string, { code: string; name: string; assetType: string }>();
  for (const l of [...open.lines, ...close.lines]) accounts.set(l.ledgerAccountId, { code: l.code, name: l.name, assetType: l.assetType });
  for (const m of moves) if ((m.kind === "varlik" || m.kind === "yukumluluk") && !accounts.has(m.id)) accounts.set(m.id, { code: m.code, name: m.name, assetType: m.asset_type });
  const valuationChanges: ReportData["valuationChanges"] = [];
  let valuation = ZERO;
  for (const [id, a] of [...accounts.entries()].sort((x, y) => x[1].code.localeCompare(y[1].code))) {
    const diff = (cv.get(id)?.value ?? ZERO).minus(ov.get(id)?.value ?? ZERO).minus(booked.get(id) ?? ZERO);
    if (diff.isZero()) continue;
    valuation = valuation.plus(diff);
    valuationChanges.push({ code: a.code, name: a.name, assetType: a.assetType, amount: s(diff) });
  }
  const bridgeSum = open.nav.plus(contributions).minus(redemptions).plus(otherEquity).plus(income).minus(expense).plus(valuation);

  // Birim hareketleri.
  const flowRows = await many<{ effective_date: string; member_id: string; full_name: string; kind: string; units_delta: string; lot_amount: string | null; settlement: boolean; withdrawn: string | null }>(
    db,
    `select t.effective_date, t.member_id, u.full_name, t.kind, t.units_delta::text, l.amount_tl::text as lot_amount, (l.settlement_id is not null) as settlement,
            w.amount_tl::text as withdrawn
       from unit_transactions t join members m on m.id = t.member_id join users u on u.id = m.user_id
       left join unit_lots l on l.unit_transaction_id = t.id left join withdrawal_requests w on w.id = t.withdrawal_request_id
      where t.effective_date between $1 and $2 order by t.effective_date, t.created_at, t.id`,
    [from, to],
  );
  const flows: ReportData["flows"] = flowRows.map((r) => ({
    date: r.effective_date, memberId: r.member_id, member: r.full_name,
    kind: r.kind === "itfa" ? "itfa" : r.kind === "duzeltme" ? "duzeltme" : r.settlement ? "yatirim_payi" : "katki",
    amount: r.kind === "itfa" ? r.withdrawn : r.lot_amount, units: r.units_delta,
  }));

  const openPos = await memberPositions(db, open, "sonra");
  const closePos = await memberPositions(db, close, "sonra");
  const statuses = new Map((await many<{ id: string; status: string }>(db, "select id, status from members")).map((m) => [m.id, m.status]));
  const openBy = new Map(openPos.map((p) => [p.memberId, p]));
  const members: ReportData["members"] = [];
  for (const p of closePos) {
    const o = openBy.get(p.memberId);
    const mine = flows.filter((f) => f.memberId === p.memberId);
    if (p.units.isZero() && (!o || o.units.isZero()) && mine.length === 0) continue;
    const contributed = mine.filter((f) => f.kind === "katki" || f.kind === "yatirim_payi").reduce((a, f) => a.plus(f.amount ?? 0), ZERO);
    const withdrawn = mine.filter((f) => f.kind === "itfa").reduce((a, f) => a.plus(f.amount ?? 0), ZERO);
    members.push({
      memberId: p.memberId, name: p.fullName, status: statuses.get(p.memberId) ?? "", openingUnits: s(o?.units ?? ZERO), closingUnits: s(p.units),
      openingValue: s(o?.displayValue ?? ZERO), closingValue: s(p.displayValue),
      share: close.unitsOutstanding.isZero() ? "0" : s(p.units.dividedBy(close.unitsOutstanding)), contributed: s(contributed), withdrawn: s(withdrawn),
    });
  }

  const assets: ReportData["assets"] = close.lines.filter((l) => l.kind === "varlik").map((l) => ({
    code: l.code, name: l.name, assetType: l.assetType, quantity: s(l.quantity), price: s(l.price!), value: s(l.value!),
    share: close.totalAssets.isZero() ? "0" : s(l.value!.dividedBy(close.totalAssets)),
  }));

  const investments = await many<{ name: string; type: string; model: string; status: string; bookValue: string; poolLiability: string }>(
    db,
    `select i.name, i.investment_type as type, i.model, i.status,
            trim_scale(coalesce((select sum(l.tl_amount) from journal_lines l join journal_entries e on e.id = l.entry_id where l.account_id = i.ledger_account_id and e.value_date <= $1), 0))::text as "bookValue",
            trim_scale(coalesce((select -sum(l.tl_amount) from journal_lines l join journal_entries e on e.id = l.entry_id where l.account_id = i.pool_account_id and e.value_date <= $1), 0))::text as "poolLiability"
       from investments i where i.created_at < ($1::date + 1)::timestamp at time zone 'Europe/Istanbul' and i.status not in ('reddedildi', 'sonucsuz')
      order by i.created_at`,
    [to],
  );

  const bank = await bankRows(db, to);
  const official = await snapshotAtOrBefore(db, to);
  return {
    schema: 1,
    from,
    to,
    generatedAt: now().toISOString(),
    opening: summary(open),
    closing: summary(close),
    official: official ? { date: official.nav_date, nav: official.nav, units: official.units_outstanding, unitPrice: p18(price(official)) } : null,
    performance: await fundPerformance(db, to, from),
    bridge: {
      openingNav: s(open.nav), contributions: s(contributions), redemptions: s(redemptions), otherEquity: s(otherEquity), income: s(income), expense: s(expense),
      valuation: s(valuation), closingNav: s(close.nav), balanced: bridgeSum.eq(close.nav),
    },
    pnl,
    valuationChanges,
    flows,
    members,
    assets,
    investments,
    bank,
    checks: await reconciliationChecks(db, to),
  };
}

async function bankRows(db: Db, date: string): Promise<ReportData["bank"]> {
  const accounts = await many<{ id: string; name: string; ledger_id: string }>(
    db,
    `select c.id, c.name, la.id as ledger_id from custody_accounts c join ledger_accounts la on la.custody_account_id = c.id and la.physical_gold_type_id is null
      where c.asset_type = 'TRY' order by c.name, c.id`,
  );
  const out: ReportData["bank"] = [];
  for (const a of accounts) {
    const b = await maybeOne<{ d: string; balance: string }>(
      db,
      `select d, balance::text from (
         select l.booking_date as d, l.balance, s.uploaded_at, l.line_no from statement_lines l join bank_statements s on s.id = l.statement_id
          where l.custody_account_id = $1 and l.booking_date <= $2 and l.balance is not null
         union all
         select s.period_end, s.closing_balance, s.uploaded_at, 2147483647 from bank_statements s
          where s.custody_account_id = $1 and s.period_end <= $2 and s.closing_balance is not null
       ) x order by d desc, uploaded_at desc, line_no desc limit 1`,
      [a.id, date],
    );
    const ledgerAt = async (d: string) => new D((await maybeOne<{ q: string }>(
      db,
      "select coalesce(sum(l.quantity), 0)::text as q from journal_lines l join journal_entries e on e.id = l.entry_id where l.account_id = $1 and e.value_date <= $2",
      [a.ledger_id, d],
    ))!.q);
    const end = await ledgerAt(date);
    if (!b) {
      out.push({ account: a.name, statementDate: null, bankBalance: null, ledgerAtStatement: null, difference: null, ledgerAtEnd: s(end) });
      continue;
    }
    const atStatement = await ledgerAt(b.d);
    out.push({ account: a.name, statementDate: b.d, bankBalance: b.balance, ledgerAtStatement: s(atStatement), difference: s(atStatement.minus(new D(b.balance))), ledgerAtEnd: s(end) });
  }
  return out;
}

/**
 * Saklanan raporun rakamlarının, defterden yeniden üretilen raporla aynı olup olmadığını denetlemek için parmak izi.
 * Yalnızca finansal rakamlar karşılaştırılır (üretim zamanı, denetim sonuçları ve güncel durum adları hariç).
 */
export function reportFingerprint(d: ReportData): string {
  return canonicalJson({
    from: d.from, to: d.to, opening: d.opening, closing: d.closing, official: d.official, bridge: d.bridge, pnl: d.pnl,
    valuationChanges: d.valuationChanges, flows: d.flows, members: d.members.map(({ status: _s, ...m }) => m), assets: d.assets,
    investments: d.investments.map(({ status: _s, ...i }) => i), bank: d.bank,
  });
}

/** Anahtarları sıralı JSON (veritabanındaki jsonb anahtar sırasını değiştirdiği için özet bu biçimden alınır). */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}
