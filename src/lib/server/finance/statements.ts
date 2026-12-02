import { createHash } from "node:crypto";
import { z } from "zod";
import { audit } from "../audit";
import { requireStepUp } from "../auth/session";
import { hasCapability, requireActiveMember, requireCapability } from "../authz/roles";
import { now } from "../clock";
import { many, maybeOne, one, withDb, withTx, type Db } from "../db";
import { KafError, YetkiHatasi } from "../errors";
import type { Actor } from "../actor";
import { addDays, todayIstanbul } from "./dates";
import { notifyHolders } from "./deposits";
import { sniffStatementMime, storeFile } from "./files";
import { accountQuantity, ledgerAccountOfCustody, lockFinance, postEntry, systemAccountId } from "./ledger";
import { D, formatTl, parseAmount, toDb, type Dec } from "./money";
import { parseStatement, type ParsedLine } from "./statement-parse";

/**
 * Banka ekstresi içe aktarma ve eşleştirme.
 *
 * Kurallar (KAF Kuralları v1):
 * - Gelen para, kayıtlı bir işlemle eşleşmezse "Tanımlanmamış gelen para" (2001) hesabına yazılır:
 *   banka bakiyesi defterde hemen doğru görünür, NAV değişmez (varlık ve yükümlülük aynı tutarda artar).
 *   Satır inceleme kuyruğuna düşer; bir katkı veya gelirle eşleşince o kayıt 2001'i kapatır.
 * - Giden para, onaylanmış bir ödeme, gider veya alımla eşleşmezse inceleme kuyruğuna düşer.
 * - Aday birden fazlaysa otomatik eşleştirme yapılmaz; karar inceleme yetkilisinindir.
 * - Aynı dosya iki kez, aynı hareket (çakışan dönemli ekstrelerde) iki kez işlenmez.
 */

/** Eşleşmede valör tarihi için tolerans (gün). */
export const MATCH_DAYS = 3;

export type MatchTarget = (typeof MATCH_TARGETS)[number];
const MATCH_TARGETS = ["deposit_notice", "payout", "expense", "income", "trade", "investment_contribution", "investment_refund", "investment_purchase", "investment_disposal"] as const;

const REF_RE = /KAF[\s-]?([2-9A-HJKMNP-Z]{4})[\s-]?([2-9A-HJKMNP-Z]{4})/i;

function referenceIn(description: string): string | null {
  const m = description.toUpperCase().match(REF_RE);
  return m ? `KAF-${m[1]}-${m[2]}` : null;
}

function lineHash(l: ParsedLine, occurrence: number): Buffer {
  const desc = l.description.toLocaleUpperCase("tr-TR").replace(/\s+/g, " ").trim();
  return createHash("sha256").update(`${l.bookingDate}|${l.valueDate}|${l.amount.toFixed(2)}|${desc}|${occurrence}`).digest();
}

interface LineRow {
  id: string;
  custody_account_id: string;
  value_date: string;
  amount: string;
  description: string;
}

interface Candidate { type: MatchTarget; id: string; label: string }

/** Satırla eşleşebilecek, henüz hiçbir satıra bağlanmamış ve deftere yazılmış kayıtlar. */
async function candidatesFor(db: Db, l: LineRow): Promise<Candidate[]> {
  const amount = new D(l.amount);
  const from = addDays(l.value_date, -MATCH_DAYS);
  const to = addDays(l.value_date, MATCH_DAYS);
  const free = (type: MatchTarget, col: string) => `not exists (select 1 from statement_matches sm where sm.target_type = '${type}' and sm.target_id = ${col})`;
  if (amount.gt(0)) {
    const deposits = await many<{ id: string; reference_code: string }>(
      db,
      `select d.id, d.reference_code from deposit_notices d join deposit_confirmations c on c.deposit_notice_id = d.id and c.decision = 'onay'
        where d.custody_account_id = $1 and d.status in ('onaylandi', 'birime_donustu') and c.actual_amount = $2
          and c.value_date between $3 and $4 and c.statement_line_id is null and ${free("deposit_notice", "d.id")}`,
      [l.custody_account_id, toDb(amount), from, to],
    );
    const sells = await many<{ id: string }>(
      db,
      `select t.id from trades t where t.side = 'satim' and t.status = 'uygulandi' and t.cash_custody_account_id = $1
          and t.gross_amount - t.fee_amount = $2 and t.value_date between $3 and $4 and ${free("trade", "t.id")}`,
      [l.custody_account_id, toDb(amount), from, to],
    );
    const incomes = await many<{ id: string }>(
      db,
      `select i.id from incomes i where i.status = 'uygulandi' and i.cash_custody_account_id = $1 and i.amount = $2
          and i.income_date between $3 and $4 and i.statement_line_id is null and ${free("income", "i.id")}`,
      [l.custody_account_id, toDb(amount), from, to],
    );
    return [
      ...deposits.map((r) => ({ type: "deposit_notice" as const, id: r.id, label: `Katkı ${r.reference_code}` })),
      ...sells.map((r) => ({ type: "trade" as const, id: r.id, label: "Satış" })),
      ...incomes.map((r) => ({ type: "income" as const, id: r.id, label: "Gelir" })),
    ];
  }
  const out = amount.negated();
  const payouts = await many<{ id: string }>(
    db,
    `select p.id from payouts p where p.status = 'uygulandi' and p.cash_custody_account_id = $1 and p.amount = $2
        and p.value_date between $3 and $4 and ${free("payout", "p.id")}`,
    [l.custody_account_id, toDb(out), from, to],
  );
  const expenses = await many<{ id: string }>(
    db,
    `select e.id from expenses e where e.status = 'uygulandi' and e.cash_custody_account_id = $1 and e.amount = $2
        and e.expense_date between $3 and $4 and ${free("expense", "e.id")}`,
    [l.custody_account_id, toDb(out), from, to],
  );
  const buys = await many<{ id: string }>(
    db,
    `select t.id from trades t where t.side = 'alim' and t.status = 'uygulandi' and t.cash_custody_account_id = $1
        and t.gross_amount + t.fee_amount = $2 and t.value_date between $3 and $4 and ${free("trade", "t.id")}`,
    [l.custody_account_id, toDb(out), from, to],
  );
  return [
    ...payouts.map((r) => ({ type: "payout" as const, id: r.id, label: "Üyeye ödeme" })),
    ...expenses.map((r) => ({ type: "expense" as const, id: r.id, label: "Gider" })),
    ...buys.map((r) => ({ type: "trade" as const, id: r.id, label: "Alım" })),
  ];
}

async function openReview(db: Db, lineId: string, reason: "eslesmedi" | "mukerrer" | "tanimsiz_giris" | "tutar_farkli", detail: string) {
  await db.query(
    "insert into review_items (statement_line_id, reason, detail, created_at) values ($1, $2, $3, $4) on conflict do nothing",
    [lineId, reason, detail.slice(0, 1000), now()],
  );
}

async function resolveOpenReview(db: Db, lineId: string, userId: string, resolution: string) {
  await db.query(
    "update review_items set resolved_at = $2, resolved_by = $3, resolution = $4 where statement_line_id = $1 and resolved_at is null",
    [lineId, now(), userId, resolution],
  );
}

/** Eşleşmeyen gelen parayı defterde 2001'e yazar ve satırı tanımsız olarak işaretler. */
async function postTanimsiz(db: Db, l: LineRow, userId: string): Promise<void> {
  // Kapanıştaki veya kapalı aya kayıt yazılamaz: satır yalnızca incelemeye düşer (tarihsel düzeltme veya rapor geri çekme gerekir).
  const period = await maybeOne<{ status: string }>(db, "select status from periods where month = date_trunc('month', $1::date)::date", [l.value_date]);
  if (period && period.status !== "acik") {
    await openReview(db, l.id, "eslesmedi", `Satırın tarihi ${period.status === "kapali" ? "kapanmış" : "kapanıştaki"} bir aya düşüyor; deftere yazılmadı. Tarihsel düzeltme süreciyle (veya rapor geri çekilerek) işlenmeli.`);
    return;
  }
  const amount = new D(l.amount);
  const cash = await ledgerAccountOfCustody(db, l.custody_account_id);
  const entry = await postEntry(db, {
    valueDate: l.value_date, kind: "tanimsiz_giris", description: `Tanımlanmamış gelen para: ${l.description}`.slice(0, 500),
    sourceType: "statement_line", sourceId: l.id, createdBy: userId,
    lines: [
      { accountId: cash.id, quantity: amount, tl: amount },
      { accountId: await systemAccountId(db, "2001"), quantity: amount.negated(), tl: amount.negated() },
    ],
  });
  await db.query(
    "insert into statement_matches (statement_line_id, target_type, target_id, automatic, matched_at, journal_entry_id) values ($1, 'tanimsiz', null, true, $2, $3)",
    [l.id, now(), entry.id],
  );
}

type AutoOutcome = "eslesti" | "tanimsiz" | "inceleme";

/** Bir satırı otomatik eşleştirmeyi dener. Yalnızca gerçek eşleşmesi olmayan satırlar için çağrılır. */
async function autoMatchLine(db: Db, l: LineRow, userId: string, hasTanimsiz: boolean): Promise<AutoOutcome> {
  const amount = new D(l.amount);
  if (amount.gt(0)) {
    const ref = referenceIn(l.description);
    if (ref) {
      const n = await maybeOne<{ id: string; status: string; custody_account_id: string; actual_amount: string | null; statement_line_id: string | null }>(
        db,
        `select d.id, d.status, d.custody_account_id, c.actual_amount::text, c.statement_line_id from deposit_notices d
           left join deposit_confirmations c on c.deposit_notice_id = d.id and c.decision = 'onay' where d.reference_code = $1`,
        [ref],
      );
      const taken = n ? await maybeOne(db, "select 1 from statement_matches where target_type = 'deposit_notice' and target_id = $1", [n.id]) : null;
      if (n && !taken && n.custody_account_id === l.custody_account_id && (n.status === "onaylandi" || n.status === "birime_donustu")) {
        if (new D(n.actual_amount!).eq(amount)) {
          await linkStatementLine(db, l.id, "deposit_notice", n.id, userId, `Referans ${ref} ile otomatik eşleşti`, { automatic: true });
          return "eslesti";
        }
        if (!hasTanimsiz) await postTanimsiz(db, l, userId);
        await openReview(db, l.id, "tutar_farkli", `${ref} referanslı katkı ${formatTl(n.actual_amount!)} TL olarak onaylanmış; ekstrede ${formatTl(amount)} TL.`);
        return "tanimsiz";
      }
      if (n && !taken && n.custody_account_id === l.custody_account_id && n.status === "bildirildi") {
        if (!hasTanimsiz) await postTanimsiz(db, l, userId);
        await openReview(db, l.id, "tanimsiz_giris", `${ref} referanslı bildirim onay bekliyor; onaylanırken bu satır seçilmeli.`);
        return "tanimsiz";
      }
    }
  }
  const c = await candidatesFor(db, l);
  if (c.length === 1) {
    await linkStatementLine(db, l.id, c[0]!.type, c[0]!.id, userId, `${c[0]!.label} ile otomatik eşleşti`, { automatic: true });
    return "eslesti";
  }
  if (amount.gt(0) && c.length === 0) {
    if (!hasTanimsiz) {
      await postTanimsiz(db, l, userId);
      await openReview(db, l.id, "tanimsiz_giris", "Kayıtlı bir katkı, satış veya gelirle eşleşmedi; 2001 Tanımlanmamış gelen para hesabına yazıldı.");
    }
    return "tanimsiz";
  }
  if (!hasTanimsiz) {
    await openReview(db, l.id, "eslesmedi", c.length > 1 ? `Birden fazla aday kayıt var (${c.map((x) => x.label).join(", ")}); elle seçilmeli.` : "Kayıtlı bir ödeme, gider veya alımla eşleşmedi.");
  }
  return "inceleme";
}

export interface ImportResult {
  statementId: string;
  lines: number;
  duplicates: number;
  matched: number;
  tanimsiz: number;
  review: number;
  skipped: { row: number; reason: string }[];
}

/** Ekstreyi içe aktarır: dosya saklanır, satırlar yazılır, eşleştirme yapılır. Hepsi tek veritabanı işleminde. */
export async function importStatement(
  actor: Actor,
  raw: { custodyAccountId: string; file: { data: Buffer; originalName: string } | null; closingBalance?: string },
): Promise<ImportResult> {
  const custodyAccountId = z.string().uuid("Hesap seçin.").parse(raw.custodyAccountId);
  if (!raw.file) throw new KafError("dosya", "Ekstre dosyası seçin.");
  const file = raw.file;
  const mime = sniffStatementMime(file.data);
  if (!mime) throw new KafError("dosya", "Ekstre CSV veya Excel (.xlsx) olmalı.");
  const parsed = await parseStatement(file.data, mime);
  const today = todayIstanbul();
  const future = parsed.lines.find((l) => l.valueDate > today || l.bookingDate > today);
  if (future) throw new KafError("ekstre", `Satır ${future.row}: tarih gelecekte.`);
  const closingOverride = raw.closingBalance?.trim() ? parseAmount(raw.closingBalance.replace(/^-/, ""), 2, "Kapanış bakiyesi") : null;
  const closingNegative = raw.closingBalance?.trim().startsWith("-") ?? false;
  const sha = createHash("sha256").update(file.data).digest();
  return withTx(async (db) => {
    await requireCapability(db, actor, "ekstre_inceleme");
    await requireStepUp(db, actor);
    await lockFinance(db);
    const acc = await maybeOne<{ asset_type: string; closed_at: Date | null; name: string }>(db, "select asset_type, closed_at, name from custody_accounts where id = $1", [custodyAccountId]);
    if (!acc || acc.asset_type !== "TRY") throw new KafError("hesap", "Ekstre yalnızca TL banka hesabı için yüklenebilir.");
    if (await maybeOne(db, "select 1 from bank_statements where custody_account_id = $1 and file_sha256 = $2", [custodyAccountId, sha])) {
      throw new KafError("mukerrer", "Bu ekstre dosyası bu hesap için zaten yüklenmiş.");
    }
    const fileId = await storeFile(db, actor.userId, { ...file, purpose: "ekstre" });
    const lastWithBalance = [...parsed.lines].reverse().find((l) => l.balance !== null);
    const closing: Dec | null = closingOverride ? (closingNegative ? closingOverride.negated() : closingOverride) : (lastWithBalance && lastWithBalance === parsed.lines[parsed.lines.length - 1] ? lastWithBalance.balance : null);
    const st = await one<{ id: string }>(
      db,
      `insert into bank_statements (custody_account_id, file_id, file_sha256, format, period_start, period_end, closing_balance, line_count, uploaded_by, uploaded_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning id`,
      [custodyAccountId, fileId, sha, mime === "text/csv" ? "csv" : "xlsx", parsed.lines.map((l) => l.bookingDate).sort()[0],
        parsed.lines.map((l) => l.bookingDate).sort().at(-1), closing ? toDb(closing) : null, parsed.lines.length, actor.userId, now()],
    );
    const seen = new Map<string, number>();
    const fresh: LineRow[] = [];
    let duplicates = 0;
    let no = 0;
    for (const l of parsed.lines) {
      no += 1;
      const key = `${l.bookingDate}|${l.valueDate}|${l.amount.toFixed(2)}|${l.description.toLocaleUpperCase("tr-TR").replace(/\s+/g, " ").trim()}`;
      const occ = (seen.get(key) ?? 0) + 1;
      seen.set(key, occ);
      const hash = lineHash(l, occ);
      const orig = await maybeOne<{ id: string }>(db, "select id from statement_lines where custody_account_id = $1 and line_hash = $2 and duplicate_of is null", [custodyAccountId, hash]);
      const r = await one<{ id: string }>(
        db,
        `insert into statement_lines (statement_id, custody_account_id, line_no, booking_date, value_date, amount, description, balance, line_hash, duplicate_of)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning id`,
        [st.id, custodyAccountId, no, l.bookingDate, l.valueDate, toDb(l.amount), l.description, l.balance ? toDb(l.balance) : null, hash, orig?.id ?? null],
      );
      if (orig) duplicates += 1;
      else fresh.push({ id: r.id, custody_account_id: custodyAccountId, value_date: l.valueDate, amount: toDb(l.amount), description: l.description });
    }
    let matched = 0, tanimsiz = 0, review = 0;
    for (const l of fresh) {
      const o = await autoMatchLine(db, l, actor.userId, false);
      if (o === "eslesti") matched += 1;
      else if (o === "tanimsiz") tanimsiz += 1;
      else review += 1;
    }
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: "ekstre_yuklendi", entityType: "bank_statement", entityId: st.id,
      newValue: { account: acc.name, lines: parsed.lines.length, duplicates, matched, tanimsiz, review, file_id: fileId, closing_balance: closing ? toDb(closing) : null },
    });
    if (tanimsiz + review > 0) {
      await notifyHolders(db, "ekstre_inceleme", { kind: "ekstre", title: "İncelenecek banka hareketleri", body: `${acc.name}: ${tanimsiz + review} hareket inceleme bekliyor.` }, actor.userId);
    }
    return { statementId: st.id, lines: parsed.lines.length, duplicates, matched, tanimsiz, review, skipped: parsed.skipped };
  });
}

/**
 * Tanımsız giriş olarak deftere yazılmış ve henüz gerçek bir kayda bağlanmamış gelen para satırı.
 * Katkı veya gelir bu satıra bağlanırsa, kayıt bankaya değil 2001 hesabına yazılır (para zaten defterde).
 */
// Satırlar değiştirilemez olduğundan satır kilidi alınmaz; eşzamanlı bağlamayı lockFinance ve eşleşme tablosunun tekillik kısıtları önler.
export async function tanimsizLineFor(db: Db, lineId: string): Promise<{ id: string; custody_account_id: string; amount: string; value_date: string; description: string }> {
  const l = await maybeOne<{ id: string; custody_account_id: string; amount: string; value_date: string; description: string }>(
    db,
    `select l.id, l.custody_account_id, l.amount::text, l.value_date, l.description from statement_lines l
      where l.id = $1 and l.amount > 0 and l.duplicate_of is null
        and exists (select 1 from statement_matches m where m.statement_line_id = l.id and m.target_type = 'tanimsiz')
        and not exists (select 1 from statement_matches m where m.statement_line_id = l.id and m.target_type <> 'tanimsiz')`,
    [lineId],
  );
  if (!l) throw new KafError("ekstre", "Seçilen ekstre satırı, bağlanmayı bekleyen tanımsız bir giriş değil.");
  return l;
}

/** Açık tanımsız girişler: hesap, tutar ve (±3 gün) valör tutan. */
export async function openTanimsizLines(db: Db, custodyAccountId: string, amount: Dec, valueDate: string) {
  return many<{ id: string; value_date: string; description: string }>(
    db,
    `select l.id, l.value_date, l.description from statement_lines l
      where l.custody_account_id = $1 and l.amount = $2 and l.value_date between $3 and $4 and l.duplicate_of is null
        and exists (select 1 from statement_matches m where m.statement_line_id = l.id and m.target_type = 'tanimsiz')
        and not exists (select 1 from statement_matches m where m.statement_line_id = l.id and m.target_type <> 'tanimsiz')
      order by l.value_date, l.id`,
    [custodyAccountId, toDb(amount), addDays(valueDate, -MATCH_DAYS), addDays(valueDate, MATCH_DAYS)],
  );
}

/**
 * Satırı bir kayda bağlar ve açık inceleme maddesini kapatır.
 * Satır daha önce tanımsız giriş olarak deftere yazıldıysa ve bağlanan kayıt parayı ayrıca bankaya
 * yazdıysa (consumedTanimsiz = false), çift sayımı önlemek için tanımsız giriş ters kayıtla kapatılır.
 */
export async function linkStatementLine(
  db: Db,
  lineId: string,
  type: MatchTarget,
  targetId: string,
  userId: string,
  resolution: string,
  opts: { automatic?: boolean; consumedTanimsiz?: boolean } = {},
): Promise<void> {
  const consumedIn: Partial<Record<MatchTarget, string>> = { income: "incomes", deposit_notice: "deposit_confirmations", investment_contribution: "investment_contributions" };
  const table = consumedIn[type];
  const consumed = opts.consumedTanimsiz ?? (table ? Boolean(await maybeOne(db, `select 1 from ${table} where statement_line_id = $1`, [lineId])) : false);
  const t = await maybeOne<{ journal_entry_id: string | null }>(db, "select journal_entry_id from statement_matches where statement_line_id = $1 and target_type = 'tanimsiz'", [lineId]);
  if (t && !consumed) {
    const l = await one<{ custody_account_id: string; amount: string; value_date: string; description: string }>(
      db, "select custody_account_id, amount::text, value_date, description from statement_lines where id = $1", [lineId],
    );
    const amount = new D(l.amount);
    const date = (await targetDate(db, type, targetId)) ?? l.value_date;
    const cash = await ledgerAccountOfCustody(db, l.custody_account_id);
    await postEntry(db, {
      valueDate: date > l.value_date ? date : l.value_date, kind: "tanimsiz_kapama",
      description: `Tanımsız giriş kapatıldı (kayıt ayrıca deftere yazılmış): ${l.description}`.slice(0, 500),
      sourceType: "statement_line_kapama", sourceId: lineId, createdBy: userId,
      lines: [
        { accountId: await systemAccountId(db, "2001"), quantity: amount, tl: amount },
        { accountId: cash.id, quantity: amount.negated(), tl: amount.negated() },
      ],
    });
  }
  await db.query(
    "insert into statement_matches (statement_line_id, target_type, target_id, automatic, matched_by, matched_at) values ($1, $2, $3, $4, $5, $6)",
    [lineId, type, targetId, opts.automatic ?? false, opts.automatic ? null : userId, now()],
  );
  await resolveOpenReview(db, lineId, userId, resolution);
}

async function targetDate(db: Db, type: MatchTarget, id: string): Promise<string | null> {
  const sql: Record<MatchTarget, string> = {
    deposit_notice: "select value_date as d from deposit_confirmations where deposit_notice_id = $1 and decision = 'onay'",
    payout: "select value_date as d from payouts where id = $1",
    expense: "select expense_date as d from expenses where id = $1",
    income: "select income_date as d from incomes where id = $1",
    trade: "select value_date as d from trades where id = $1",
    investment_contribution: "select value_date as d from investment_contributions where id = $1",
    investment_refund: "select value_date as d from investment_refunds where id = $1",
    investment_purchase: "select value_date as d from investment_purchases where id = $1",
    investment_disposal: "select sale_date as d from investment_disposals where id = $1",
  };
  return (await maybeOne<{ d: string }>(db, sql[type], [id]))?.d ?? null;
}

/** Elle eşleştirme: hesap ve tutar aynı olmalı, kayıt deftere yazılmış ve başka satıra bağlanmamış olmalı. */
export async function matchLineManually(actor: Actor, lineId: string, rawType: string, targetId: string): Promise<void> {
  const type = z.enum(MATCH_TARGETS, { message: "Kayıt türünü seçin." }).parse(rawType);
  z.string().uuid().parse(targetId);
  await withTx(async (db) => {
    await requireCapability(db, actor, "ekstre_inceleme");
    await requireStepUp(db, actor);
    await lockFinance(db);
    const l = await maybeOne<LineRow & { duplicate_of: string | null }>(
      db, "select id, custody_account_id, value_date, amount::text, description, duplicate_of from statement_lines where id = $1", [lineId],
    );
    if (!l || l.duplicate_of) throw new KafError("bulunamadi", "Ekstre satırı bulunamadı.");
    if (await maybeOne(db, "select 1 from statement_matches where statement_line_id = $1 and target_type <> 'tanimsiz'", [lineId])) {
      throw new KafError("ekstre", "Bu satır zaten bir kayda bağlı.");
    }
    const amount = new D(l.amount);
    const sql: Record<MatchTarget, string> = {
      deposit_notice: `select d.custody_account_id as acc, c.actual_amount as amt from deposit_notices d join deposit_confirmations c on c.deposit_notice_id = d.id and c.decision = 'onay'
                        where d.id = $1 and d.status in ('onaylandi', 'birime_donustu') and c.statement_line_id is null`,
      payout: "select cash_custody_account_id as acc, -amount as amt from payouts where id = $1 and status = 'uygulandi'",
      expense: "select cash_custody_account_id as acc, -amount as amt from expenses where id = $1 and status = 'uygulandi'",
      income: "select cash_custody_account_id as acc, amount as amt from incomes where id = $1 and status = 'uygulandi' and statement_line_id is null",
      trade: "select cash_custody_account_id as acc, case when side = 'satim' then gross_amount - fee_amount else -(gross_amount + fee_amount) end as amt from trades where id = $1 and status = 'uygulandi'",
      investment_contribution: "select custody_account_id as acc, amount as amt from investment_contributions where id = $1 and status = 'uygulandi' and statement_line_id is null",
      investment_refund: "select cash_custody_account_id as acc, -amount as amt from investment_refunds where id = $1 and status = 'uygulandi'",
      investment_purchase: "select cash_custody_account_id as acc, -cost as amt from investment_purchases where id = $1 and status = 'uygulandi'",
      investment_disposal: "select cash_custody_account_id as acc, proceeds - costs as amt from investment_disposals where id = $1 and status = 'uygulandi'",
    };
    const t = await maybeOne<{ acc: string; amt: string }>(db, sql[type], [targetId]);
    if (!t) throw new KafError("bulunamadi", "Deftere yazılmış uygun kayıt bulunamadı.");
    if (t.acc !== l.custody_account_id || !new D(t.amt).eq(amount)) throw new KafError("ekstre", "Kaydın hesabı ve tutarı ekstre satırıyla aynı olmalı.");
    if (await maybeOne(db, "select 1 from statement_matches where target_type = $1 and target_id = $2", [type, targetId])) {
      throw new KafError("ekstre", "Bu kayıt başka bir ekstre satırına bağlı.");
    }
    await linkStatementLine(db, lineId, type, targetId, actor.userId, "Elle eşleştirildi", { consumedTanimsiz: false });
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "ekstre_satiri_eslesti", entityType: "statement_line", entityId: lineId, newValue: { target_type: type, target_id: targetId } });
  });
}

/** Defter etkisi olmayan inceleme maddesini açıklamayla kapatır. Tanımsız giriş, gerçek bir kayda bağlanmadan kapatılamaz. */
export async function resolveReview(actor: Actor, reviewId: string, rawResolution: string): Promise<void> {
  const resolution = z.string().trim().min(3, "Açıklama yazın.").max(1000).parse(rawResolution);
  await withTx(async (db) => {
    await requireCapability(db, actor, "ekstre_inceleme");
    const r = await maybeOne<{ statement_line_id: string }>(db, "select statement_line_id from review_items where id = $1 and resolved_at is null for update", [reviewId]);
    if (!r) throw new KafError("bulunamadi", "Açık inceleme maddesi bulunamadı.");
    if (await maybeOne(db, `select 1 from statement_matches m where m.statement_line_id = $1 and m.target_type = 'tanimsiz'
                             and not exists (select 1 from statement_matches x where x.statement_line_id = $1 and x.target_type <> 'tanimsiz')`, [r.statement_line_id])) {
      throw new KafError("ekstre", "Bu para 2001 Tanımlanmamış gelen para hesabında duruyor; bir katkı, gelir veya kayıtla eşleştirilmeden kapatılamaz.");
    }
    await resolveOpenReview(db, r.statement_line_id, actor.userId, resolution);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "inceleme_kapatildi", entityType: "review_item", entityId: reviewId, reason: resolution });
  });
}

/** Açık inceleme maddelerini, sonradan deftere yazılmış kayıtlara karşı yeniden otomatik eşleştirir. */
export async function rematchOpenLines(actor: Actor): Promise<{ matched: number }> {
  return withTx(async (db) => {
    await requireCapability(db, actor, "ekstre_inceleme");
    await requireStepUp(db, actor);
    await lockFinance(db);
    const open = await many<LineRow & { has_tanimsiz: boolean }>(
      db,
      `select l.id, l.custody_account_id, l.value_date, l.amount::text, l.description,
              exists (select 1 from statement_matches m where m.statement_line_id = l.id and m.target_type = 'tanimsiz') as has_tanimsiz
         from review_items r join statement_lines l on l.id = r.statement_line_id where r.resolved_at is null order by l.value_date, l.id`,
    );
    let matched = 0;
    for (const l of open) {
      // Tanımsız satırda yalnızca kesin aday aranır; referanslı bildirim onayı, bildirimin onayında bağlanır.
      const c = await candidatesFor(db, l);
      if (c.length === 1) {
        await linkStatementLine(db, l.id, c[0]!.type, c[0]!.id, actor.userId, `${c[0]!.label} ile otomatik eşleşti`, { automatic: true, consumedTanimsiz: false });
        matched += 1;
      }
    }
    if (matched) await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "ekstre_yeniden_eslesti", entityType: "statement_line", entityId: "toplu", newValue: { matched } });
    return { matched };
  });
}

// ---------------------------------------------------------------- NAV mutabakat denetimleri

/**
 * Her TL hesabı için, verilen güne kadarki en son ekstre bakiyesi ile aynı günün defter bakiyesi karşılaştırılır.
 * Ekstre yoksa denetim yapılamaz ve uyarı verilir (yalnızca hesapta hareket varsa).
 */
export async function bankReconciliationCheck(db: Db, date: string): Promise<{ ok: boolean; detail?: string }> {
  const accounts = await many<{ id: string; name: string; ledger_id: string; has_movement: boolean }>(
    db,
    `select c.id, c.name, la.id as ledger_id,
            exists (select 1 from journal_lines jl join journal_entries e on e.id = jl.entry_id where jl.account_id = la.id and e.value_date <= $1) as has_movement
       from custody_accounts c join ledger_accounts la on la.custody_account_id = c.id and la.physical_gold_type_id is null
      where c.asset_type = 'TRY'`,
    [date],
  );
  const problems: string[] = [];
  for (const a of accounts) {
    const b = await maybeOne<{ d: string; balance: string }>(
      db,
      `select d, balance::text from (
         select l.booking_date as d, l.balance, s.uploaded_at, l.line_no from statement_lines l join bank_statements s on s.id = l.statement_id
          where l.custody_account_id = $1 and l.booking_date <= $2 and l.balance is not null
         union all
         select s.period_end, s.closing_balance, s.uploaded_at, 2147483647 from bank_statements s
          where s.custody_account_id = $1 and s.period_end <= $2 and s.closing_balance is not null
         union all
         select e.balance_date, e.balance, e.entered_at, 2147483647 from bank_balance_entries e
          where e.custody_account_id = $1 and e.balance_date <= $2
       ) x order by d desc, uploaded_at desc, line_no desc limit 1`,
      [a.id, date],
    );
    if (!b) {
      if (a.has_movement) problems.push(`${a.name}: ekstre veya girilmiş banka bakiyesi yok`);
      continue;
    }
    const ledger = await accountQuantity(db, a.ledger_id, b.d);
    if (!ledger.eq(new D(b.balance))) problems.push(`${a.name}: ${b.d} banka ${formatTl(b.balance)} TL, defter ${formatTl(ledger)} TL`);
  }
  return problems.length ? { ok: false, detail: problems.join("; ") } : { ok: true };
}

export async function reviewQueueCheck(db: Db, date: string): Promise<{ ok: boolean; detail?: string }> {
  const r = await one<{ n: number }>(
    db,
    "select count(*)::int as n from review_items r join statement_lines l on l.id = r.statement_line_id where r.resolved_at is null and l.value_date <= $1",
    [date],
  );
  return r.n ? { ok: false, detail: `${r.n} açık inceleme maddesi` } : { ok: true };
}

// ---------------------------------------------------------------- Listeleme

export async function listStatements(actor: Actor) {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    return many<{ id: string; account_name: string; format: string; period_start: string; period_end: string; closing_balance: string | null; line_count: number; uploaded_by_name: string; uploaded_at: Date; file_id: string }>(
      db,
      `select s.id, c.name as account_name, s.format, s.period_start, s.period_end, s.closing_balance::text, s.line_count, u.full_name as uploaded_by_name, s.uploaded_at, s.file_id
         from bank_statements s join custody_accounts c on c.id = s.custody_account_id join users u on u.id = s.uploaded_by order by s.uploaded_at desc limit 100`,
    );
  });
}

export interface StatementLineRow {
  id: string;
  account_name: string;
  booking_date: string;
  value_date: string;
  amount: string;
  description: string;
  balance: string | null;
  duplicate_of: string | null;
  match_type: string | null;
  match_automatic: boolean | null;
  tanimsiz: boolean;
  review_id: string | null;
  review_reason: string | null;
  review_detail: string | null;
}

const LINE_SELECT = `
  select l.id, c.name as account_name, l.booking_date, l.value_date, l.amount::text, l.description, l.balance::text, l.duplicate_of,
         m.target_type as match_type, m.automatic as match_automatic,
         exists (select 1 from statement_matches t where t.statement_line_id = l.id and t.target_type = 'tanimsiz') as tanimsiz,
         r.id as review_id, r.reason as review_reason, r.detail as review_detail
    from statement_lines l join custody_accounts c on c.id = l.custody_account_id
    left join statement_matches m on m.statement_line_id = l.id and m.target_type <> 'tanimsiz'
    left join review_items r on r.statement_line_id = l.id and r.resolved_at is null`;

/** Ekstre satırları karşı tarafların adlarını içerir: yalnızca yöneticiler ve ekstre inceleme yetkilisi görür. */
async function requireStatementViewer(db: Db, actor: Actor) {
  const a = await requireActiveMember(db, actor);
  if (a.role === "uye" && !hasCapability(a, "ekstre_inceleme")) throw new YetkiHatasi();
}

export async function statementLines(actor: Actor, statementId: string): Promise<StatementLineRow[]> {
  return withDb(async (db) => {
    await requireStatementViewer(db, actor);
    return many<StatementLineRow>(db, `${LINE_SELECT} where l.statement_id = $1 order by l.line_no`, [statementId]);
  });
}

/** İnceleme kuyruğu: açık maddeler (eski tarih önce). */
export async function reviewQueue(actor: Actor): Promise<StatementLineRow[]> {
  return withDb(async (db) => {
    await requireStatementViewer(db, actor);
    return many<StatementLineRow>(db, `${LINE_SELECT} where r.id is not null order by l.value_date, l.line_no`);
  });
}

/** Elle eşleştirme için aday kayıtlar (hesap ve tutar aynı, ±3 gün). */
export async function manualCandidates(actor: Actor, lineId: string): Promise<Candidate[]> {
  return withDb(async (db) => {
    await requireCapability(db, actor, "ekstre_inceleme");
    const l = await maybeOne<LineRow>(db, "select id, custody_account_id, value_date, amount::text, description from statement_lines where id = $1", [lineId]);
    return l ? candidatesFor(db, l) : [];
  });
}

/** Bağlanmayı bekleyen tanımsız girişler (katkı onayı ve gelir formlarındaki seçim için). */
export async function openTanimsizList(actor: Actor) {
  return withDb(async (db) => {
    await requireStatementViewer(db, actor);
    return many<{ id: string; custody_account_id: string; account_name: string; value_date: string; amount: string; description: string }>(
      db,
      `select l.id, l.custody_account_id, c.name as account_name, l.value_date, l.amount::text, l.description
         from statement_lines l join custody_accounts c on c.id = l.custody_account_id
        where l.duplicate_of is null
          and exists (select 1 from statement_matches m where m.statement_line_id = l.id and m.target_type = 'tanimsiz')
          and not exists (select 1 from statement_matches m where m.statement_line_id = l.id and m.target_type <> 'tanimsiz')
        order by l.value_date, l.line_no`,
    );
  });
}
