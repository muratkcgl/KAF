import { z } from "zod";
import { audit } from "../audit";
import { normalizeEmail } from "../auth/login";
import { requireStepUp } from "../auth/session";
import { requireCapability } from "../authz/roles";
import { now } from "../clock";
import { config, SECURITY } from "../config";
import { decryptSecret, encryptSecret, randomToken, sha256 } from "../crypto";
import { many, maybeOne, one, withDb, withTx, type Db } from "../db";
import { KafError } from "../errors";
import { queueEmail } from "../notify";
import { checkPasswordPolicy, hashPassword } from "../password";
import { checkTotp, newTotpSecret, totpQrDataUrl, totpUri } from "../totp";
import type { Actor, RequestMeta } from "../actor";
import { createMemberAccount } from "./create";

const nameSchema = z.string().trim().min(2, "Ad soyad en az 2 karakter olmalı.").max(120);
const emailSchema = z.string().trim().toLowerCase().email("Geçerli bir e-posta adresi girin.").max(254);

export function invitationUrl(token: string): string {
  return `${config().KAF_BASE_URL.replace(/\/$/, "")}/davet/${token}`;
}

/** Davet oluşturur (içeride kullanılır; yetki kontrolü çağıranda yapılmış olmalı). */
export async function insertInvitation(
  db: Db,
  actor: Actor,
  input: { email: string; fullName: string; sourceApplicationId?: string },
): Promise<{ id: string; url: string }> {
  const email = normalizeEmail(input.email);
  if (await maybeOne(db, "select 1 from users where email = $1", [email])) {
    throw new KafError("zaten_uye", "Bu e-posta adresiyle kayıtlı bir hesap zaten var.");
  }
  // Süresi dolmuş açık davetleri kapat ki aynı adrese yeniden davet gönderilebilsin.
  await db.query(
    "update invitations set revoked_at = $2, revoked_by = $3, revoke_reason = 'süresi doldu' where email = $1 and accepted_at is null and revoked_at is null and expires_at <= $2",
    [email, now(), actor.userId],
  );
  if (await maybeOne(db, "select 1 from invitations where email = $1 and accepted_at is null and revoked_at is null", [email])) {
    throw new KafError("acik_davet", "Bu adrese gönderilmiş ve henüz kullanılmamış bir davet var. Önce onu iptal edin.");
  }
  const token = randomToken();
  const at = now();
  const expires = new Date(at.getTime() + SECURITY.invitationDays * 86400_000);
  const inv = await one<{ id: string }>(
    db,
    `insert into invitations (email, full_name, token_hash, created_by, created_at, expires_at, source_application_id)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [email, input.fullName.trim(), sha256(token), actor.userId, at, expires, input.sourceApplicationId ?? null],
  );
  const url = invitationUrl(token);
  await queueEmail(
    db,
    email,
    "KAF'a davet edildiniz",
    `Merhaba ${input.fullName.trim()},\n\nKAF'a üye olmanız için davet edildiniz. Hesabınızı oluşturmak için bu bağlantıyı açın (${SECURITY.invitationDays} gün geçerli):\n${url}\n`,
  );
  await audit(db, {
    actorUserId: actor.userId,
    actorIp: actor.ip,
    action: "davet_olusturuldu",
    entityType: "invitation",
    entityId: inv.id,
    newValue: { email, full_name: input.fullName.trim(), expires_at: expires.toISOString(), source_application_id: input.sourceApplicationId ?? null },
  });
  return { id: inv.id, url };
}

export async function createInvitation(actor: Actor, raw: { email: string; fullName: string }) {
  const input = z.object({ email: emailSchema, fullName: nameSchema }).parse(raw);
  return withTx(async (db) => {
    await requireCapability(db, actor, "uye_yonetimi");
    await requireStepUp(db, actor);
    return insertInvitation(db, actor, input);
  });
}

export async function revokeInvitation(actor: Actor, invitationId: string, reason: string) {
  const why = z.string().trim().min(3, "Gerekçe yazın.").max(500).parse(reason);
  return withTx(async (db) => {
    await requireCapability(db, actor, "uye_yonetimi");
    const r = await maybeOne<{ id: string; email: string }>(
      db,
      `update invitations set revoked_at = $2, revoked_by = $3, revoke_reason = $4
        where id = $1 and accepted_at is null and revoked_at is null returning id, email`,
      [invitationId, now(), actor.userId, why],
    );
    if (!r) throw new KafError("bulunamadi", "Açık davet bulunamadı.");
    await audit(db, {
      actorUserId: actor.userId,
      actorIp: actor.ip,
      action: "davet_iptal_edildi",
      entityType: "invitation",
      entityId: r.id,
      newValue: { email: r.email },
      reason: why,
    });
  });
}

export interface InvitationRow {
  id: string;
  email: string;
  full_name: string;
  created_at: Date;
  expires_at: Date;
  accepted_at: Date | null;
  revoked_at: Date | null;
  revoke_reason: string | null;
  created_by_name: string;
}

export async function listInvitations(actor: Actor): Promise<InvitationRow[]> {
  return withDb(async (db) => {
    await requireCapability(db, actor, "uye_yonetimi");
    return many<InvitationRow>(
      db,
      `select i.id, i.email, i.full_name, i.created_at, i.expires_at, i.accepted_at, i.revoked_at, i.revoke_reason,
              u.full_name as created_by_name
         from invitations i join users u on u.id = i.created_by
        order by i.created_at desc limit 200`,
    );
  });
}

// ---------------------------------------------------------------------------
// Davet kabulü (herkese açık sayfa; davet bağlantısı tek yetki kaynağıdır)
// ---------------------------------------------------------------------------

async function findOpenInvitation(db: Db, token: string, lock = false) {
  return maybeOne<{ id: string; email: string; full_name: string; created_by: string }>(
    db,
    `select id, email, full_name, created_by from invitations
      where token_hash = $1 and accepted_at is null and revoked_at is null and expires_at > $2 ${lock ? "for update" : ""}`,
    [sha256(token), now()],
  );
}

export interface InvitationView {
  email: string;
  fullName: string;
  totpSecret: string;
  totpUri: string;
  qrDataUrl: string;
}

/** Davet geçerliyse TOTP kurulum bilgisini hazırlar (sayfa yenilense de aynı anahtar kullanılır). */
export async function prepareInvitationAcceptance(token: string): Promise<InvitationView | null> {
  return withTx(async (db) => {
    const inv = await findOpenInvitation(db, token, true);
    if (!inv) return null;
    const at = now();
    let enr = await maybeOne<{ secret_enc: string }>(
      db,
      `select secret_enc from totp_enrollments where invitation_id = $1 and consumed_at is null and expires_at > $2
        order by created_at desc limit 1`,
      [inv.id, at],
    );
    if (!enr) {
      enr = await one<{ secret_enc: string }>(
        db,
        "insert into totp_enrollments (invitation_id, secret_enc, created_at, expires_at) values ($1, $2, $3, $4) returning secret_enc",
        [inv.id, encryptSecret(newTotpSecret()), at, new Date(at.getTime() + SECURITY.enrollmentMinutes * 60_000)],
      );
    }
    const secret = decryptSecret(enr.secret_enc);
    const uri = totpUri(secret, inv.email);
    return { email: inv.email, fullName: inv.full_name, totpSecret: secret, totpUri: uri, qrDataUrl: await totpQrDataUrl(uri) };
  });
}

export type AcceptResult = { ok: true; recoveryCodes: string[] } | { ok: false; message: string };

export async function acceptInvitation(
  token: string,
  input: { password: string; passwordConfirm: string; code: string; phone?: string },
  meta: RequestMeta,
): Promise<AcceptResult> {
  return withTx(async (db) => {
    const inv = await findOpenInvitation(db, token, true);
    if (!inv) return { ok: false, message: "Davet bulunamadı, kullanılmış veya süresi dolmuş." };
    if (input.password !== input.passwordConfirm) return { ok: false, message: "Şifreler aynı değil." };
    const policy = checkPasswordPolicy(input.password, { email: inv.email, fullName: inv.full_name });
    if (policy) return { ok: false, message: policy };
    const phone = input.phone?.trim() ? input.phone.trim().slice(0, 32) : null;
    const enr = await maybeOne<{ id: string; secret_enc: string }>(
      db,
      `select id, secret_enc from totp_enrollments where invitation_id = $1 and consumed_at is null and expires_at > $2
        order by created_at desc limit 1 for update`,
      [inv.id, now()],
    );
    if (!enr) return { ok: false, message: "Doğrulama kurulumunun süresi doldu. Sayfayı yenileyip QR kodunu yeniden tarayın." };
    const secret = decryptSecret(enr.secret_enc);
    const step = await checkTotp(secret, input.code);
    if (step === null) return { ok: false, message: "Doğrulama kodu hatalı. Uygulamadaki güncel 6 haneli kodu girin." };

    const { userId, memberId, recoveryCodes } = await createMemberAccount(db, {
      fullName: inv.full_name,
      email: inv.email,
      phone,
      passwordHash: await hashPassword(input.password),
      totpSecret: secret,
      totpStep: step,
      role: "uye",
      createdBy: inv.created_by,
      reason: "Davet kabul edildi",
    });
    const at = now();
    await db.query("update totp_enrollments set consumed_at = $2 where id = $1", [enr.id, at]);
    await db.query("update invitations set accepted_at = $2, accepted_user_id = $3 where id = $1", [inv.id, at, userId]);
    await audit(db, {
      actorUserId: userId,
      actorIp: meta.ip,
      action: "davet_kabul_edildi",
      entityType: "member",
      entityId: memberId,
      newValue: { invitation_id: inv.id, user_id: userId, email: inv.email, full_name: inv.full_name, role: "uye", status: "aktif" },
    });
    return { ok: true, recoveryCodes };
  });
}
