import { randomBytes } from "node:crypto";
import { z } from "zod";
import { audit } from "../audit";
import { requireCapability } from "../authz/roles";
import { now } from "../clock";
import { SECURITY } from "../config";
import { randomToken, sha256 } from "../crypto";
import { many, maybeOne, one, withDb, withTx, type Db } from "../db";
import { KafError } from "../errors";
import { checkPasswordPolicy, hashPassword, verifyPassword, burnPasswordCheck } from "../password";
import type { Actor, RequestMeta } from "../actor";
import { recordLoginEvent } from "../auth/events";
import { activeLockUntil, lockMessage, maybeLock, serializeOn } from "../auth/lockout";
import { confirmDepositIn, minContributionAt, referenceCode, type UnitizeOutcome } from "../finance/deposits";
import { decidePrice, enterValuationPrice } from "../finance/prices";
import { approveTrade, createTrade } from "../finance/trades";
import { isIsoDate, todayIstanbul } from "../finance/dates";
import { D, formatTl, parseAmount, toDb } from "../finance/money";
import { storeFile } from "../finance/files";
import { accountQuantity, ledgerAccountOfCustody } from "../finance/ledger";
import { closePeriod, submitMonthlyReport } from "../reports/closing";
import { tekKullanici } from "./mode";

/**
 * Masaüstü (tek kullanıcı) biçiminin işlemleri. Hepsi mevcut finans kurallarını kullanır; yalnızca "ikinci kişi"
 * adımı aynı kullanıcıyla, aynı işlem içinde tamamlanır. Her adım yine denetim kaydına düşer.
 */

/** Programdaki tek kullanıcının (fon yöneticisi) iç e-posta adresi; giriş yalnızca şifreyle yapılır. */
export const OPERATOR_EMAIL = "yonetici@kaf.yerel";
/** Programa girmeyen üyelerin hesabı: giriş yapılamaz (şifre özeti hiçbir şifreyle eşleşmez). */
const NO_LOGIN_HASH = "!giris-yok";

async function requireDesktop(db: Db): Promise<void> {
  if (!(await tekKullanici(db))) throw new KafError("mod", "Bu işlem yalnızca masaüstü programında kullanılır.");
}

export async function desktopStatus(): Promise<{ desktop: boolean; setupDone: boolean }> {
  return withDb(async (db) => {
    const desktop = await tekKullanici(db);
    const op = await maybeOne(db, "select 1 from member_roles where role = 'ana_yonetici' and valid_to is null");
    return { desktop, setupDone: op !== null };
  });
}

/** İlk açılış: fon yöneticisinin hesabını oluşturur. Yalnızca bir kez, hiç yönetici yokken çalışır. */
export async function setupOperator(raw: { fullName: string; password: string; passwordConfirm: string }): Promise<void> {
  const fullName = z.string().trim().min(2, "Adınızı ve soyadınızı yazın.").max(120).parse(raw.fullName);
  if (raw.password !== raw.passwordConfirm) throw new KafError("sifre", "Şifreler aynı değil.");
  const policy = checkPasswordPolicy(raw.password, { fullName });
  if (policy) throw new KafError("sifre", policy);
  const hash = await hashPassword(raw.password);
  await withTx(async (db) => {
    await requireDesktop(db);
    await db.query("lock table member_roles in exclusive mode");
    if (await maybeOne(db, "select 1 from member_roles where role = 'ana_yonetici'")) {
      throw new KafError("kurulu", "Program zaten kurulmuş.");
    }
    const at = now();
    const u = await one<{ id: string }>(
      db,
      `insert into users (full_name, email, password_hash, password_changed_at, status, created_at)
       values ($1, $2, $3, $4, 'aktif', $4) returning id`,
      [fullName, OPERATOR_EMAIL, hash, at],
    );
    const m = await one<{ id: string }>(db, "insert into members (user_id, status, joined_at, created_at) values ($1, 'aktif', $2, $2) returning id", [u.id, at]);
    await db.query("insert into member_status_history (member_id, from_status, to_status, changed_at, reason) values ($1, null, 'aktif', $2, $3)", [m.id, at, "Programın ilk kurulumu"]);
    await db.query("insert into member_roles (member_id, role, valid_from, reason) values ($1, 'ana_yonetici', $2, $3)", [m.id, at, "Programın ilk kurulumu"]);
    await audit(db, { actorUserId: u.id, actorIp: null, action: "masaustu_kuruldu", entityType: "user", entityId: u.id, newValue: { full_name: fullName } });
  });
}

/** Tek adımda şifreyle giriş. Hatalı denemeler kilit kuralına (5 denemede artan süreli kilit) tabidir. */
export async function desktopLogin(password: string, meta: RequestMeta): Promise<{ ok: true; sessionToken: string } | { ok: false; message: string }> {
  return withTx(async (db) => {
    await requireDesktop(db);
    const user = await maybeOne<{ id: string; password_hash: string }>(
      db,
      `select u.id, u.password_hash from users u join members m on m.user_id = u.id
         join member_roles r on r.member_id = m.id and r.role = 'ana_yonetici' and r.valid_to is null
        where u.status = 'aktif' limit 1`,
    );
    if (!user) {
      await burnPasswordCheck(password);
      return { ok: false, message: "Program henüz kurulmadı." };
    }
    await serializeOn(db, "hesap", user.id);
    const lock = await activeLockUntil(db, "hesap", user.id);
    if (lock) {
      await burnPasswordCheck(password);
      await recordLoginEvent(db, { type: "kilitli_deneme", userId: user.id, email: OPERATOR_EMAIL, meta });
      return { ok: false, message: lockMessage(lock) };
    }
    if (!(await verifyPassword(user.password_hash, password))) {
      await recordLoginEvent(db, { type: "sifre_hatali", userId: user.id, email: OPERATOR_EMAIL, meta });
      const until = await maybeLock(db, "hesap", user.id, meta, user.id);
      return { ok: false, message: until ? lockMessage(until) : "Şifre hatalı." };
    }
    const token = randomToken();
    const at = now();
    const s = await one<{ id: string }>(
      db,
      `insert into sessions (user_id, token_hash, stage, created_at, last_seen_at, expires_at, ip, user_agent)
       values ($1, $2, 'tam', $3, $3, $4, $5, $6) returning id`,
      [user.id, sha256(token), at, new Date(at.getTime() + SECURITY.absoluteSessionHours * 3600_000), meta.ip, meta.userAgent],
    );
    await recordLoginEvent(db, { type: "masaustu_giris", userId: user.id, email: OPERATOR_EMAIL, meta, sessionId: s.id });
    return { ok: true, sessionToken: token };
  });
}

/** Fon yöneticisinin şifresini değiştirir (eski şifre gerekir). */
export async function changeOperatorPassword(actor: Actor, raw: { current: string; next: string; confirm: string }): Promise<void> {
  if (raw.next !== raw.confirm) throw new KafError("sifre", "Yeni şifreler aynı değil.");
  await withTx(async (db) => {
    await requireDesktop(db);
    const u = await one<{ password_hash: string; full_name: string }>(db, "select password_hash, full_name from users where id = $1 for update", [actor.userId]);
    if (!(await verifyPassword(u.password_hash, raw.current))) throw new KafError("sifre", "Mevcut şifre hatalı.");
    const policy = checkPasswordPolicy(raw.next, { fullName: u.full_name });
    if (policy) throw new KafError("sifre", policy);
    await db.query("update users set password_hash = $2, password_changed_at = $3 where id = $1", [actor.userId, await hashPassword(raw.next), now()]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "sifre_degisti", entityType: "user", entityId: actor.userId });
  });
}

// ---------------------------------------------------------------------------- Üyeler

export interface DesktopMember {
  memberId: string;
  fullName: string;
  phone: string | null;
  status: string;
  joinedAt: Date;
  isOperator: boolean;
}

export async function listDesktopMembers(actor: Actor): Promise<DesktopMember[]> {
  return withDb(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    const rows = await many<{ id: string; full_name: string; phone: string | null; status: string; joined_at: Date; op: boolean }>(
      db,
      `select m.id, u.full_name, u.phone, m.status::text, m.joined_at,
              exists (select 1 from member_roles r where r.member_id = m.id and r.role = 'ana_yonetici' and r.valid_to is null) as op
         from members m join users u on u.id = m.user_id order by u.full_name`,
    );
    rows.sort((a, b) => a.full_name.localeCompare(b.full_name, "tr"));
    return rows.map((r) => ({ memberId: r.id, fullName: r.full_name, phone: r.phone, status: r.status, joinedAt: r.joined_at, isOperator: r.op }));
  });
}

/** Programa girmeyen bir üye ekler (yalnızca ad ve isteğe bağlı telefon). */
export async function addMember(actor: Actor, raw: { fullName: string; phone?: string }): Promise<string> {
  const fullName = z.string().trim().min(2, "Üyenin adını ve soyadını yazın.").max(120).parse(raw.fullName);
  const phone = z.string().trim().max(32).optional().parse(raw.phone) || null;
  return withTx(async (db) => {
    await requireDesktop(db);
    await requireCapability(db, actor, "uye_yonetimi");
    const same = await maybeOne(db, "select 1 from users u join members m on m.user_id = u.id where lower(u.full_name) = lower($1) and m.status <> 'ayrildi'", [fullName]);
    if (same) throw new KafError("ayni_ad", "Bu adla bir üye zaten var. Ayırt etmek için ikinci adı veya baba adını ekleyin.");
    const at = now();
    const email = `uye-${randomBytes(6).toString("hex")}@kaf.yerel`;
    const u = await one<{ id: string }>(
      db,
      `insert into users (full_name, email, phone, password_hash, password_changed_at, status, created_at, created_by)
       values ($1, $2, $3, $4, $5, 'aktif', $5, $6) returning id`,
      [fullName, email, phone, NO_LOGIN_HASH, at, actor.userId],
    );
    const m = await one<{ id: string }>(
      db, "insert into members (user_id, status, joined_at, created_at, created_by) values ($1, 'aktif', $2, $2, $3) returning id", [u.id, at, actor.userId],
    );
    await db.query("insert into member_status_history (member_id, from_status, to_status, changed_at, changed_by, reason) values ($1, null, 'aktif', $2, $3, $4)",
      [m.id, at, actor.userId, "Fon yöneticisi üye ekledi"]);
    await db.query("insert into member_roles (member_id, role, valid_from, assigned_by, reason) values ($1, 'uye', $2, $3, $4)",
      [m.id, at, actor.userId, "Fon yöneticisi üye ekledi"]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "uye_eklendi", entityType: "member", entityId: m.id, newValue: { full_name: fullName, phone } });
    return m.id;
  });
}

// ---------------------------------------------------------------------------- Para girişi

/**
 * Üyenin yatırdığı parayı kaydeder: bildirim + bankaya geçiş onayı + birime çevirme tek işlemde.
 * Birim, paranın bankaya geçtiği günün kesinleşmiş birim fiyatıyla verilir (fiyatı eksikse bekler; fiyat
 * girilince "Bekleyenleri işle" ile birime çevrilir).
 */
export async function recordDeposit(
  actor: Actor,
  raw: { memberId: string; custodyAccountId: string; amount: string; date: string; note?: string; receipt?: { data: Buffer; originalName: string } | null },
): Promise<{ referenceCode: string; outcome: UnitizeOutcome; message: string }> {
  const memberId = z.string().uuid("Üyeyi seçin.").parse(raw.memberId);
  const custodyAccountId = z.string().uuid("Hesabı seçin.").parse(raw.custodyAccountId);
  const amount = parseAmount(raw.amount, 2, "Tutar");
  if (!isIsoDate(raw.date)) throw new KafError("tarih", "Paranın hesaba geçtiği tarihi girin.");
  if (raw.date > todayIstanbul()) throw new KafError("tarih", "İleri tarihli para girişi yapılamaz.");
  const note = z.string().trim().max(1000).optional().parse(raw.note);
  return withTx(async (db) => {
    await requireDesktop(db);
    await requireCapability(db, actor, "odeme_kontrolu");
    const m = await maybeOne<{ status: string; full_name: string }>(db, "select m.status::text, u.full_name from members m join users u on u.id = m.user_id where m.id = $1", [memberId]);
    if (!m) throw new KafError("uye", "Üye bulunamadı.");
    if (m.status !== "aktif") throw new KafError("uye", "Yalnızca aktif üyeler için para girişi yapılır.");
    const min = await minContributionAt(db, now());
    if (amount.lt(min)) throw new KafError("alt_sinir", `Katkı en az ${formatTl(min)} TL olmalı.`);
    const acc = await maybeOne(db, "select 1 from custody_accounts where id = $1 and asset_type = 'TRY' and closed_at is null", [custodyAccountId]);
    if (!acc) throw new KafError("hesap", "Paranın yattığı açık bir TL hesabı seçin.");
    const fileId = raw.receipt ? await storeFile(db, actor.userId, { ...raw.receipt, purpose: "dekont" }) : null;
    let code = referenceCode();
    while (await maybeOne(db, "select 1 from deposit_notices where reference_code = $1", [code])) code = referenceCode();
    const r = await one<{ id: string }>(
      db,
      `insert into deposit_notices (member_id, reference_code, custody_account_id, declared_amount, declared_date, note, receipt_file_id, created_by, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
      [memberId, code, custodyAccountId, toDb(amount), raw.date, note || null, fileId, actor.userId, now()],
    );
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: "para_yatirma_bildirildi", entityType: "deposit_notice", entityId: r.id,
      newValue: { member_id: memberId, reference_code: code, amount: toDb(amount), date: raw.date, custody_account_id: custodyAccountId, receipt_file_id: fileId },
    });
    const outcome = await confirmDepositIn(db, actor, r.id, { valueDate: raw.date, amount, statementLineId: null });
    const message = outcome.status === "birime_donustu"
      ? `${m.full_name} için ${formatTl(amount)} TL kaydedildi ve ${outcome.units} birime çevrildi.`
      : `${m.full_name} için ${formatTl(amount)} TL kaydedildi. Birime çevrilmeyi bekliyor: ${outcome.reason}`;
    return { referenceCode: code, outcome, message };
  });
}

// ---------------------------------------------------------------------------- Fiyat ve alım-satım

/** Kur veya altın fiyatını girer ve onaylar (tek kullanıcı). Belge (ekran görüntüsü) zorunludur. */
export async function enterPrice(
  actor: Actor,
  raw: { assetType: string; value: string; validAt: string; reason: string; evidence: { data: Buffer; originalName: string } | null },
): Promise<string> {
  await withDb(requireDesktop);
  const id = await enterValuationPrice(actor, raw);
  await decidePrice(actor, id, "onay");
  return id;
}

/** Altın/döviz alım veya satımını kaydeder ve deftere işler (tek kullanıcı). */
export async function recordTrade(actor: Actor, raw: Parameters<typeof createTrade>[1]): Promise<string> {
  await withDb(requireDesktop);
  const id = await createTrade(actor, raw);
  await approveTrade(actor, id);
  return id;
}

// ---------------------------------------------------------------------------- Ay sonu

/** Ay sonu kapanışı: raporu hazırlar ve dönemi kapatır. Kapanan ayın kayıtları artık değiştirilemez. */
export async function closeMonth(actor: Actor, month: string): Promise<string> {
  await withDb(requireDesktop);
  const id = await submitMonthlyReport(actor, month);
  // Kapanış yapılamazsa (ör. rakamlar arada değişti) rapor "sunuldu" kalır; geri çekilip yeniden hazırlanır.
  await closePeriod(actor, id);
  return id;
}

// ---------------------------------------------------------------------------- Banka bakiyesi

/**
 * Bankadaki bakiyeyi elle kaydeder (ay sonu mutabakatı). Programdaki bakiyeyle karşılaştırma sonucu döner;
 * tutmazsa ay kapanmaz.
 */
export async function enterBankBalance(
  actor: Actor,
  raw: { custodyAccountId: string; date: string; balance: string; note?: string },
): Promise<{ ledger: string; entered: string; matches: boolean }> {
  const custodyAccountId = z.string().uuid("Hesabı seçin.").parse(raw.custodyAccountId);
  if (!isIsoDate(raw.date)) throw new KafError("tarih", "Bakiyenin tarihini girin.");
  if (raw.date > todayIstanbul()) throw new KafError("tarih", "İleri tarihli bakiye girilemez.");
  const balance = /^0+([.,]0+)?$/.test(raw.balance.trim()) ? new D(0) : parseAmount(raw.balance, 2, "Bakiye");
  const note = z.string().trim().max(500).optional().parse(raw.note);
  return withTx(async (db) => {
    await requireDesktop(db);
    await requireCapability(db, actor, "fon_yonetimi");
    const acc = await maybeOne<{ name: string }>(db, "select name from custody_accounts where id = $1 and asset_type = 'TRY'", [custodyAccountId]);
    if (!acc) throw new KafError("hesap", "TL hesabı bulunamadı.");
    await db.query(
      "insert into bank_balance_entries (custody_account_id, balance_date, balance, note, entered_by, entered_at) values ($1, $2, $3, $4, $5, $6)",
      [custodyAccountId, raw.date, toDb(balance), note || null, actor.userId, now()],
    );
    const la = await ledgerAccountOfCustody(db, custodyAccountId);
    const ledger = await accountQuantity(db, la.id, raw.date);
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: "banka_bakiyesi_girildi", entityType: "custody_account", entityId: custodyAccountId,
      newValue: { date: raw.date, balance: toDb(balance), ledger: ledger.toFixed() },
    });
    return { ledger: ledger.toFixed(), entered: balance.toFixed(), matches: ledger.eq(balance) };
  });
}
