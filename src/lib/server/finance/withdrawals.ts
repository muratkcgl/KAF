import { tekKullanici } from "../desktop/mode";
import { z } from "zod";
import { audit } from "../audit";
import { requireStepUp } from "../auth/session";
import { hasCapability, loadAuthority, requireActiveMember, requireCapability } from "../authz/roles";
import { now } from "../clock";
import { many, maybeOne, one, withDb, withTx, type Db } from "../db";
import { KafError, YetkiHatasi } from "../errors";
import { notify } from "../notify";
import type { Actor } from "../actor";
import { consentKeys, requireConsentIfDelegate } from "../governance/delegation";
import { removeVoterFromOpenProposals } from "../governance/proposals";
import { dayHasEnded, isIsoDate, todayIstanbul } from "./dates";
import { notifyHolders } from "./deposits";
import { storeFile } from "./files";
import { accountMinBalanceFrom, ledgerAccountOfCustody, lockFinance, postEntry, systemAccountId } from "./ledger";
import { enforceLimit } from "./limits";
import { D, UNIT_DECIMALS, ZERO, formatTl, parseAmount, toDb, type Dec } from "./money";
import { freezeNav } from "./nav";

// ---------------------------------------------------------------- Saf hesap

/**
 * Çekimde itfa edilecek birim ve ödenecek tutar (saf fonksiyon). nav ve U, onay gününün resmi NAV'ı
 * (o günün katkı ve itfaları hariç). Karar 8: üyeye yapılan TL ödemede kuruşta aşağı yuvarlanır; birim
 * itfasında fon lehine yukarı yuvarlanır. Böylece kalan üyeler hiçbir durumda zarar görmez.
 * - Kısmi: üye tam olarak istediği tutarı alır; birim = yukarı18(tutar × U / NAV).
 * - Tam: üyenin bütün birimleri; tutar = aşağı2(birim × NAV / U).
 */
export function redemptionFor(kind: "kismi" | "tam", nav: Dec, U: Dec, memberUnits: Dec, requested: Dec | null): { units: Dec; amount: Dec } {
  if (U.lte(0) || nav.lte(0)) throw new KafError("nav", "Fonun net değeri veya birimi sıfır; itfa yapılamaz.");
  if (memberUnits.lte(0)) throw new KafError("birim_yok", "Üyenin itfa edilecek birimi yok.");
  if (kind === "tam") {
    const amount = memberUnits.times(nav).div(U).toDecimalPlaces(2, D.ROUND_FLOOR);
    if (amount.lte(0)) throw new KafError("tutar", "Üyenin payı bir kuruştan az.");
    return { units: memberUnits, amount };
  }
  const amount = requested!;
  const units = amount.times(U).div(nav).toDecimalPlaces(UNIT_DECIMALS, D.ROUND_CEIL);
  if (units.gt(memberUnits)) {
    throw new KafError("yetersiz", `İstenen ${formatTl(amount)} TL, üyenin o günkü değerini (${formatTl(memberUnits.times(nav).div(U).toDecimalPlaces(2, D.ROUND_FLOOR))} TL) aşıyor. Talep reddedilip daha düşük tutarla veya "tümü" olarak yenilenmeli.`);
  }
  return { units, amount };
}

// ---------------------------------------------------------------- Talep

async function memberUnits(db: Db, memberId: string, upTo?: string): Promise<Dec> {
  const r = await one<{ u: string }>(
    db,
    "select coalesce(sum(units_delta), 0)::text as u from unit_transactions where member_id = $1 and ($2::date is null or effective_date <= $2)",
    [memberId, upTo ?? null],
  );
  return new D(r.u);
}

async function changeMemberStatus(db: Db, memberId: string, to: "ayriliyor" | "ayrildi" | "aktif", userId: string, reason: string) {
  const m = await one<{ status: string }>(db, "select status from members where id = $1 for update", [memberId]);
  if (m.status === to) return;
  await db.query(
    "insert into member_status_history (member_id, from_status, to_status, changed_at, changed_by, reason) values ($1, $2, $3, $4, $5, $6)",
    [memberId, m.status, to, now(), userId, reason],
  );
  await db.query("update members set status = $2, left_at = $3 where id = $1", [memberId, to, to === "ayrildi" ? now() : null]);
  // Ayrılığı onaylanan üye açık oylamaların oy listesinden çıkarılır (Karar 15).
  if (to !== "aktif") {
    await removeVoterFromOpenProposals(db, memberId, reason, userId);
    // Aylık raporun cevap listesinden de çıkarılır (Aşama 5).
    const { removeResponderFromOpenReports } = await import("../reports/closing");
    await removeResponderFromOpenReports(db, memberId, reason, userId);
  }
}

/** Üye TL tutarı veya "tümü" ile çekim talebi açar (Karar 5). Tam çekim üyelikten ayrılmadır. */
export async function requestWithdrawal(actor: Actor, raw: { kind: string; amount?: string; note?: string }): Promise<string> {
  const kind = z.enum(["kismi", "tam"], { message: "Çekim türünü seçin." }).parse(raw.kind);
  const amount = kind === "kismi" ? parseAmount(raw.amount ?? "", 2, "Tutar") : null;
  const note = z.string().trim().max(1000).optional().parse(raw.note);
  return withTx(async (db) => {
    await requireActiveMember(db, actor);
    const m = await one<{ status: string }>(db, "select status from members where id = $1", [actor.memberId]);
    if (m.status !== "aktif") throw new YetkiHatasi("Yalnızca aktif üyeler çekim talebi açabilir.");
    if ((await memberUnits(db, actor.memberId!)).lte(0)) throw new KafError("birim_yok", "Fonda biriminiz yok.");
    if (await maybeOne(db, "select 1 from withdrawal_requests where member_id = $1 and status in ('talep_edildi', 'onaylandi')", [actor.memberId])) {
      throw new KafError("acik_talep", "Sonuçlanmamış bir çekim talebiniz var.");
    }
    const r = await one<{ id: string }>(
      db,
      "insert into withdrawal_requests (member_id, kind, requested_amount, note, created_by, created_at) values ($1, $2, $3, $4, $5, $6) returning id",
      [actor.memberId, kind, amount ? toDb(amount) : null, note || null, actor.userId, now()],
    );
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: "cekim_talep_edildi", entityType: "withdrawal_request", entityId: r.id,
      newValue: { kind, amount: amount ? toDb(amount) : "tumu" },
    });
    await notifyHolders(db, "odeme_kontrolu", {
      kind: "cekim", title: kind === "tam" ? "Üyelikten ayrılma talebi" : "Çekim talebi",
      body: kind === "tam" ? "Bir üye bütün payını çekmek istiyor." : `${formatTl(amount!)} TL çekim talebi.`,
    }, actor.userId);
    return r.id;
  });
}

export async function cancelWithdrawal(actor: Actor, id: string): Promise<void> {
  await withTx(async (db) => {
    const w = await maybeOne<{ id: string }>(db, "select id from withdrawal_requests where id = $1 and member_id = $2 and status = 'talep_edildi' for update", [id, actor.memberId]);
    if (!w) throw new KafError("bulunamadi", "İptal edilebilecek talep bulunamadı.");
    await db.query("update withdrawal_requests set status = 'iptal' where id = $1", [id]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "cekim_iptal", entityType: "withdrawal_request", entityId: id });
  });
}

export type RedeemOutcome = { status: "itfa_edildi"; amount: string; units: string; navDate: string } | { status: "bekliyor"; reason: string };

/**
 * Onay: değerleme günü onay günüdür (Karar 4: onay gününün gün sonu NAV'ı). İtfa o gün bitince,
 * o günün resmi NAV'ı ile yapılır. Tam çekimde üye "ayrılıyor" durumuna geçer.
 */
export async function approveWithdrawal(actor: Actor, id: string): Promise<RedeemOutcome> {
  return withTx(async (db) => {
    await requireCapability(db, actor, "odeme_kontrolu");
    await requireStepUp(db, actor);
    return approveWithdrawalIn(db, actor, id);
  });
}

/** Onayın kendisi (çağıran yetkiyi denetlemiş olmalı). Masaüstünde talebin girildiği işlemde çağrılır. */
export async function approveWithdrawalIn(db: Db, actor: Actor, id: string): Promise<RedeemOutcome> {
  await lockFinance(db);
  const w = await maybeOne<{ id: string; member_id: string; member_user_id: string; kind: string; created_by: string }>(
    db,
    `select w.id, w.member_id, m.user_id as member_user_id, w.kind, w.created_by from withdrawal_requests w join members m on m.id = w.member_id
      where w.id = $1 and w.status = 'talep_edildi' for update of w`,
    [id],
  );
  if (!w) throw new KafError("bulunamadi", "Onay bekleyen çekim talebi bulunamadı.");
  if ((w.member_user_id === actor.userId || w.created_by === actor.userId) && !(await tekKullanici(db))) throw new KafError("kendi_islemi", "Kendi çekim talebinizi onaylayamazsınız.");
  const navDate = todayIstanbul();
  await db.query("update withdrawal_requests set status = 'onaylandi', approved_by = $2, approved_at = $3, nav_date = $4 where id = $1", [id, actor.userId, now(), navDate]);
  if (w.kind === "tam") await changeMemberStatus(db, w.member_id, "ayriliyor", actor.userId, "Tam çekim (üyelikten ayrılma) talebi onaylandı");
  await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "cekim_onaylandi", entityType: "withdrawal_request", entityId: id, newValue: { nav_date: navDate } });
  await notify(db, w.member_user_id, { kind: "cekim", title: "Çekim talebiniz onaylandı", body: `${navDate} gün sonu NAV'ı ile değerlenecek.`, email: true });
  return redeemWithdrawal(db, id, actor.userId);
}

export async function rejectWithdrawal(actor: Actor, id: string, rawReason: string): Promise<void> {
  const reason = z.string().trim().min(3, "Ret gerekçesi yazın.").max(500).parse(rawReason);
  await withTx(async (db) => {
    await requireCapability(db, actor, "odeme_kontrolu");
    await lockFinance(db);
    const w = await maybeOne<{ id: string; member_id: string; member_user_id: string; status: string; kind: string }>(
      db,
      `select w.id, w.member_id, m.user_id as member_user_id, w.status, w.kind from withdrawal_requests w join members m on m.id = w.member_id
        where w.id = $1 and w.status in ('talep_edildi', 'onaylandi') for update of w`,
      [id],
    );
    if (!w) throw new KafError("bulunamadi", "Sonuçlanmamış çekim talebi bulunamadı.");
    if ((w.member_user_id === actor.userId) && !(await tekKullanici(db))) throw new KafError("kendi_islemi", "Kendi talebinizi sonuçlandıramazsınız.");
    await db.query("update withdrawal_requests set status = 'reddedildi', decision_reason = $2 where id = $1", [id, reason]);
    // Onaylanmış tam çekim itfa edilmeden reddedilirse üye yeniden aktif olur.
    if (w.status === "onaylandi" && w.kind === "tam") await changeMemberStatus(db, w.member_id, "aktif", actor.userId, `Tam çekim talebi reddedildi: ${reason}`);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "cekim_reddedildi", entityType: "withdrawal_request", entityId: id, reason });
    await notify(db, w.member_user_id, { kind: "cekim", title: "Çekim talebiniz reddedildi", body: `Gerekçe: ${reason}`, email: true });
  });
}

/** Onaylanmış talebi, onay gününün resmi NAV'ı ile itfa eder; tutar "üyelere ödenecek" yükümlülüğüne geçer. */
export async function redeemWithdrawal(db: Db, id: string, userId: string): Promise<RedeemOutcome> {
  await lockFinance(db);
  const w = await one<{ id: string; member_id: string; member_user_id: string; kind: "kismi" | "tam"; requested_amount: string | null; nav_date: string; status: string }>(
    db,
    `select w.id, w.member_id, m.user_id as member_user_id, w.kind, w.requested_amount::text, w.nav_date, w.status
       from withdrawal_requests w join members m on m.id = w.member_id where w.id = $1 for update of w`,
    [id],
  );
  if (w.status !== "onaylandi") throw new KafError("durum", "Talep itfaya hazır değil.");
  if (!dayHasEnded(w.nav_date)) return { status: "bekliyor", reason: `${w.nav_date} günü bitince, o günün resmi NAV'ı ile itfa edilecek.` };
  await db.query("savepoint nav_itfa");
  let snap;
  let calc: { units: Dec; amount: Dec };
  try {
    snap = await freezeNav(db, w.nav_date, userId);
    calc = redemptionFor(w.kind, new D(snap.nav), new D(snap.units_outstanding), await memberUnits(db, w.member_id, w.nav_date), w.requested_amount ? new D(w.requested_amount) : null);
    await db.query("release savepoint nav_itfa");
  } catch (e) {
    await db.query("rollback to savepoint nav_itfa");
    if (e instanceof KafError) return { status: "bekliyor", reason: e.message };
    throw e;
  }
  const entry = await postEntry(db, {
    valueDate: w.nav_date, kind: "itfa", description: w.kind === "tam" ? "Üyelikten ayrılma: birim itfası" : "Kısmi çekim: birim itfası",
    sourceType: "withdrawal_request", sourceId: w.id, createdBy: userId,
    lines: [
      { accountId: await systemAccountId(db, "3001"), quantity: calc.amount, tl: calc.amount },
      { accountId: await systemAccountId(db, "2101"), quantity: calc.amount.negated(), tl: calc.amount.negated() },
    ],
  });
  await db.query(
    `insert into unit_transactions (member_id, effective_date, units_delta, nav_snapshot_id, journal_entry_id, kind, withdrawal_request_id, created_at)
     values ($1, $2, $3, $4, $5, 'itfa', $6, $7)`,
    [w.member_id, w.nav_date, toDb(calc.units.negated()), snap.id, entry.id, w.id, now()],
  );
  await db.query(
    `update withdrawal_requests set status = 'itfa_edildi', nav_snapshot_id = $2, units_redeemed = $3, amount_tl = $4, journal_entry_id = $5, redeemed_at = $6 where id = $1`,
    [w.id, snap.id, toDb(calc.units), toDb(calc.amount), entry.id, now()],
  );
  await audit(db, {
    actorUserId: userId, actorIp: null, action: "birim_itfa_edildi", entityType: "withdrawal_request", entityId: w.id,
    newValue: { units: toDb(calc.units), amount: toDb(calc.amount), nav_date: w.nav_date, nav: snap.nav, units_outstanding_before: snap.units_outstanding, journal_entry_no: entry.entryNo },
  });
  await notify(db, w.member_user_id, {
    kind: "cekim", title: "Çekiminiz değerlendi",
    body: `${w.nav_date} NAV'ı ile ${calc.units.toDecimalPlaces(6, D.ROUND_CEIL).toFixed(6)} birim itfa edildi; size ödenecek tutar ${formatTl(calc.amount)} TL.`, email: true,
  });
  return { status: "itfa_edildi", amount: calc.amount.toFixed(), units: calc.units.toFixed(), navDate: w.nav_date };
}

// ---------------------------------------------------------------- Ödeme (çift onay)

async function payoutRemaining(db: Db, withdrawalId: string, includePending: boolean): Promise<Dec> {
  const r = await one<{ due: string | null; paid: string }>(
    db,
    `select w.amount_tl::text as due, coalesce((select sum(amount) from payouts p where p.withdrawal_request_id = w.id
               and (p.status = 'uygulandi' or ($2 and p.status = 'onay_bekliyor'))), 0)::text as paid
       from withdrawal_requests w where w.id = $1`,
    [withdrawalId, includePending],
  );
  return new D(r.due ?? "0").minus(r.paid);
}

export interface PayoutInput {
  withdrawalId: string; cashAccountId: string; amount: string; valueDate: string; bankReference?: string; note?: string;
  evidence: { data: Buffer; originalName: string } | null;
}

export async function createPayout(actor: Actor, raw: PayoutInput): Promise<string> {
  return withTx(async (db) => {
    const a = await loadAuthority(db, actor.memberId);
    if (!hasCapability(a, "odeme_kontrolu") && !hasCapability(a, "fon_yonetimi")) throw new YetkiHatasi();
    await requireStepUp(db, actor);
    return createPayoutIn(db, actor, raw);
  });
}

/**
 * Ödeme girişi (çağıran yetkiyi denetlemiş olmalı). Bankanın dekontu zorunludur; masaüstü (tek kullanıcı) biçiminde
 * para girişindeki gibi isteğe bağlıdır, banka referansı veya açıklama yazılabilir.
 */
export async function createPayoutIn(db: Db, actor: Actor, raw: PayoutInput): Promise<string> {
  const withdrawalId = z.string().uuid().parse(raw.withdrawalId);
  const cashAccountId = z.string().uuid("TL hesabını seçin.").parse(raw.cashAccountId);
  const amount = parseAmount(raw.amount, 2, "Ödeme tutarı");
  if (!isIsoDate(raw.valueDate) || raw.valueDate > todayIstanbul()) throw new KafError("tarih", "Ödeme tarihi bugün veya geçmiş bir gün olmalı.");
  const bankRef = z.string().trim().max(120).optional().parse(raw.bankReference);
  const note = z.string().trim().max(1000).optional().parse(raw.note);
  const single = await tekKullanici(db);
  if (!raw.evidence && !single) throw new KafError("belge", "Bankanın ödeme dekontunu ekleyin.");
  await lockFinance(db);
  const w = await maybeOne<{ id: string; member_user_id: string; nav_date: string }>(
    db,
    `select w.id, m.user_id as member_user_id, w.nav_date from withdrawal_requests w join members m on m.id = w.member_id where w.id = $1 and w.status = 'itfa_edildi' for update of w`,
    [withdrawalId],
  );
  if (!w) throw new KafError("bulunamadi", "Ödeme bekleyen çekim bulunamadı.");
  if ((w.member_user_id === actor.userId) && !single) throw new KafError("kendi_islemi", "Kendinize yapılacak ödemeyi giremezsiniz.");
  if (raw.valueDate < w.nav_date) throw new KafError("tarih", `Ödeme, çekimin değerlendiği günden (${w.nav_date}) önce olamaz.`);
  if (!(await maybeOne(db, "select 1 from custody_accounts where id = $1 and asset_type = 'TRY' and closed_at is null", [cashAccountId]))) {
    throw new KafError("hesap", "Açık bir TL hesabı seçin.");
  }
  const remaining = await payoutRemaining(db, withdrawalId, true);
  if (amount.gt(remaining)) throw new KafError("tutar", `Ödenecek kalan tutar ${formatTl(remaining)} TL (onay bekleyen ödemeler dahil).`);
  await enforceLimit(db, "odeme", amount);
  const fileId = raw.evidence ? await storeFile(db, actor.userId, { ...raw.evidence, purpose: "odeme_belgesi" }) : null;
  const r = await one<{ id: string }>(
    db,
    `insert into payouts (withdrawal_request_id, cash_custody_account_id, amount, value_date, bank_reference, evidence_file_id, note, created_by, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
    [withdrawalId, cashAccountId, toDb(amount), raw.valueDate, bankRef || null, fileId, note || null, actor.userId, now()],
  );
  await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "odeme_girildi", entityType: "payout", entityId: r.id, newValue: { withdrawal_id: withdrawalId, amount: toDb(amount), value_date: raw.valueDate, evidence_file_id: fileId } });
  await notifyHolders(db, "islem_dogrulama", { kind: "odeme", title: "Onay bekleyen üye ödemesi", body: `${formatTl(amount)} TL. İkinci onay gerekiyor.` }, actor.userId);
  return r.id;
}

export async function approvePayout(actor: Actor, payoutId: string): Promise<void> {
  await withTx(async (db) => {
    await requireCapability(db, actor, "islem_dogrulama");
    await requireStepUp(db, actor);
    await approvePayoutIn(db, actor, payoutId);
  });
}

/** Ödemenin onayı ve deftere işlenmesi (çağıran yetkiyi denetlemiş olmalı). */
export async function approvePayoutIn(db: Db, actor: Actor, payoutId: string): Promise<{ remaining: Dec }> {
  await lockFinance(db);
  const p = await maybeOne<{ id: string; withdrawal_request_id: string; cash_custody_account_id: string; amount: string; value_date: string; created_by: string; member_id: string; member_user_id: string; kind: string }>(
    db,
    `select p.id, p.withdrawal_request_id, p.cash_custody_account_id, p.amount::text, p.value_date, p.created_by, w.member_id, m.user_id as member_user_id, w.kind
       from payouts p join withdrawal_requests w on w.id = p.withdrawal_request_id join members m on m.id = w.member_id
      where p.id = $1 and p.status = 'onay_bekliyor' for update of p`,
    [payoutId],
  );
  if (!p) throw new KafError("bulunamadi", "Onay bekleyen ödeme bulunamadı.");
  if ((p.created_by === actor.userId) && !(await tekKullanici(db))) throw new KafError("kendi_islemi", "Kendi girdiğiniz ödemeyi onaylayamazsınız.");
  if ((p.member_user_id === actor.userId) && !(await tekKullanici(db))) throw new KafError("kendi_islemi", "Kendinize yapılan ödemeyi onaylayamazsınız.");
  const amount = new D(p.amount);
  await enforceLimit(db, "odeme", amount);
  if (amount.gt(await payoutRemaining(db, p.withdrawal_request_id, false))) throw new KafError("tutar", "Ödeme, kalan borcu aşıyor.");
  const cash = await ledgerAccountOfCustody(db, p.cash_custody_account_id);
  const min = await accountMinBalanceFrom(db, cash.id, p.value_date);
  if (min.lt(amount)) throw new KafError("bakiye", `TL hesabında yeterli bakiye yok (gereken ${formatTl(amount)} TL, kullanılabilir ${formatTl(min)} TL). Önce varlık satışı gerekebilir.`);
  await requireConsentIfDelegate(db, actor, consentKeys.approval("payout", p.id));
  await db.query(
    "insert into approvals (subject_type, subject_id, subject_created_by, approver_id, decision, decided_at) values ('payout', $1, $2, $3, 'onay', $4)",
    [p.id, p.created_by, actor.userId, now()],
  );
  const entry = await postEntry(db, {
    valueDate: p.value_date, kind: "odeme", description: "Üyeye ödeme", sourceType: "payout", sourceId: p.id, createdBy: actor.userId,
    lines: [
      { accountId: await systemAccountId(db, "2101"), quantity: amount, tl: amount },
      { accountId: cash.id, quantity: amount.negated(), tl: amount.negated() },
    ],
  });
  await db.query("update payouts set status = 'uygulandi', journal_entry_id = $2, decided_at = $3 where id = $1", [p.id, entry.id, now()]);
  const left = await payoutRemaining(db, p.withdrawal_request_id, false);
  if (left.isZero()) {
    await db.query("update withdrawal_requests set status = 'odendi', paid_at = $2 where id = $1", [p.withdrawal_request_id, now()]);
    if (p.kind === "tam") await changeMemberStatus(db, p.member_id, "ayrildi", actor.userId, "Tam çekim ödemesi tamamlandı; üyelikten ayrıldı");
  }
  await audit(db, {
    actorUserId: actor.userId, actorIp: actor.ip, action: "odeme_onaylandi", entityType: "payout", entityId: p.id,
    newValue: { amount: p.amount, journal_entry_no: entry.entryNo, remaining: toDb(left) },
  });
  await notify(db, p.member_user_id, { kind: "odeme", title: "Ödemeniz yapıldı", body: `${formatTl(amount)} TL hesabınıza gönderildi.${left.gt(0) ? ` Kalan: ${formatTl(left)} TL.` : ""}`, email: true });
  return { remaining: left };
}

export async function rejectPayout(actor: Actor, payoutId: string, rawReason: string): Promise<void> {
  const reason = z.string().trim().min(3, "Ret gerekçesi yazın.").max(500).parse(rawReason);
  await withTx(async (db) => {
    await requireCapability(db, actor, "islem_dogrulama");
    const p = await maybeOne<{ id: string; created_by: string }>(db, "select id, created_by from payouts where id = $1 and status = 'onay_bekliyor' for update", [payoutId]);
    if (!p) throw new KafError("bulunamadi", "Onay bekleyen ödeme bulunamadı.");
    if ((p.created_by === actor.userId) && !(await tekKullanici(db))) throw new KafError("kendi_islemi", "Kendi ödemenizi reddedemezsiniz; iptal edebilirsiniz.");
    await db.query(
      "insert into approvals (subject_type, subject_id, subject_created_by, approver_id, decision, reason, decided_at) values ('payout', $1, $2, $3, 'red', $4, $5)",
      [p.id, p.created_by, actor.userId, reason, now()],
    );
    await db.query("update payouts set status = 'reddedildi', decided_at = $2 where id = $1", [p.id, now()]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "odeme_reddedildi", entityType: "payout", entityId: p.id, reason });
  });
}

export async function cancelPayout(actor: Actor, payoutId: string): Promise<void> {
  await withTx(async (db) => {
    const p = await maybeOne<{ id: string; created_by: string }>(db, "select id, created_by from payouts where id = $1 and status = 'onay_bekliyor' for update", [payoutId]);
    if (!p || p.created_by !== actor.userId) throw new KafError("bulunamadi", "İptal edilebilecek ödeme bulunamadı.");
    await db.query("update payouts set status = 'iptal', decided_at = $2 where id = $1", [p.id, now()]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "odeme_iptal", entityType: "payout", entityId: p.id });
  });
}

// ---------------------------------------------------------------- Varlık satış planı

/** Nakit, ödenecek tutarlara yetmiyorsa planlanan satış. Gerçekleşen satış, çift onaylı alım-satım kaydına bağlanır. */
export async function createSalePlan(
  actor: Actor,
  raw: { withdrawalId?: string | null; custodyAccountId: string; physicalTypeId?: string | null; quantity: string; note?: string },
): Promise<string> {
  const custodyAccountId = z.string().uuid("Hesap seçin.").parse(raw.custodyAccountId);
  const quantity = parseAmount(raw.quantity, 4, "Miktar");
  const note = z.string().trim().max(1000).optional().parse(raw.note);
  return withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    const acc = await maybeOne<{ asset_type: string }>(db, "select asset_type from custody_accounts where id = $1 and closed_at is null and asset_type <> 'TRY'", [custodyAccountId]);
    if (!acc) throw new KafError("hesap", "Satılacak varlığın hesabını seçin.");
    if ((acc.asset_type === "XAU_FIZIKI") !== Boolean(raw.physicalTypeId)) throw new KafError("tur", "Fiziki altın hesabında tür seçilmeli (yalnızca orada).");
    const r = await one<{ id: string }>(
      db,
      `insert into asset_sale_plans (withdrawal_request_id, custody_account_id, physical_gold_type_id, planned_quantity, note, created_by, created_at)
       values ($1, $2, $3, $4, $5, $6, $7) returning id`,
      [raw.withdrawalId || null, custodyAccountId, raw.physicalTypeId || null, toDb(quantity), note || null, actor.userId, now()],
    );
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "satis_plani_olusturuldu", entityType: "asset_sale_plan", entityId: r.id, newValue: { quantity: toDb(quantity), withdrawal_id: raw.withdrawalId || null } });
    return r.id;
  });
}

export async function closeSalePlan(actor: Actor, planId: string, raw: { tradeId?: string | null; cancel?: boolean }): Promise<void> {
  await withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    const p = await maybeOne<{ id: string; custody_account_id: string }>(db, "select id, custody_account_id from asset_sale_plans where id = $1 and status = 'planlandi' for update", [planId]);
    if (!p) throw new KafError("bulunamadi", "Açık satış planı bulunamadı.");
    if (raw.cancel) {
      await db.query("update asset_sale_plans set status = 'iptal', closed_at = $2 where id = $1", [p.id, now()]);
    } else {
      const t = await maybeOne(db, "select 1 from trades where id = $1 and side = 'satim' and status = 'uygulandi' and asset_custody_account_id = $2", [raw.tradeId, p.custody_account_id]);
      if (!t) throw new KafError("islem", "Aynı hesaptan, onaylanmış bir satış seçin.");
      await db.query("update asset_sale_plans set status = 'gerceklesti', trade_id = $2, closed_at = $3 where id = $1", [p.id, raw.tradeId, now()]);
    }
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: raw.cancel ? "satis_plani_iptal" : "satis_plani_gerceklesti", entityType: "asset_sale_plan", entityId: p.id, newValue: { trade_id: raw.tradeId ?? null } });
  });
}

// ---------------------------------------------------------------- Listeler

export interface WithdrawalRow {
  id: string;
  member_id: string;
  member_name: string;
  kind: "kismi" | "tam";
  requested_amount: string | null;
  status: string;
  created_at: Date;
  nav_date: string | null;
  approved_by_name: string | null;
  decision_reason: string | null;
  units_redeemed: string | null;
  amount_tl: string | null;
  paid: string;
  pending_paid: string;
}

/** Bütün üyeler bütün çekimleri görür (şeffaflık). */
export async function listWithdrawals(actor: Actor): Promise<WithdrawalRow[]> {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    return many<WithdrawalRow>(
      db,
      `select w.id, w.member_id, u.full_name as member_name, w.kind, w.requested_amount::text, w.status, w.created_at, w.nav_date,
              au.full_name as approved_by_name, w.decision_reason, w.units_redeemed::text, w.amount_tl::text,
              coalesce((select sum(amount) from payouts p where p.withdrawal_request_id = w.id and p.status = 'uygulandi'), 0)::text as paid,
              coalesce((select sum(amount) from payouts p where p.withdrawal_request_id = w.id and p.status = 'onay_bekliyor'), 0)::text as pending_paid
         from withdrawal_requests w join members m on m.id = w.member_id join users u on u.id = m.user_id
         left join users au on au.id = w.approved_by
        order by w.created_at desc limit 300`,
    );
  });
}

export async function listPayouts(actor: Actor) {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    return many<{ id: string; withdrawal_request_id: string; member_name: string; amount: string; value_date: string; bank_reference: string | null; status: string; created_by: string; created_by_name: string; evidence_file_id: string | null; approver_name: string | null; decision_reason: string | null; member_user_id: string }>(
      db,
      `select p.id, p.withdrawal_request_id, u.full_name as member_name, p.amount::text, p.value_date, p.bank_reference, p.status, p.created_by,
              cu.full_name as created_by_name, p.evidence_file_id, au.full_name as approver_name, ap.reason as decision_reason, m.user_id as member_user_id
         from payouts p join withdrawal_requests w on w.id = p.withdrawal_request_id join members m on m.id = w.member_id join users u on u.id = m.user_id
         join users cu on cu.id = p.created_by
         left join approvals ap on ap.subject_type = 'payout' and ap.subject_id = p.id left join users au on au.id = ap.approver_id
        order by p.created_at desc limit 300`,
    );
  });
}

export async function listSalePlans(actor: Actor) {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    return many<{ id: string; account_name: string; type_name: string | null; planned_quantity: string; note: string | null; status: string; created_at: Date }>(
      db,
      `select s.id, a.name as account_name, t.name as type_name, s.planned_quantity::text, s.note, s.status, s.created_at
         from asset_sale_plans s join custody_accounts a on a.id = s.custody_account_id left join physical_gold_types t on t.id = s.physical_gold_type_id
        order by s.created_at desc limit 100`,
    );
  });
}

/** Nakit durumu: ödenecek toplam borç ve TL hesaplarının toplamı (satış planı ihtiyacını göstermek için). */
export async function cashPosition(actor: Actor): Promise<{ payable: Dec; cash: Dec; shortfall: Dec }> {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    const r = await one<{ payable: string; cash: string }>(
      db,
      `select coalesce((select -sum(l.quantity) from journal_lines l join ledger_accounts a on a.id = l.account_id where a.code = '2101'), 0)::text as payable,
              coalesce((select sum(l.quantity) from journal_lines l join ledger_accounts a on a.id = l.account_id
                         where a.asset_type = 'TRY' and a.kind = 'varlik'), 0)::text as cash`,
    );
    const payable = new D(r.payable);
    const cash = new D(r.cash);
    return { payable, cash, shortfall: payable.gt(cash) ? payable.minus(cash) : ZERO };
  });
}
