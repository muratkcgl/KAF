import { tekKullanici } from "../desktop/mode";
import { randomInt } from "node:crypto";
import { z } from "zod";
import { audit } from "../audit";
import { requireStepUp } from "../auth/session";
import { hasCapability, loadAuthority, requireActiveMember, requireCapability, type PermissionCode } from "../authz/roles";
import { now } from "../clock";
import { many, maybeOne, one, withDb, withTx, type Db } from "../db";
import { KafError, YetkiHatasi } from "../errors";
import { notify } from "../notify";
import type { Actor } from "../actor";
import { requireOwnershipForInflow } from "./accounts";
import { dayHasEnded, isIsoDate, todayIstanbul } from "./dates";
import { storeFile } from "./files";
import { linkStatementLine, openTanimsizLines, tanimsizLineFor } from "./statements";
import { ledgerAccountOfCustody, lockFinance, postEntry, requireOpenPeriod, systemAccountId } from "./ledger";
import { D, formatTl, parseAmount, toDb, type Dec } from "./money";
import { freezeNav } from "./nav";
import { unitsForContribution } from "./units";

const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export function referenceCode(): string {
  let s = "";
  for (let i = 0; i < 8; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return `KAF-${s.slice(0, 4)}-${s.slice(4)}`;
}

/** Bir görev yetkisine sahip herkese (ana yönetici dahil) bildirim. */
export async function notifyHolders(db: Db, permission: PermissionCode, n: { kind: string; title: string; body: string }, exceptUserId?: string) {
  const users = await many<{ user_id: string }>(
    db,
    `select distinct m.user_id from members m join member_roles r on r.member_id = m.id and r.valid_to is null
       join users u on u.id = m.user_id
      where m.status = 'aktif' and u.status = 'aktif' and (r.role = 'ana_yonetici' or (r.role = 'yardimci_yonetici' and exists (
        select 1 from member_permissions p where p.member_id = m.id and p.permission_code = $1 and p.revoked_at is null
           and (p.valid_until is null or p.valid_until > $2))))`,
    [permission, now()],
  );
  for (const u of users) if (u.user_id !== exceptUserId) await notify(db, u.user_id, n);
}

/** Belirli bir anda geçerli katkı alt sınırı. */
export async function minContributionAt(db: Db, at: Date): Promise<Dec> {
  const r = await maybeOne<{ m: string }>(
    db,
    "select min_amount::text as m from contribution_limits where valid_from <= $1 order by valid_from desc limit 1",
    [at],
  );
  return new D(r?.m ?? "0.01");
}

export async function currentMinContribution(): Promise<Dec> {
  return withDb((db) => minContributionAt(db, now()));
}

export async function contributionLimitHistory(actor: Actor) {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    return many<{ min_amount: string; valid_from: Date; set_by_name: string | null; reason: string }>(
      db,
      `select l.min_amount::text, l.valid_from, u.full_name as set_by_name, l.reason
         from contribution_limits l left join users u on u.id = l.set_by order by l.valid_from desc`,
    );
  });
}

/** Ana yönetici alt sınırı değiştirir; yeni sınır bundan sonraki bildirimlere uygulanır. */
export async function setMinContribution(actor: Actor, rawAmount: string, rawReason: string): Promise<void> {
  const amount = parseAmount(rawAmount, 2, "Alt sınır");
  const reason = z.string().trim().min(3, "Gerekçe yazın.").max(500).parse(rawReason);
  await withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    await requireStepUp(db, actor);
    const at = now();
    const old = await minContributionAt(db, at);
    await db.query("insert into contribution_limits (min_amount, valid_from, set_by, reason) values ($1, $2, $3, $4)", [toDb(amount), at, actor.userId, reason]);
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: "katki_alt_siniri_degisti", entityType: "contribution_limit", entityId: "min_katki",
      oldValue: { min_amount: toDb(old) }, newValue: { min_amount: toDb(amount) }, reason,
    });
  });
}

export async function createDepositNotice(
  actor: Actor,
  raw: { custodyAccountId: string; amount: string; date: string; note?: string; receipt?: { data: Buffer; originalName: string } | null },
): Promise<{ id: string; referenceCode: string }> {
  const custodyAccountId = z.string().uuid("Hesap seçin.").parse(raw.custodyAccountId);
  const amount = parseAmount(raw.amount, 2, "Tutar");
  if (!isIsoDate(raw.date)) throw new KafError("tarih", "Tarih geçersiz.");
  if (raw.date > todayIstanbul()) throw new KafError("tarih", "İleri tarihli bildirim yapılamaz.");
  const note = z.string().trim().max(1000).optional().parse(raw.note);
  return withTx(async (db) => {
    await requireActiveMember(db, actor);
    const m = await one<{ status: string }>(db, "select status from members where id = $1", [actor.memberId]);
    if (m.status !== "aktif") throw new YetkiHatasi("Yalnızca aktif üyeler para yatırma bildirimi yapabilir.");
    const min = await minContributionAt(db, now());
    if (amount.lt(min)) throw new KafError("alt_sinir", `Katkı en az ${formatTl(min)} TL olmalı.`);
    const acc = await maybeOne(db, "select 1 from custody_accounts where id = $1 and asset_type = 'TRY' and closed_at is null", [custodyAccountId]);
    if (!acc) throw new KafError("hesap", "Para yatırılabilecek açık bir TL hesabı seçin.");
    const fileId = raw.receipt ? await storeFile(db, actor.userId, { ...raw.receipt, purpose: "dekont" }) : null;
    let code = referenceCode();
    while (await maybeOne(db, "select 1 from deposit_notices where reference_code = $1", [code])) code = referenceCode();
    const r = await one<{ id: string }>(
      db,
      `insert into deposit_notices (member_id, reference_code, custody_account_id, declared_amount, declared_date, note, receipt_file_id, created_by, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
      [actor.memberId, code, custodyAccountId, toDb(amount), raw.date, note || null, fileId, actor.userId, now()],
    );
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: "para_yatirma_bildirildi", entityType: "deposit_notice", entityId: r.id,
      newValue: { reference_code: code, amount: toDb(amount), date: raw.date, custody_account_id: custodyAccountId, receipt_file_id: fileId },
    });
    await notifyHolders(db, "odeme_kontrolu", {
      kind: "para_yatirma",
      title: "Yeni para yatırma bildirimi",
      body: `${formatTl(amount)} TL, referans ${code}. Banka hareketini kontrol edip onaylayın.`,
    }, actor.userId);
    return { id: r.id, referenceCode: code };
  });
}

async function ownNotice(db: Db, actor: Actor, id: string) {
  const n = await maybeOne<{ id: string; status: string; receipt_file_id: string | null }>(
    db,
    "select id, status, receipt_file_id from deposit_notices where id = $1 and member_id = $2 for update",
    [id, actor.memberId],
  );
  if (!n) throw new KafError("bulunamadi", "Bildirim bulunamadı.");
  return n;
}

export async function attachReceipt(actor: Actor, noticeId: string, receipt: { data: Buffer; originalName: string } | null): Promise<void> {
  if (!receipt) throw new KafError("dosya", "Dekont dosyası seçin.");
  await withTx(async (db) => {
    await requireActiveMember(db, actor);
    const n = await ownNotice(db, actor, noticeId);
    if (n.status !== "bildirildi") throw new KafError("durum", "Sonuçlanmış bildirime dekont eklenemez.");
    if (n.receipt_file_id) throw new KafError("durum", "Bu bildirime zaten dekont eklenmiş.");
    const fileId = await storeFile(db, actor.userId, { ...receipt, purpose: "dekont" });
    await db.query("update deposit_notices set receipt_file_id = $2 where id = $1", [n.id, fileId]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "dekont_yuklendi", entityType: "deposit_notice", entityId: n.id, newValue: { receipt_file_id: fileId } });
  });
}

export async function cancelDepositNotice(actor: Actor, noticeId: string): Promise<void> {
  await withTx(async (db) => {
    await requireActiveMember(db, actor);
    const n = await ownNotice(db, actor, noticeId);
    if (n.status !== "bildirildi") throw new KafError("durum", "Yalnızca bekleyen bildirim iptal edilebilir.");
    await db.query("update deposit_notices set status = 'iptal' where id = $1", [n.id]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "para_yatirma_iptal", entityType: "deposit_notice", entityId: n.id, oldValue: { status: "bildirildi" }, newValue: { status: "iptal" } });
  });
}

export type UnitizeOutcome = { status: "birime_donustu"; units: string; navDate: string } | { status: "bekliyor"; reason: string };

/**
 * Onaylanmış katkıyı birime dönüştürür: valör gününün resmi NAV'ı (yoksa hesaplanıp dondurulur),
 * defter kaydı, birim işlemi ve edinim kaydı tek veritabanı işleminde yazılır.
 */
export async function unitizeDeposit(db: Db, noticeId: string, userId: string): Promise<UnitizeOutcome> {
  await lockFinance(db);
  const n = await one<{ id: string; member_id: string; member_user_id: string; custody_account_id: string; reference_code: string; value_date: string; amount: string; status: string; statement_line_id: string | null }>(
    db,
    `select d.id, d.member_id, m.user_id as member_user_id, d.custody_account_id, d.reference_code, c.value_date, c.actual_amount::text as amount, d.status, c.statement_line_id
       from deposit_notices d join deposit_confirmations c on c.deposit_notice_id = d.id and c.decision = 'onay'
       join members m on m.id = d.member_id where d.id = $1 for update of d`,
    [noticeId],
  );
  if (n.status !== "onaylandi") throw new KafError("durum", "Bildirim birime dönüştürülmeye hazır değil.");
  if (!dayHasEnded(n.value_date)) return { status: "bekliyor", reason: `${n.value_date} günü bitince, o günün resmi NAV'ıyla birime dönüşecek.` };
  await db.query("savepoint nav_dene");
  let snap;
  try {
    snap = await freezeNav(db, n.value_date, userId);
    await db.query("release savepoint nav_dene");
  } catch (e) {
    await db.query("rollback to savepoint nav_dene");
    if (e instanceof KafError) return { status: "bekliyor", reason: e.message };
    throw e;
  }
  const amount = new D(n.amount);
  const { units, remainder } = unitsForContribution(amount, new D(snap.nav), new D(snap.units_outstanding));
  // Para ekstreden "tanımsız giriş" olarak zaten deftere yazıldıysa banka yerine 2001 kapatılır.
  const debit = n.statement_line_id ? await systemAccountId(db, "2001") : (await ledgerAccountOfCustody(db, n.custody_account_id)).id;
  const entry = await postEntry(db, {
    valueDate: n.value_date,
    kind: "katki",
    description: `Üye katkısı, referans ${n.reference_code}`,
    sourceType: "deposit_notice",
    sourceId: n.id,
    createdBy: userId,
    lines: [
      { accountId: debit, quantity: amount, tl: amount },
      { accountId: await systemAccountId(db, "3001"), quantity: amount.negated(), tl: amount.negated() },
    ],
  });
  const ut = await one<{ id: string }>(
    db,
    `insert into unit_transactions (member_id, effective_date, units_delta, nav_snapshot_id, journal_entry_id, kind, created_at)
     values ($1, $2, $3, $4, $5, 'ihrac', $6) returning id`,
    [n.member_id, n.value_date, toDb(units), snap.id, entry.id, now()],
  );
  await db.query(
    `insert into unit_lots (member_id, deposit_notice_id, unit_transaction_id, acquired_date, amount_tl, units, nav_snapshot_id, rounding_remainder_tl, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [n.member_id, n.id, ut.id, n.value_date, toDb(amount), toDb(units), snap.id, toDb(remainder.toDecimalPlaces(18, D.ROUND_FLOOR)), now()],
  );
  await db.query("update deposit_notices set status = 'birime_donustu' where id = $1", [n.id]);
  await audit(db, {
    actorUserId: userId, actorIp: null, action: "birim_ihrac_edildi", entityType: "deposit_notice", entityId: n.id,
    newValue: { units: toDb(units), amount: toDb(amount), nav_date: n.value_date, nav: snap.nav, units_outstanding_before: snap.units_outstanding, journal_entry_no: entry.entryNo },
  });
  await notify(db, n.member_user_id, {
    kind: "birim",
    title: "Katkınız birime dönüştü",
    body: `${formatTl(amount)} TL katkınız ${n.value_date} tarihli NAV ile ${units.toDecimalPlaces(6, D.ROUND_FLOOR).toFixed(6)} birime dönüştü.`,
    email: true,
  });
  return { status: "birime_donustu", units: units.toFixed(), navDate: n.value_date };
}

/**
 * Onaylanan katkı, ekstrede "tanımsız giriş" olarak duran bir satıra bağlanmalı mı?
 * - Satır seçildiyse: hesap, tutar ve valör tarihi aynı olmalı.
 * - "yok" seçildiyse: bağlanmaz (aynı tutarda başka biri para göndermiş olabilir).
 * - Seçilmediyse: aynı gün tek aday varsa ona bağlanır; ±3 gün içinde aday varsa seçim istenir.
 *   Bu, aynı paranın hem tanımsız giriş hem katkı olarak iki kez sayılmasını önler.
 */
async function statementLineForConfirmation(db: Db, custodyAccountId: string, amount: Dec, valueDate: string, chosen: string | null): Promise<string | null> {
  if (chosen === "yok") return null;
  if (chosen) {
    const l = await tanimsizLineFor(db, z.string().uuid("Ekstre satırı geçersiz.").parse(chosen));
    if (l.custody_account_id !== custodyAccountId || !new D(l.amount).eq(amount) || l.value_date !== valueDate) {
      throw new KafError("ekstre", "Seçilen ekstre satırının hesabı, tutarı ve valör tarihi onayla aynı olmalı.");
    }
    return l.id;
  }
  const open = await openTanimsizLines(db, custodyAccountId, amount, valueDate);
  if (open.length === 0) return null;
  if (open.length === 1 && open[0]!.value_date === valueDate) return (await tanimsizLineFor(db, open[0]!.id)).id;
  throw new KafError("ekstre_secimi", "Ekstrede bu tutarda tanımlanmamış gelen para var. Onaylarken bu paranın hangi ekstre satırı olduğunu seçin (ya da hiçbirine ait değilse \"yok\" seçin).");
}

export async function confirmDeposit(
  actor: Actor,
  noticeId: string,
  raw: { valueDate: string; actualAmount: string; bankReference?: string; statementLineId?: string | null },
): Promise<UnitizeOutcome> {
  if (!isIsoDate(raw.valueDate)) throw new KafError("tarih", "Paranın bankaya geçtiği tarihi girin.");
  if (raw.valueDate > todayIstanbul()) throw new KafError("tarih", "Valör tarihi gelecekte olamaz.");
  const amount = parseAmount(raw.actualAmount, 2, "Bankaya geçen tutar");
  const bankRef = z.string().trim().max(120).optional().parse(raw.bankReference);
  return withTx((db) => confirmDepositIn(db, actor, noticeId, { valueDate: raw.valueDate, amount, bankRef, statementLineId: raw.statementLineId ?? null }));
}

/** Bildirimi onaylar ve birime çevirir; çağıranın veritabanı işlemi içinde çalışır. */
export async function confirmDepositIn(
  db: Db,
  actor: Actor,
  noticeId: string,
  raw: { valueDate: string; amount: Dec; bankRef?: string; statementLineId: string | null },
): Promise<UnitizeOutcome> {
  const { amount, bankRef } = raw;
  {
    await requireCapability(db, actor, "odeme_kontrolu");
    await requireStepUp(db, actor);
    await lockFinance(db);
    const n = await maybeOne<{ id: string; status: string; member_user_id: string; created_by: string; custody_account_id: string; declared_amount: string; created_at: Date }>(
      db,
      `select d.id, d.status, m.user_id as member_user_id, d.created_by, d.custody_account_id, d.declared_amount::text, d.created_at
         from deposit_notices d join members m on m.id = d.member_id where d.id = $1 for update of d`,
      [noticeId],
    );
    if (!n || n.status !== "bildirildi") throw new KafError("bulunamadi", "Onay bekleyen bildirim bulunamadı.");
    if ((n.member_user_id === actor.userId || n.created_by === actor.userId) && !(await tekKullanici(db))) throw new KafError("kendi_islemi", "Kendi para yatırma bildiriminizi onaylayamazsınız.");
    await requireOpenPeriod(db, raw.valueDate);
    await requireOwnershipForInflow(db, n.custody_account_id);
    const min = await minContributionAt(db, n.created_at);
    if (amount.lt(min)) {
      throw new KafError("alt_sinir", `Bankaya geçen tutar, bildirim anındaki ${formatTl(min)} TL alt sınırın altında. Birime çevrilemez; gerekçe yazarak reddedin (iade para çekme modülünde yapılır).`);
    }
    const lineId = await statementLineForConfirmation(db, n.custody_account_id, amount, raw.valueDate, raw.statementLineId);
    await db.query(
      `insert into deposit_confirmations (deposit_notice_id, decision, value_date, actual_amount, bank_reference, decided_by, decided_at, statement_line_id)
       values ($1, 'onay', $2, $3, $4, $5, $6, $7)`,
      [n.id, raw.valueDate, toDb(amount), bankRef || null, actor.userId, now(), lineId],
    );
    if (lineId) await linkStatementLine(db, lineId, "deposit_notice", n.id, actor.userId, "Para yatırma bildirimi onaylandı", { consumedTanimsiz: true });
    await db.query("update deposit_notices set status = 'onaylandi' where id = $1", [n.id]);
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: "para_yatirma_onaylandi", entityType: "deposit_notice", entityId: n.id,
      oldValue: { status: "bildirildi", declared_amount: n.declared_amount },
      newValue: { status: "onaylandi", value_date: raw.valueDate, actual_amount: toDb(amount), bank_reference: bankRef || null, statement_line_id: lineId },
    });
    await notify(db, n.member_user_id, { kind: "odeme", title: "Ödemeniz onaylandı", body: `${formatTl(amount)} TL, valör ${raw.valueDate}.`, email: true });
    return unitizeDeposit(db, n.id, actor.userId);
  }
}

export async function rejectDeposit(actor: Actor, noticeId: string, rawReason: string): Promise<void> {
  const reason = z.string().trim().min(3, "Ret gerekçesi yazın.").max(500).parse(rawReason);
  await withTx(async (db) => {
    await requireCapability(db, actor, "odeme_kontrolu");
    const n = await maybeOne<{ id: string; member_user_id: string; created_by: string }>(
      db,
      `select d.id, m.user_id as member_user_id, d.created_by from deposit_notices d join members m on m.id = d.member_id
        where d.id = $1 and d.status = 'bildirildi' for update of d`,
      [noticeId],
    );
    if (!n) throw new KafError("bulunamadi", "Onay bekleyen bildirim bulunamadı.");
    if ((n.member_user_id === actor.userId || n.created_by === actor.userId) && !(await tekKullanici(db))) throw new KafError("kendi_islemi", "Kendi bildiriminizi sonuçlandıramazsınız.");
    await db.query(
      "insert into deposit_confirmations (deposit_notice_id, decision, reason, decided_by, decided_at) values ($1, 'red', $2, $3, $4)",
      [n.id, reason, actor.userId, now()],
    );
    await db.query("update deposit_notices set status = 'reddedildi' where id = $1", [n.id]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "para_yatirma_reddedildi", entityType: "deposit_notice", entityId: n.id, oldValue: { status: "bildirildi" }, newValue: { status: "reddedildi" }, reason });
    await notify(db, n.member_user_id, { kind: "odeme", title: "Para yatırma bildiriminiz reddedildi", body: `Gerekçe: ${reason}`, email: true });
  });
}

/** Onaylanmış ama henüz birime dönüşmemiş katkıları valör sırasıyla dönüştürmeyi dener. */
export async function unitizePending(actor: Actor): Promise<{ done: number; waiting: { reference: string; reason: string }[] }> {
  return withTx(async (db) => {
    const a = await loadAuthority(db, actor.memberId);
    if (!hasCapability(a, "odeme_kontrolu") && !hasCapability(a, "fon_yonetimi")) throw new YetkiHatasi();
    await lockFinance(db);
    const pending = await many<{ id: string; reference_code: string }>(
      db,
      `select d.id, d.reference_code from deposit_notices d join deposit_confirmations c on c.deposit_notice_id = d.id
        where d.status = 'onaylandi' order by c.value_date, c.decided_at`,
    );
    let done = 0;
    const waiting: { reference: string; reason: string }[] = [];
    for (const p of pending) {
      const r = await unitizeDeposit(db, p.id, actor.userId);
      if (r.status === "birime_donustu") done += 1;
      else waiting.push({ reference: p.reference_code, reason: r.reason });
    }
    return { done, waiting };
  });
}

export interface DepositRow {
  id: string;
  reference_code: string;
  member_name: string;
  member_id: string;
  custody_account_id: string;
  account_name: string;
  declared_amount: string;
  declared_date: string;
  note: string | null;
  receipt_file_id: string | null;
  status: string;
  created_at: Date;
  value_date: string | null;
  actual_amount: string | null;
  decided_by_name: string | null;
  decision_reason: string | null;
  units: string | null;
}

const DEPOSIT_SELECT = `
  select d.id, d.reference_code, u.full_name as member_name, d.member_id, d.custody_account_id, c.name as account_name, d.declared_amount::text, d.declared_date,
         d.note, d.receipt_file_id, d.status, d.created_at, dc.value_date, dc.actual_amount::text, du.full_name as decided_by_name,
         dc.reason as decision_reason, ul.units::text
    from deposit_notices d
    join members m on m.id = d.member_id join users u on u.id = m.user_id
    join custody_accounts c on c.id = d.custody_account_id
    left join deposit_confirmations dc on dc.deposit_notice_id = d.id
    left join users du on du.id = dc.decided_by
    left join unit_lots ul on ul.deposit_notice_id = d.id`;

/** Bütün üyeler bütün katkıları görür (şeffaflık kuralı). */
export async function listDeposits(actor: Actor, opts: { mine?: boolean; status?: string } = {}): Promise<DepositRow[]> {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    return many<DepositRow>(
      db,
      `${DEPOSIT_SELECT} where ($1::uuid is null or d.member_id = $1) and ($2::text is null or d.status = $2) order by d.created_at desc limit 300`,
      [opts.mine ? actor.memberId : null, opts.status ?? null],
    );
  });
}
