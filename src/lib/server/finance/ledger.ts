import { maybeOne, one, type Db } from "../db";
import { KafError } from "../errors";
import { D, ZERO, toDb, type Dec } from "./money";
import { todayIstanbul } from "./dates";

/**
 * Bütün finansal yazma işlemleri (defter kaydı, birim ihracı, NAV dondurma, fiyat onayı) bu kilitle
 * sıraya girer. Bu ölçekte bekleme önemsizdir; karşılığında yarış durumu kaynaklı tutarsızlık olmaz.
 */
export async function lockFinance(db: Db): Promise<void> {
  await db.query("select pg_advisory_xact_lock(7270100)");
}

export type EntryKind =
  | "katki" | "itfa" | "odeme" | "alim" | "satim" | "gider" | "gelir" | "tanimsiz_giris" | "sayim_farki" | "tanimsiz_kapama" | "ters_kayit"
  | "duzeltme" | "yatirim" | "ek_katki" | "yatirim_satis";

/**
 * Kesinleşmiş NAV tarihine geriye dönük yazılabilen kayıt türleri:
 * - katki ve itfa: o günün resmi NAV'ı ile birim ihracı/itfası; NAV kaydı bu işlemleri zaten hariç tutar.
 * - odeme, tanimsiz_giris, tanimsiz_kapama ve ek_katki: NAV'ı değiştirmez (varlık ve yükümlülük aynı tutarda değişir).
 * NAV'ı değiştiren diğer kayıtlar (alım-satım, gider, gelir, sayım farkı) kesinleşmiş güne yazılamaz;
 * bunlar Aşama 4'teki tarihsel düzeltme sürecinden geçer (kullanıcı kararı, 2026-12-01).
 */
export const BACKDATABLE_KINDS: ReadonlySet<EntryKind> = new Set(["katki", "itfa", "odeme", "tanimsiz_giris", "tanimsiz_kapama", "ek_katki"]);

export interface LineInput {
  accountId: string;
  /** Borç pozitif, alacak negatif; hesabın kendi biriminde. */
  quantity: Dec;
  /** TL karşılığı; aynı işaret. */
  tl: Dec;
  price?: Dec | null;
}

export async function lastFrozenNavDate(db: Db): Promise<string | null> {
  const r = await maybeOne<{ d: string | null }>(db, "select max(nav_date) as d from nav_snapshots");
  return r?.d ?? null;
}

/**
 * Çift taraflı defter kaydı. TL toplamı sıfır olmalıdır (veritabanı da işlem sonunda denetler).
 * Katkı dışındaki kayıtlar, kesinleşmiş son NAV tarihinden önceye veya o güne yazılamaz: aksi hâlde
 * dondurulmuş NAV ile defter arasında açıklanamayan fark oluşur. Böyle bir düzeltme tarihsel
 * düzeltme sürecine (Aşama 4) aittir.
 */
export async function postEntry(
  db: Db,
  e: {
    valueDate: string;
    kind: EntryKind;
    description: string;
    sourceType: string;
    sourceId: string;
    createdBy: string;
    lines: LineInput[];
  },
): Promise<{ id: string; entryNo: string }> {
  if (e.lines.length < 2) throw new Error("Defter kaydı en az iki satır içermeli");
  const sum = e.lines.reduce((a, l) => a.plus(l.tl), ZERO);
  if (!sum.isZero()) throw new Error(`Defter kaydı dengede değil: ${sum.toFixed()}`);
  if (e.valueDate > todayIstanbul()) throw new KafError("tarih", "İleri tarihli kayıt yapılamaz.");
  if (!BACKDATABLE_KINDS.has(e.kind)) {
    const last = await lastFrozenNavDate(db);
    if (last && e.valueDate <= last) {
      throw new KafError(
        "nav_kesin",
        `${last} tarihine kadar NAV kesinleşti. Bu tarihe veya öncesine yeni işlem yazılamaz; işlem tarihini sonrası olarak girin.`,
      );
    }
  }
  await requireOpenPeriod(db, e.valueDate);
  const entry = await one<{ id: string; entry_no: string }>(
    db,
    `insert into journal_entries (value_date, kind, description, source_type, source_id, period_month, created_by)
     values ($1, $2, $3, $4, $5, date_trunc('month', $1::date)::date, $6) returning id, entry_no`,
    [e.valueDate, e.kind, e.description, e.sourceType, e.sourceId, e.createdBy],
  );
  let n = 0;
  for (const l of e.lines) {
    n += 1;
    await db.query(
      "insert into journal_lines (entry_id, line_no, account_id, quantity, tl_amount, price) values ($1, $2, $3, $4, $5, $6)",
      [entry.id, n, l.accountId, toDb(l.quantity), toDb(l.tl), l.price ? toDb(l.price) : null],
    );
  }
  return { id: entry.id, entryNo: entry.entry_no };
}

const PERIOD_STATUS_TEXT: Record<string, string> = { kapanista: "kapanışta (aylık rapor üye onayında)", kapali: "kapandı" };

/**
 * Kapanıştaki veya kapalı aya kayıt yazılamaz (veritabanı da reddeder). Kullanıcıya anlaşılır mesaj vermek için önceden denetlenir.
 * Kapalı aya ait bir düzeltme tarihsel düzeltme süreciyle, onay gününe yazılır.
 */
export async function requireOpenPeriod(db: Db, date: string): Promise<void> {
  const p = await maybeOne<{ status: string }>(db, "select status from periods where month = date_trunc('month', $1::date)::date", [date]);
  if (p && p.status !== "acik") {
    throw new KafError(
      "donem_kapali",
      `${date.slice(0, 7)} dönemi ${PERIOD_STATUS_TEXT[p.status] ?? p.status}; bu tarihe kayıt yazılamaz. Kapanışta olan ay için rapor geri çekilmeli; kapanmış aya ait düzeltme tarihsel düzeltme süreciyle yapılır.`,
    );
  }
}

export type SystemAccountCode =
  | "2001" | "2101" | "3001" | "4001" | "4002" | "4003" | "5001" | "5101" | "5102" | "5103" | "5104" | "5105" | "5106" | "5107" | "5199" | "5901";

export async function systemAccountId(db: Db, code: SystemAccountCode): Promise<string> {
  return (await one<{ id: string }>(db, "select id from ledger_accounts where code = $1", [code])).id;
}

/** Saklama hesabının defter hesabı. Fiziki altın hesabında tür verilmelidir; o türün hesabı yoksa açılır. */
export async function ledgerAccountOfCustody(db: Db, custodyAccountId: string, physicalTypeId?: string | null): Promise<{ id: string; asset_type: string }> {
  if (physicalTypeId) {
    const r = await one<{ id: string }>(db, "select kaf_physical_ledger_account($1, $2) as id", [custodyAccountId, physicalTypeId]);
    return { id: r.id, asset_type: "XAU_FIZIKI" };
  }
  return one(db, "select id, asset_type from ledger_accounts where custody_account_id = $1 and physical_gold_type_id is null", [custodyAccountId]);
}

/** Hesabın kendi birimindeki bakiyesi (borç pozitif). upTo verilirse o tarih dahil. */
export async function accountQuantity(db: Db, ledgerAccountId: string, upTo?: string): Promise<Dec> {
  const r = await one<{ q: string }>(
    db,
    `select coalesce(sum(l.quantity), 0)::text as q from journal_lines l join journal_entries e on e.id = l.entry_id
      where l.account_id = $1 and ($2::date is null or e.value_date <= $2)`,
    [ledgerAccountId, upTo ?? null],
  );
  return new D(r.q);
}

/**
 * Verilen tarihten (dahil) bugüne kadar hesabın görülen en düşük gün sonu bakiyesi. Geçmiş tarihli
 * bir çıkışın, sonraki günlerden herhangi birinde hesabı eksiye düşürüp düşürmeyeceğini denetler.
 */
export async function accountMinBalanceFrom(db: Db, ledgerAccountId: string, from: string): Promise<Dec> {
  const r = await one<{ m: string }>(
    db,
    `with daily as (
       select e.value_date as d, sum(l.quantity) as q from journal_lines l join journal_entries e on e.id = l.entry_id
        where l.account_id = $1 group by e.value_date
     ), running as (
       select d, sum(q) over (order by d) as bal from daily
     )
     select least(
       coalesce((select bal from running where d <= $2 order by d desc limit 1), 0),
       coalesce((select min(bal) from running where d > $2), 'Infinity'::numeric)
     )::text as m`,
    [ledgerAccountId, from],
  );
  return new D(r.m);
}
