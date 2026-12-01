import { maybeOne, many, one, type Db } from "../db";
import { KafError } from "../errors";
import { dayHasEnded } from "./dates";
import { lockFinance, requireOpenPeriod } from "./ledger";
import { D, ZERO, largestRemainder, toDb, type Dec } from "./money";
import { pricingDayFor, valuationPriceFor } from "./prices";
import { physicalCountCheck, physicalUnitPrice } from "./physical";
import { bankReconciliationCheck, reviewQueueCheck } from "./statements";
import { memberValue, unitPrice } from "./units";

export interface ValuationLine {
  ledgerAccountId: string;
  code: string;
  name: string;
  kind: "varlik" | "yukumluluk";
  assetType: string;
  quantity: Dec;
  priceId: string | null;
  price: Dec | null;
  value: Dec | null;
}

export interface Valuation {
  date: string;
  lines: ValuationLine[];
  missingPrices: string[];
  totalAssets: Dec;
  totalLiabilities: Dec;
  nav: Dec;
  unitsOutstanding: Dec;
}

/**
 * Bir günün değerlemesi. mode = "once": o günün katkıları, itfaları ve birimli düzeltmeleri hariç, birim
 * alım-satımında kullanılan resmi NAV. mode = "sonra": günün bütün hareketleri dahil (gösterim için).
 * Birim sayısı da aynı kurala göre sayılır; böylece para ve birim her zaman birlikte hareket eder.
 */
export async function valuate(db: Db, date: string, mode: "once" | "sonra"): Promise<Valuation> {
  const qty = await many<{ id: string; code: string; name: string; kind: "varlik" | "yukumluluk"; asset_type: string; physical_gold_type_id: string | null; q: string }>(
    db,
    `select a.id, a.code, a.name, a.kind, a.asset_type, a.physical_gold_type_id, coalesce(sum(l.quantity), 0)::text as q
       from ledger_accounts a
       left join journal_lines l on l.account_id = a.id
       left join journal_entries e on e.id = l.entry_id
      where a.kind in ('varlik', 'yukumluluk')
        and (e.id is null or (e.value_date <= $1 and ($2 = 'sonra' or not (e.value_date = $1 and (e.kind in ('katki', 'itfa')
             -- Birim hareketi içeren düzeltme, katkı/itfa gibi o günün resmi NAV'ından sonra sayılır (para ve birim birlikte).
             or (e.kind = 'duzeltme' and exists (select 1 from unit_transactions t where t.journal_entry_id = e.id)))))))
      group by a.id, a.code, a.name, a.kind, a.asset_type, a.physical_gold_type_id
      order by a.code`,
    [date, mode],
  );
  const lines: ValuationLine[] = [];
  const missing: string[] = [];
  let assets = ZERO;
  let liabilities = ZERO;
  for (const r of qty) {
    const quantity = new D(r.q);
    if (quantity.isZero()) continue;
    let p: { priceId: string; value: Dec } | null;
    if (r.physical_gold_type_id) {
      const pp = await physicalUnitPrice(db, r.physical_gold_type_id, date);
      if ("missing" in pp) {
        if (!missing.includes(pp.missing)) missing.push(pp.missing);
        p = null;
      } else p = { priceId: pp.hasPriceId, value: pp.value };
    } else p = await valuationPriceFor(db, r.asset_type, date);
    if (!p) {
      if (!r.physical_gold_type_id && !missing.includes(r.asset_type)) missing.push(r.asset_type);
      lines.push({ ledgerAccountId: r.id, code: r.code, name: r.name, kind: r.kind, assetType: r.asset_type, quantity, priceId: null, price: null, value: null });
      continue;
    }
    // Saklanan hassasiyet (18 ondalık) ile birebir aynı olsun diye değer burada yuvarlanır; toplamlar bu değerlerden alınır.
    const value = quantity.times(p.value).toDecimalPlaces(18, D.ROUND_HALF_EVEN);
    if (r.kind === "varlik") assets = assets.plus(value);
    else liabilities = liabilities.minus(value); // yükümlülük bakiyesi alacak (negatif) tutulur
    lines.push({ ledgerAccountId: r.id, code: r.code, name: r.name, kind: r.kind, assetType: r.asset_type, quantity, priceId: p.priceId || null, price: p.value, value });
  }
  const u = await one<{ u: string }>(
    db,
    `select coalesce(sum(units_delta), 0)::text as u from unit_transactions
      where effective_date < $1 or ($2 = 'sonra' and effective_date = $1)`,
    [date, mode],
  );
  return { date, lines, missingPrices: missing, totalAssets: assets, totalLiabilities: liabilities, nav: assets.minus(liabilities), unitsOutstanding: new D(u.u) };
}

export interface MemberPosition {
  memberId: string;
  fullName: string;
  units: Dec;
  value: Dec;
  displayValue: Dec;
}

/** Üye birimleri ve değerleri; gösterim değerleri "en büyük kalan" ile kuruşu kuruşuna NAV'a eşit. */
export async function memberPositions(db: Db, v: Valuation, mode: "once" | "sonra"): Promise<MemberPosition[]> {
  const rows = await many<{ member_id: string; full_name: string; units: string }>(
    db,
    `select m.id as member_id, u.full_name, coalesce(sum(t.units_delta) filter (where t.effective_date < $1 or ($2 = 'sonra' and t.effective_date = $1)), 0)::text as units
       from members m join users u on u.id = m.user_id left join unit_transactions t on t.member_id = m.id
      group by m.id, u.full_name order by u.full_name, m.id`,
    [v.date, mode],
  );
  const exact = rows.map((r) => memberValue(v.nav, v.unitsOutstanding, new D(r.units)));
  const display = v.unitsOutstanding.isZero() ? exact.map(() => ZERO) : largestRemainder(exact);
  return rows.map((r, i) => ({ memberId: r.member_id, fullName: r.full_name, units: new D(r.units), value: exact[i]!, displayValue: display[i]! }));
}

export interface ReconciliationCheck {
  code: string;
  label: string;
  /** kaldi: NAV kesinleşmez. uyari: NAV kesinleşir ama uyarı kaydedilir (aylık kapanış bunları reddeder, Aşama 5). */
  status: "gecti" | "kaldi" | "uyari" | "henuz_yok";
  detail?: string;
}

async function reconciliation(db: Db, v: Valuation): Promise<ReconciliationCheck[]> {
  const unbalanced = await one<{ n: number }>(
    db,
    "select count(*)::int as n from (select entry_id from journal_lines group by entry_id having sum(tl_amount) <> 0) x",
  );
  const positions = await memberPositions(db, v, "once");
  const unitSum = positions.reduce((a, p) => a.plus(p.units), ZERO);
  const valueSum = positions.reduce((a, p) => a.plus(p.value), ZERO);
  const displaySum = positions.reduce((a, p) => a.plus(p.displayValue), ZERO);
  const navRounded = v.unitsOutstanding.isZero() ? ZERO : v.nav.toDecimalPlaces(2, D.ROUND_HALF_EVEN);
  return [
    { code: "defter_dengesi", label: "Defterdeki her kayıt dengede (borç = alacak)", status: unbalanced.n === 0 ? "gecti" : "kaldi", detail: unbalanced.n ? `${unbalanced.n} dengesiz kayıt` : undefined },
    { code: "birim_toplami", label: "Üye birimlerinin toplamı = dolaşımdaki birim", status: unitSum.eq(v.unitsOutstanding) ? "gecti" : "kaldi", detail: `${unitSum.toFixed()} / ${v.unitsOutstanding.toFixed()}` },
    {
      code: "deger_toplami",
      label: "Üye değerlerinin toplamı = NAV (kuruş düzeyinde)",
      status: v.unitsOutstanding.isZero() || (valueSum.minus(v.nav).abs().lt("1e-20") && displaySum.eq(navRounded)) ? "gecti" : "kaldi",
    },
    { code: "fiyatlar", label: "Değerlemede eksik veya eski fiyat yok", status: v.missingPrices.length === 0 ? "gecti" : "kaldi", detail: v.missingPrices.join(", ") || undefined },
    { code: "banka_mutabakati", label: "Banka bakiyeleri son ekstreyle aynı", ...(await warnCheck(bankReconciliationCheck(db, v.date))) },
    { code: "fiziki_sayim", label: "Fiziki altın son 35 günde çift kişiyle sayıldı", ...(await warnCheck(physicalCountCheck(db, v.date))) },
    { code: "inceleme_kuyrugu", label: "Eşleşmemiş veya incelenmemiş banka hareketi yok", ...(await warnCheck(reviewQueueCheck(db, v.date))) },
  ];
}

/**
 * Bir günün mutabakat denetimleri (resmi NAV kuralıyla, o günün katkı/itfaları hariç). Aylık kapanışta "uyarı" da
 * kapanışı engeller; yalnızca bütün denetimler "geçti" ise dönem kapanır.
 */
export async function reconciliationChecks(db: Db, date: string): Promise<ReconciliationCheck[]> {
  return reconciliation(db, await valuate(db, date, "once"));
}

async function warnCheck(p: Promise<{ ok: boolean; detail?: string }>): Promise<Pick<ReconciliationCheck, "status" | "detail">> {
  const r = await p;
  return r.ok ? { status: "gecti", detail: r.detail } : { status: "uyari", detail: r.detail };
}

export interface NavSnapshot {
  id: string;
  nav_date: string;
  nav: string;
  units_outstanding: string;
  unit_price: string;
  total_assets: string;
  total_liabilities: string;
  computed_at: Date;
  checks: ReconciliationCheck[];
}

export async function getSnapshot(db: Db, date: string): Promise<NavSnapshot | null> {
  return maybeOne<NavSnapshot>(
    db,
    `select id, nav_date, nav::text, units_outstanding::text, unit_price::text, total_assets::text, total_liabilities::text, computed_at, checks
       from nav_snapshots where nav_date = $1`,
    [date],
  );
}

/**
 * Bir günün resmi NAV'ını hesaplar ve dondurur (zaten varsa onu döndürür). Gün bitmeden, fiyat
 * eksikken, o güne ait onay bekleyen alım-satım veya fiyat varken ya da mutabakat bozukken dondurmaz.
 * Çağıran işlem lockFinance almış olmalıdır.
 */
export async function freezeNav(db: Db, date: string, userId: string): Promise<NavSnapshot> {
  await lockFinance(db);
  const existing = await getSnapshot(db, date);
  if (existing) return existing;
  await requireOpenPeriod(db, date);
  if (!dayHasEnded(date)) throw new KafError("gun_bitmedi", `${date} günü henüz bitmedi; resmi NAV gün sonu fiyatlarıyla, gün bittikten sonra hesaplanır.`);
  const pendingTrades = await one<{ n: number }>(db, "select count(*)::int as n from trades where status = 'onay_bekliyor' and value_date <= $1", [date]);
  if (pendingTrades.n > 0) throw new KafError("bekleyen_islem", `${date} veya öncesine ait onay bekleyen ${pendingTrades.n} alım-satım var. NAV'dan önce onaylanmalı veya reddedilmeli.`);
  const pendingInv = await one<{ n: number }>(
    db,
    `select ((select count(*) from investment_purchases where status = 'onay_bekliyor' and value_date <= $1)
           + (select count(*) from investment_valuations where status = 'onay_bekliyor' and valuation_date <= $1)
           + (select count(*) from investment_disposals where status = 'onay_bekliyor' and sale_date <= $1))::int as n`,
    [date],
  );
  if (pendingInv.n > 0) throw new KafError("bekleyen_islem", `${date} veya öncesine ait onay bekleyen ${pendingInv.n} yatırım işlemi (alım, değer tespiti, satış) var. NAV'dan önce sonuçlanmalı.`);
  const pricingDay = await pricingDayFor(db, date);
  const pendingPrices = await one<{ n: number }>(db, "select count(*)::int as n from prices where status = 'onay_bekliyor' and price_date = $1", [pricingDay]);
  if (pendingPrices.n > 0) throw new KafError("bekleyen_fiyat", `${pricingDay} tarihli onay bekleyen fiyat var. NAV'dan önce onaylanmalı veya reddedilmeli.`);

  const v = await valuate(db, date, "once");
  if (v.missingPrices.length) {
    throw new KafError("fiyat_eksik", `${date} için değerleme fiyatı yok: ${v.missingPrices.join(", ")}. Tahmin yapılmaz; kaynak ve belgeyle fiyat girilip onaylanmalı (fiyat günü: ${pricingDay}).`);
  }
  if (v.unitsOutstanding.isZero() && !v.nav.isZero()) throw new KafError("nav_tutarsiz", "Dolaşımda birim yokken fonda net varlık var; birim fiyatı belirlenemez.");
  if (!v.unitsOutstanding.isZero() && v.nav.lte(0)) throw new KafError("nav_negatif", "Net varlık değeri sıfır veya negatif.");
  const checks = await reconciliation(db, v);
  const failed = checks.filter((c) => c.status === "kaldi");
  if (failed.length) throw new KafError("mutabakat", `Mutabakat başarısız: ${failed.map((c) => c.label).join("; ")}. NAV dondurulmadı.`);
  const lastEntry = await one<{ n: string }>(db, "select coalesce(max(entry_no), 0)::text as n from journal_entries");
  const s = await one<{ id: string }>(
    db,
    `insert into nav_snapshots (nav_date, computed_by, total_assets, total_liabilities, nav, units_outstanding, unit_price, last_entry_no, checks)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
    [date, userId, toDb(v.totalAssets), toDb(v.totalLiabilities), toDb(v.nav), toDb(v.unitsOutstanding),
      toDb(unitPrice(v.nav, v.unitsOutstanding)), lastEntry.n, JSON.stringify(checks)],
  );
  for (const l of v.lines) {
    await db.query(
      "insert into nav_snapshot_lines (snapshot_id, ledger_account_id, quantity, price_id, price, value) values ($1, $2, $3, $4, $5, $6)",
      [s.id, l.ledgerAccountId, toDb(l.quantity), l.priceId, toDb(l.price!), toDb(l.value!)],
    );
  }
  return (await getSnapshot(db, date))!;
}

export async function snapshotLines(db: Db, snapshotId: string) {
  return many<{ code: string; name: string; asset_type: string; quantity: string; price: string; value: string }>(
    db,
    `select a.code, a.name, a.asset_type, l.quantity::text, l.price::text, l.value::text
       from nav_snapshot_lines l join ledger_accounts a on a.id = l.ledger_account_id where l.snapshot_id = $1 order by a.code`,
    [snapshotId],
  );
}
