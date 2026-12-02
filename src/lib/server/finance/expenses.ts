import { tekKullanici } from "../desktop/mode";
import { z } from "zod";
import { audit } from "../audit";
import { requireStepUp } from "../auth/session";
import { hasCapability, loadAuthority, requireActiveMember, requireCapability } from "../authz/roles";
import { now } from "../clock";
import { many, maybeOne, one, withDb, withTx, type Db } from "../db";
import { KafError, YetkiHatasi } from "../errors";
import type { Actor } from "../actor";
import { consentKeys, requireConsentIfDelegate } from "../governance/delegation";
import { isIsoDate, todayIstanbul } from "./dates";
import { notifyHolders } from "./deposits";
import { storeFile } from "./files";
import { accountMinBalanceFrom, lastFrozenNavDate, ledgerAccountOfCustody, lockFinance, postEntry, systemAccountId } from "./ledger";
import { enforceLimit } from "./limits";
import { D, formatTl, parseAmount, toDb } from "./money";
import { investmentExpenseLines } from "./investments";
import { linkStatementLine, tanimsizLineFor } from "./statements";

export const EXPENSE_ACCOUNTS = ["5101", "5102", "5103", "5104", "5199"] as const;

async function requireRecorder(db: Db, actor: Actor) {
  const a = await loadAuthority(db, actor.memberId);
  if (!hasCapability(a, "fon_yonetimi") && !hasCapability(a, "odeme_kontrolu")) throw new YetkiHatasi();
}

function checkDate(iso: string, label: string) {
  if (!isIsoDate(iso) || iso > todayIstanbul()) throw new KafError("tarih", `${label} bugün veya geçmiş bir gün olmalı.`);
}

async function checkNotFrozen(db: Db, iso: string) {
  const last = await lastFrozenNavDate(db);
  if (last && iso <= last) throw new KafError("nav_kesin", `${last} tarihine kadar NAV kesinleşti. Tarih bundan sonra olmalı (geriye dönük kayıt tarihsel düzeltme sürecindedir).`);
}

// ---------------------------------------------------------------- Giderler

/** Gider kaydı. Deftere, oluşturan dışında bir "işlem doğrulama" yetkilisi onaylayınca yazılır (çift onay). */
export async function createExpense(
  actor: Actor,
  raw: {
    date: string; amount: string; accountCode: string; cashAccountId: string; description: string; evidence?: { data: Buffer; originalName: string } | null;
    /** Yatırıma ait gider: kapsam ve muhasebe niteliği (maliyete ekle / gider yaz). */
    investmentId?: string | null; treatment?: string | null;
  },
): Promise<string> {
  checkDate(raw.date, "Gider tarihi");
  const amount = parseAmount(raw.amount, 2, "Tutar");
  const investmentId = raw.investmentId ? z.string().uuid("Yatırımı seçin.").parse(raw.investmentId) : null;
  const treatment = investmentId ? z.enum(["maliyet", "gider"], { message: "Muhasebe niteliğini seçin (maliyete ekle / gider yaz)." }).parse(raw.treatment ?? "") : null;
  const code = investmentId ? "5105" : z.enum(EXPENSE_ACCOUNTS, { message: "Gider türünü seçin." }).parse(raw.accountCode);
  const cashAccountId = z.string().uuid("TL hesabını seçin.").parse(raw.cashAccountId);
  const description = z.string().trim().min(3, "Açıklama yazın.").max(500).parse(raw.description);
  return withTx(async (db) => {
    await requireRecorder(db, actor);
    await requireStepUp(db, actor);
    await checkNotFrozen(db, raw.date);
    if (!(await maybeOne(db, "select 1 from custody_accounts where id = $1 and asset_type = 'TRY' and closed_at is null", [cashAccountId]))) {
      throw new KafError("hesap", "Açık bir TL hesabı seçin.");
    }
    await enforceLimit(db, "gider", amount);
    let ledgerAccountId = await systemAccountId(db, code);
    if (investmentId) {
      const inv = await maybeOne<{ status: string; ledger_account_id: string }>(db, "select status, ledger_account_id from investments where id = $1", [investmentId]);
      if (!inv || inv.status !== "alindi") throw new KafError("durum", "Yatırım gideri yalnızca alınmış (elde tutulan) yatırım için girilir.");
      if (treatment === "maliyet") ledgerAccountId = inv.ledger_account_id;
    }
    const fileId = raw.evidence ? await storeFile(db, actor.userId, { ...raw.evidence, purpose: "gider_belgesi" }) : null;
    const r = await one<{ id: string }>(
      db,
      `insert into expenses (expense_date, amount, ledger_account_id, cash_custody_account_id, description, evidence_file_id, created_by, created_at, investment_id, treatment)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning id`,
      [raw.date, toDb(amount), ledgerAccountId, cashAccountId, description, fileId, actor.userId, now(), investmentId, treatment],
    );
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "gider_girildi", entityType: "expense", entityId: r.id, newValue: { amount: toDb(amount), account: code, date: raw.date, description, investment_id: investmentId, treatment } });
    await notifyHolders(db, "islem_dogrulama", { kind: "gider", title: "Onay bekleyen gider", body: `${formatTl(amount)} TL: ${description}` }, actor.userId);
    return r.id;
  });
}

export async function decideExpense(actor: Actor, id: string, decision: "onay" | "red", rawReason?: string): Promise<void> {
  const reason = decision === "red" ? z.string().trim().min(3, "Ret gerekçesi yazın.").max(500).parse(rawReason ?? "") : null;
  await withTx(async (db) => {
    await requireCapability(db, actor, "islem_dogrulama");
    if (decision === "onay") await requireStepUp(db, actor);
    await lockFinance(db);
    const e = await maybeOne<{ id: string; expense_date: string; amount: string; ledger_account_id: string; cash_custody_account_id: string; description: string; created_by: string; investment_id: string | null; treatment: "maliyet" | "gider" | null }>(
      db,
      `select id, expense_date, amount::text, ledger_account_id, cash_custody_account_id, description, created_by, investment_id, treatment from expenses where id = $1 and status = 'onay_bekliyor' for update`,
      [id],
    );
    if (!e) throw new KafError("bulunamadi", "Onay bekleyen gider bulunamadı.");
    if ((e.created_by === actor.userId) && !(await tekKullanici(db))) throw new KafError("kendi_islemi", "Kendi girdiğiniz gideri onaylayamazsınız.");
    let entryId: string | null = null;
    if (decision === "onay") {
      const amount = new D(e.amount);
      await enforceLimit(db, "gider", amount);
      const cash = await ledgerAccountOfCustody(db, e.cash_custody_account_id);
      const min = await accountMinBalanceFrom(db, cash.id, e.expense_date);
      if (min.lt(amount)) throw new KafError("bakiye", `TL hesabında yeterli bakiye yok (kullanılabilir ${formatTl(min)} TL).`);
      await requireConsentIfDelegate(db, actor, consentKeys.approval("expense", e.id));
      await db.query(
        "insert into approvals (subject_type, subject_id, subject_created_by, approver_id, decision, decided_at) values ('expense', $1, $2, $3, 'onay', $4)",
        [e.id, e.created_by, actor.userId, now()],
      );
      const entry = await postEntry(db, {
        valueDate: e.expense_date, kind: "gider", description: `Gider: ${e.description}`, sourceType: "expense", sourceId: e.id, createdBy: actor.userId,
        lines: e.investment_id
          ? await investmentExpenseLines(db, e.investment_id, e.treatment!, amount, cash.id)
          : [
              { accountId: e.ledger_account_id, quantity: amount, tl: amount },
              { accountId: cash.id, quantity: amount.negated(), tl: amount.negated() },
            ],
      });
      entryId = entry.id;
    } else {
      await db.query(
        "insert into approvals (subject_type, subject_id, subject_created_by, approver_id, decision, reason, decided_at) values ('expense', $1, $2, $3, 'red', $4, $5)",
        [e.id, e.created_by, actor.userId, reason, now()],
      );
    }
    await db.query("update expenses set status = $2, journal_entry_id = $3, decided_at = $4 where id = $1", [e.id, decision === "onay" ? "uygulandi" : "reddedildi", entryId, now()]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: decision === "onay" ? "gider_onaylandi" : "gider_reddedildi", entityType: "expense", entityId: e.id, reason });
  });
}

export async function cancelExpense(actor: Actor, id: string): Promise<void> {
  await withTx(async (db) => {
    const e = await maybeOne<{ id: string; created_by: string }>(db, "select id, created_by from expenses where id = $1 and status = 'onay_bekliyor' for update", [id]);
    if (!e || e.created_by !== actor.userId) throw new KafError("bulunamadi", "İptal edilebilecek gider bulunamadı.");
    await db.query("update expenses set status = 'iptal', decided_at = $2 where id = $1", [id, now()]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "gider_iptal", entityType: "expense", entityId: id });
  });
}

// ---------------------------------------------------------------- Gelirler (faiz vb.)

/**
 * Gelir kaydı (ör. mevduat faizi). Ekstrede "tanımsız giriş" olarak duran bir satıra bağlanırsa,
 * onayda para zaten defterde olduğu için kayıt "tanımlanmamış gelen para" hesabından yapılır.
 */
export async function createIncome(
  actor: Actor,
  raw: { date: string; amount: string; cashAccountId: string; description: string; statementLineId?: string | null; evidence?: { data: Buffer; originalName: string } | null },
): Promise<string> {
  checkDate(raw.date, "Gelir tarihi");
  const amount = parseAmount(raw.amount, 2, "Tutar");
  const cashAccountId = z.string().uuid("TL hesabını seçin.").parse(raw.cashAccountId);
  const description = z.string().trim().min(3, "Açıklama yazın.").max(500).parse(raw.description);
  return withTx(async (db) => {
    await requireRecorder(db, actor);
    await requireStepUp(db, actor);
    await checkNotFrozen(db, raw.date);
    if (raw.statementLineId) {
      const l = await tanimsizLineFor(db, raw.statementLineId);
      if (l.custody_account_id !== cashAccountId || !new D(l.amount).eq(amount) || l.value_date !== raw.date) {
        throw new KafError("ekstre", "Gelir; ekstre satırının hesabı, tutarı ve valör tarihiyle aynı olmalı.");
      }
      if (await maybeOne(db, "select 1 from incomes where statement_line_id = $1 and status in ('onay_bekliyor', 'uygulandi')", [raw.statementLineId])) {
        throw new KafError("ekstre", "Bu ekstre satırı için zaten gelir kaydı var.");
      }
    }
    const fileId = raw.evidence ? await storeFile(db, actor.userId, { ...raw.evidence, purpose: "gider_belgesi" }) : null;
    const r = await one<{ id: string }>(
      db,
      `insert into incomes (income_date, amount, cash_custody_account_id, description, evidence_file_id, created_by, created_at, statement_line_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
      [raw.date, toDb(amount), cashAccountId, description, fileId, actor.userId, now(), raw.statementLineId || null],
    );
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "gelir_girildi", entityType: "income", entityId: r.id, newValue: { amount: toDb(amount), date: raw.date, description } });
    await notifyHolders(db, "islem_dogrulama", { kind: "gelir", title: "Onay bekleyen gelir", body: `${formatTl(amount)} TL: ${description}` }, actor.userId);
    return r.id;
  });
}

export async function decideIncome(actor: Actor, id: string, decision: "onay" | "red", rawReason?: string): Promise<void> {
  const reason = decision === "red" ? z.string().trim().min(3, "Ret gerekçesi yazın.").max(500).parse(rawReason ?? "") : null;
  await withTx(async (db) => {
    await requireCapability(db, actor, "islem_dogrulama");
    if (decision === "onay") await requireStepUp(db, actor);
    await lockFinance(db);
    const i = await maybeOne<{ id: string; income_date: string; amount: string; cash_custody_account_id: string; description: string; created_by: string; statement_line_id: string | null }>(
      db,
      `select id, income_date, amount::text, cash_custody_account_id, description, created_by, statement_line_id from incomes where id = $1 and status = 'onay_bekliyor' for update`,
      [id],
    );
    if (!i) throw new KafError("bulunamadi", "Onay bekleyen gelir bulunamadı.");
    if ((i.created_by === actor.userId) && !(await tekKullanici(db))) throw new KafError("kendi_islemi", "Kendi girdiğiniz geliri onaylayamazsınız.");
    let entryId: string | null = null;
    if (decision === "onay") {
      const amount = new D(i.amount);
      const debit = i.statement_line_id
        ? await systemAccountId(db, "2001")
        : (await ledgerAccountOfCustody(db, i.cash_custody_account_id)).id;
      if (i.statement_line_id) await tanimsizLineFor(db, i.statement_line_id);
      await requireConsentIfDelegate(db, actor, consentKeys.approval("income", i.id));
      await db.query(
        "insert into approvals (subject_type, subject_id, subject_created_by, approver_id, decision, decided_at) values ('income', $1, $2, $3, 'onay', $4)",
        [i.id, i.created_by, actor.userId, now()],
      );
      const entry = await postEntry(db, {
        valueDate: i.income_date, kind: "gelir", description: `Gelir: ${i.description}`, sourceType: "income", sourceId: i.id, createdBy: actor.userId,
        lines: [
          { accountId: debit, quantity: amount, tl: amount },
          { accountId: await systemAccountId(db, "4001"), quantity: amount.negated(), tl: amount.negated() },
        ],
      });
      entryId = entry.id;
      if (i.statement_line_id) await linkStatementLine(db, i.statement_line_id, "income", i.id, actor.userId, "Gelir olarak kaydedildi");
    } else {
      await db.query(
        "insert into approvals (subject_type, subject_id, subject_created_by, approver_id, decision, reason, decided_at) values ('income', $1, $2, $3, 'red', $4, $5)",
        [i.id, i.created_by, actor.userId, reason, now()],
      );
    }
    await db.query("update incomes set status = $2, journal_entry_id = $3, decided_at = $4 where id = $1", [i.id, decision === "onay" ? "uygulandi" : "reddedildi", entryId, now()]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: decision === "onay" ? "gelir_onaylandi" : "gelir_reddedildi", entityType: "income", entityId: i.id, reason });
  });
}

export async function cancelIncome(actor: Actor, id: string): Promise<void> {
  await withTx(async (db) => {
    const e = await maybeOne<{ id: string; created_by: string }>(db, "select id, created_by from incomes where id = $1 and status = 'onay_bekliyor' for update", [id]);
    if (!e || e.created_by !== actor.userId) throw new KafError("bulunamadi", "İptal edilebilecek gelir bulunamadı.");
    await db.query("update incomes set status = 'iptal', decided_at = $2 where id = $1", [id, now()]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "gelir_iptal", entityType: "income", entityId: id });
  });
}

export async function listExpensesAndIncomes(actor: Actor) {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    const expenses = await many<{ id: string; expense_date: string; amount: string; account_name: string; description: string; status: string; created_by: string; created_by_name: string; evidence_file_id: string | null; approver_name: string | null; decision_reason: string | null }>(
      db,
      `select e.id, e.expense_date, e.amount::text, la.name as account_name, e.description, e.status, e.created_by, u.full_name as created_by_name, e.evidence_file_id,
              au.full_name as approver_name, ap.reason as decision_reason
         from expenses e join ledger_accounts la on la.id = e.ledger_account_id join users u on u.id = e.created_by
         left join approvals ap on ap.subject_type = 'expense' and ap.subject_id = e.id left join users au on au.id = ap.approver_id
        order by e.created_at desc limit 300`,
    );
    const incomes = await many<{ id: string; income_date: string; amount: string; description: string; status: string; created_by: string; created_by_name: string; approver_name: string | null; statement_line_id: string | null }>(
      db,
      `select i.id, i.income_date, i.amount::text, i.description, i.status, i.created_by, u.full_name as created_by_name, au.full_name as approver_name, i.statement_line_id
         from incomes i join users u on u.id = i.created_by
         left join approvals ap on ap.subject_type = 'income' and ap.subject_id = i.id left join users au on au.id = ap.approver_id
        order by i.created_at desc limit 300`,
    );
    return { expenses, incomes };
  });
}
