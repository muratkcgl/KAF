import { z } from "zod";
import { audit } from "../audit";
import { revokeAllSessionsOfUser } from "../auth/login";
import { requireStepUp } from "../auth/session";
import { PERMISSION_CODES, requireCapability, type PermissionCode, type Role } from "../authz/roles";
import { now } from "../clock";
import { maybeOne, one, withTx, type Db } from "../db";
import { KafError, YetkiHatasi } from "../errors";
import { notify } from "../notify";
import type { Actor } from "../actor";
import { consentKeys, requireConsentIfDelegate } from "../governance/delegation";

const reasonSchema = z.string().trim().min(3, "Gerekçe yazın (en az 3 karakter).").max(500);

interface TargetMember {
  member_id: string;
  user_id: string;
  full_name: string;
  role: Role;
  member_status: string;
  user_status: string;
}

async function loadTarget(db: Db, memberId: string): Promise<TargetMember> {
  const t = await maybeOne<TargetMember>(
    db,
    `select m.id as member_id, u.id as user_id, u.full_name, r.role, m.status as member_status, u.status as user_status
       from members m join users u on u.id = m.user_id
       join member_roles r on r.member_id = m.id and r.valid_to is null
      where m.id = $1 for update of m`,
    [memberId],
  );
  if (!t) throw new KafError("bulunamadi", "Üye bulunamadı.");
  return t;
}

/**
 * Üyenin rolünü değiştirir: yalnızca "üye" ↔ "yardımcı yönetici". Ana yönetici değişikliği
 * 2/3 oylama gerektirir (Aşama 4) ve buradan yapılamaz. Yardımcı yöneticilikten alınan kişinin
 * görev yetkileri de kapatılır.
 */
export async function assignRole(actor: Actor, memberId: string, rawRole: string, rawReason: string) {
  const role = z.enum(["uye", "yardimci_yonetici"]).parse(rawRole) as Role;
  const reason = reasonSchema.parse(rawReason);
  return withTx(async (db) => {
    await requireCapability(db, actor, "rol_yetki_atama");
    await requireStepUp(db, actor);
    const t = await loadTarget(db, memberId);
    if (t.user_id === actor.userId) throw new YetkiHatasi("Kendi rolünüzü değiştiremezsiniz.");
    if (t.role === "ana_yonetici") throw new YetkiHatasi("Ana yönetici değişikliği yalnızca üye oylamasıyla yapılabilir.");
    if (t.member_status !== "aktif") throw new KafError("uye_aktif_degil", "Yalnızca aktif üyelere rol verilebilir.");
    if (t.role === role) throw new KafError("ayni_rol", "Üyenin rolü zaten bu.");
    await requireConsentIfDelegate(db, actor, consentKeys.role(memberId, role));
    const at = now();
    await db.query(
      "update member_roles set valid_to = $2, ended_by = $3, end_reason = $4 where member_id = $1 and valid_to is null",
      [memberId, at, actor.userId, reason],
    );
    await db.query(
      "insert into member_roles (member_id, role, valid_from, assigned_by, reason) values ($1, $2, $3, $4, $5)",
      [memberId, role, at, actor.userId, reason],
    );
    if (role === "uye") {
      const closed = await db.query<{ permission_code: string }>(
        `update member_permissions set revoked_at = $2, revoked_by = $3, revoke_reason = 'Yardımcı yöneticilik sona erdi'
          where member_id = $1 and revoked_at is null returning permission_code`,
        [memberId, at, actor.userId],
      );
      for (const p of closed.rows) {
        await audit(db, {
          actorUserId: actor.userId,
          actorIp: actor.ip,
          action: "yetki_geri_alindi",
          entityType: "member",
          entityId: memberId,
          oldValue: { permission: p.permission_code },
          reason: "Yardımcı yöneticilik sona erdi",
        });
      }
    }
    await audit(db, {
      actorUserId: actor.userId,
      actorIp: actor.ip,
      action: "rol_degistirildi",
      entityType: "member",
      entityId: memberId,
      oldValue: { role: t.role },
      newValue: { role },
      reason,
    });
    await notify(db, t.user_id, {
      kind: "rol",
      title: "Rolünüz değişti",
      body: `Yeni rolünüz: ${role === "uye" ? "Üye" : "Yardımcı yönetici"}. Gerekçe: ${reason}`,
      email: true,
    });
  });
}

export async function grantPermission(
  actor: Actor,
  memberId: string,
  raw: { permission: string; validUntil: Date | null; reason: string },
) {
  const permission = z.enum(PERMISSION_CODES).parse(raw.permission) as PermissionCode;
  const reason = reasonSchema.parse(raw.reason);
  return withTx(async (db) => {
    await requireCapability(db, actor, "rol_yetki_atama");
    await requireStepUp(db, actor);
    const t = await loadTarget(db, memberId);
    if (t.user_id === actor.userId) throw new YetkiHatasi("Kendinize yetki veremezsiniz.");
    if (t.role !== "yardimci_yonetici") throw new KafError("rol_uygun_degil", "Görev yetkisi yalnızca yardımcı yöneticiye verilebilir.");
    await requireConsentIfDelegate(db, actor, consentKeys.grant(memberId, permission));
    const at = now();
    if (raw.validUntil && raw.validUntil.getTime() <= at.getTime()) throw new KafError("tarih", "Bitiş zamanı gelecekte olmalı.");
    // Süresi geçmiş ama kapatılmamış eski kayıt varsa önce kapat.
    await db.query(
      `update member_permissions set revoked_at = $3, revoked_by = $4, revoke_reason = 'Süresi doldu'
        where member_id = $1 and permission_code = $2 and revoked_at is null and valid_until is not null and valid_until <= $3`,
      [memberId, permission, at, actor.userId],
    );
    if (await maybeOne(db, "select 1 from member_permissions where member_id = $1 and permission_code = $2 and revoked_at is null", [memberId, permission])) {
      throw new KafError("zaten_var", "Bu yetki üyede zaten var.");
    }
    const g = await one<{ id: string }>(
      db,
      `insert into member_permissions (member_id, permission_code, granted_by, granted_at, valid_until, reason)
       values ($1, $2, $3, $4, $5, $6) returning id`,
      [memberId, permission, actor.userId, at, raw.validUntil, reason],
    );
    await audit(db, {
      actorUserId: actor.userId,
      actorIp: actor.ip,
      action: "yetki_verildi",
      entityType: "member",
      entityId: memberId,
      newValue: { grant_id: g.id, permission, valid_until: raw.validUntil?.toISOString() ?? null },
      reason,
    });
    await notify(db, t.user_id, {
      kind: "yetki",
      title: "Size görev yetkisi verildi",
      body: `Yetki: ${permission}${raw.validUntil ? `, bitiş: ${raw.validUntil.toISOString()}` : " (süresiz)"}. Gerekçe: ${reason}`,
      email: true,
    });
    return g.id;
  });
}

export async function revokePermission(actor: Actor, grantId: string, rawReason: string) {
  const reason = reasonSchema.parse(rawReason);
  return withTx(async (db) => {
    await requireCapability(db, actor, "rol_yetki_atama");
    await requireStepUp(db, actor);
    const pre = await maybeOne<{ member_id: string; permission_code: string }>(
      db, "select member_id, permission_code from member_permissions where id = $1 and revoked_at is null", [grantId],
    );
    if (pre) await requireConsentIfDelegate(db, actor, consentKeys.revoke(pre.member_id, pre.permission_code));
    const g = await maybeOne<{ id: string; member_id: string; permission_code: string; user_id: string }>(
      db,
      `update member_permissions p set revoked_at = $2, revoked_by = $3, revoke_reason = $4
         from members m where p.id = $1 and p.revoked_at is null and m.id = p.member_id
        returning p.id, p.member_id, p.permission_code, m.user_id`,
      [grantId, now(), actor.userId, reason],
    );
    if (!g) throw new KafError("bulunamadi", "Açık yetki bulunamadı.");
    await audit(db, {
      actorUserId: actor.userId,
      actorIp: actor.ip,
      action: "yetki_geri_alindi",
      entityType: "member",
      entityId: g.member_id,
      oldValue: { grant_id: g.id, permission: g.permission_code },
      reason,
    });
    await notify(db, g.user_id, { kind: "yetki", title: "Görev yetkiniz geri alındı", body: `Yetki: ${g.permission_code}. Gerekçe: ${reason}`, email: true });
  });
}

/**
 * Hesabın giriş erişimini askıya alır veya yeniden açar. Askıya alınca bütün oturumlar kapanır.
 * Üyelik ve finansal haklar etkilenmez; bu yalnızca giriş erişimidir.
 */
export async function setUserAccess(actor: Actor, memberId: string, rawStatus: string, rawReason: string) {
  const status = z.enum(["aktif", "askida"]).parse(rawStatus);
  const reason = reasonSchema.parse(rawReason);
  return withTx(async (db) => {
    await requireCapability(db, actor, "uye_yonetimi");
    await requireStepUp(db, actor);
    const t = await loadTarget(db, memberId);
    if (t.user_id === actor.userId) throw new YetkiHatasi("Kendi erişiminizi değiştiremezsiniz.");
    if (t.role === "ana_yonetici") throw new YetkiHatasi("Ana yöneticinin erişimi buradan değiştirilemez.");
    if (t.user_status === status) throw new KafError("ayni_durum", "Hesap zaten bu durumda.");
    if (t.user_status === "kapali") throw new KafError("kapali", "Kapatılmış hesap yeniden açılamaz.");
    await db.query("update users set status = $2 where id = $1", [t.user_id, status]);
    if (status === "askida") await revokeAllSessionsOfUser(db, t.user_id, actor.userId, "erisim_askiya_alindi");
    await audit(db, {
      actorUserId: actor.userId,
      actorIp: actor.ip,
      action: status === "askida" ? "erisim_askiya_alindi" : "erisim_acildi",
      entityType: "user",
      entityId: t.user_id,
      oldValue: { status: t.user_status },
      newValue: { status },
      reason,
    });
  });
}
