import { now } from "../clock";
import { SECURITY } from "../config";
import { decryptSecret, sha256 } from "../crypto";
import { many, maybeOne, one, withDb, withTx, type Db } from "../db";
import { AdimDogrulamaGerekli, KafError } from "../errors";
import { checkTotp } from "../totp";
import { tekKullanici } from "../desktop/mode";
import type { Actor, RequestMeta } from "../actor";
import { recordLoginEvent } from "./events";
import { activeLockUntil, lockMessage, maybeLock, serializeOn } from "./lockout";
import { revokeAllSessionsOfUser, revokeSession } from "./login";

interface SessionRow {
  id: string;
  user_id: string;
  last_seen_at: Date;
  stepped_up_at: Date | null;
  member_id: string | null;
}

/**
 * Oturum belirtecini doğrular. Geçerli tam oturum yoksa null döner. Hareketsizlik süresi dolmuş
 * oturumu kapatır. Askıya alınmış kullanıcı, kaldırılmış cihaz veya TOTP'si olmayan hesap için
 * oturum geçersizdir.
 */
export async function resolveSession(token: string | undefined | null, meta: RequestMeta): Promise<Actor | null> {
  if (!token) return null;
  return withDb(async (db) => {
    const at = now();
    const s = await maybeOne<SessionRow & { idle: boolean }>(
      db,
      `select s.id, s.user_id, s.last_seen_at, s.stepped_up_at, m.id as member_id,
              (s.last_seen_at < $2::timestamptz - make_interval(mins => $3)) as idle
         from sessions s
         join users u on u.id = s.user_id
         left join members m on m.user_id = u.id
         left join trusted_devices d on d.id = s.device_id
        where s.token_hash = $1 and s.stage = 'tam' and s.revoked_at is null and s.expires_at > $2
          and u.status = 'aktif'
          and (s.device_id is null or d.revoked_at is null)
          and (kaf_tek_kullanici() or exists (select 1 from totp_factors f where f.user_id = u.id and f.disabled_at is null))`,
      [sha256(token), at, SECURITY.idleTimeoutMinutes],
    );
    if (!s) return null;
    if (s.idle) {
      await revokeSession(db, s.id, null, "hareketsizlik");
      return null;
    }
    if (at.getTime() - s.last_seen_at.getTime() > 60_000) {
      await db.query("update sessions set last_seen_at = $2 where id = $1", [s.id, at]);
    }
    return {
      userId: s.user_id,
      sessionId: s.id,
      memberId: s.member_id,
      steppedUpAt: s.stepped_up_at,
      ip: meta.ip,
      userAgent: meta.userAgent,
    };
  });
}

export async function logout(actor: Actor): Promise<void> {
  await withTx(async (db) => {
    await revokeSession(db, actor.sessionId, actor.userId, "cikis");
    await recordLoginEvent(db, { type: "cikis", userId: actor.userId, meta: actor, sessionId: actor.sessionId });
  });
}

/** Kritik işlemden önce TOTP kodunu yeniden doğrular (adım-yukarı doğrulama). */
export async function stepUp(actor: Actor, code: string): Promise<{ ok: true } | { ok: false; message: string }> {
  return withTx(async (db) => {
    await serializeOn(db, "hesap", actor.userId);
    const lock = await activeLockUntil(db, "hesap", actor.userId);
    if (lock) return { ok: false, message: lockMessage(lock) };
    const factor = await one<{ id: string; secret_enc: string; last_used_step: string }>(
      db,
      "select id, secret_enc, last_used_step from totp_factors where user_id = $1 and disabled_at is null for update",
      [actor.userId],
    );
    const step = await checkTotp(decryptSecret(factor.secret_enc), code, Number(factor.last_used_step));
    const upd =
      step === null
        ? null
        : await db.query("update totp_factors set last_used_step = $2 where id = $1 and last_used_step < $2", [factor.id, step]);
    if (!upd || upd.rowCount !== 1) {
      await recordLoginEvent(db, { type: "adim_dogrulama_hatali", userId: actor.userId, meta: actor, sessionId: actor.sessionId });
      const until = await maybeLock(db, "hesap", actor.userId, actor, actor.userId);
      return { ok: false, message: until ? lockMessage(until) : "Doğrulama kodu hatalı veya daha önce kullanılmış." };
    }
    await db.query("update sessions set stepped_up_at = $2 where id = $1", [actor.sessionId, now()]);
    await recordLoginEvent(db, { type: "adim_dogrulama", userId: actor.userId, meta: actor, sessionId: actor.sessionId });
    return { ok: true };
  });
}

/** Son birkaç dakika içinde TOTP yeniden doğrulanmadıysa işlemi reddeder. Veritabanından taze okunur. */
export async function requireStepUp(db: Db, actor: Actor): Promise<void> {
  // Masaüstü biçiminde TOTP yoktur; program kilitlenince şifre yeniden istenir (hareketsizlik süresi).
  if (await tekKullanici(db)) return;
  const r = await maybeOne<{ ok: boolean }>(
    db,
    `select (stepped_up_at is not null and stepped_up_at > $2::timestamptz - make_interval(mins => $3)) as ok
       from sessions where id = $1 and revoked_at is null`,
    [actor.sessionId, now(), SECURITY.stepUpMinutes],
  );
  if (!r?.ok) throw new AdimDogrulamaGerekli();
}

export async function hasFreshStepUp(actor: Actor): Promise<boolean> {
  return withDb(async (db) => {
    try {
      await requireStepUp(db, actor);
      return true;
    } catch {
      return false;
    }
  });
}

// ---------------------------------------------------------------------------
// Kendi oturumlarım, cihazlarım ve giriş geçmişim
// ---------------------------------------------------------------------------

export interface SessionInfo {
  id: string;
  created_at: Date;
  last_seen_at: Date;
  ip: string | null;
  user_agent: string | null;
  device_label: string | null;
  current: boolean;
}

export async function listMySessions(actor: Actor): Promise<SessionInfo[]> {
  return withDb((db) =>
    many<SessionInfo>(
      db,
      `select s.id, s.created_at, s.last_seen_at, host(s.ip) as ip, s.user_agent, d.label as device_label, (s.id = $2) as current
         from sessions s left join trusted_devices d on d.id = s.device_id
        where s.user_id = $1 and s.stage = 'tam' and s.revoked_at is null and s.expires_at > $3
          and s.last_seen_at > $3::timestamptz - make_interval(mins => $4)
        order by s.last_seen_at desc`,
      [actor.userId, actor.sessionId, now(), SECURITY.idleTimeoutMinutes],
    ),
  );
}

/** Yalnızca kendi oturumunu kapatabilir; başkasının oturum kimliği verilirse hiçbir şey olmaz. */
export async function revokeMySession(actor: Actor, sessionId: string): Promise<void> {
  await withTx(async (db) => {
    const r = await maybeOne<{ id: string }>(
      db,
      "select id from sessions where id = $1 and user_id = $2 and revoked_at is null",
      [sessionId, actor.userId],
    );
    if (!r) throw new KafError("bulunamadi", "Oturum bulunamadı.");
    await revokeSession(db, r.id, actor.userId, "kullanici_kapatti");
    await recordLoginEvent(db, { type: "oturum_sonlandirildi", userId: actor.userId, meta: actor, sessionId: r.id });
  });
}

export async function revokeMyOtherSessions(actor: Actor): Promise<void> {
  await withTx(async (db) => {
    await revokeAllSessionsOfUser(db, actor.userId, actor.userId, "kullanici_kapatti", actor.sessionId);
    await recordLoginEvent(db, { type: "oturum_sonlandirildi", userId: actor.userId, meta: actor });
  });
}

export interface DeviceInfo {
  id: string;
  label: string;
  first_seen_at: Date;
  first_ip: string | null;
  last_seen_at: Date;
}

export async function listMyDevices(actor: Actor): Promise<DeviceInfo[]> {
  return withDb((db) =>
    many<DeviceInfo>(
      db,
      `select id, label, first_seen_at, host(first_ip) as first_ip, last_seen_at from trusted_devices
        where user_id = $1 and revoked_at is null order by last_seen_at desc`,
      [actor.userId],
    ),
  );
}

/** Cihazı kaldırır ve o cihazdaki bütün oturumları kapatır. */
export async function revokeMyDevice(actor: Actor, deviceId: string): Promise<void> {
  await withTx(async (db) => {
    const d = await maybeOne<{ id: string }>(
      db,
      "update trusted_devices set revoked_at = $3, revoked_by = $2 where id = $1 and user_id = $2 and revoked_at is null returning id",
      [deviceId, actor.userId, now()],
    );
    if (!d) throw new KafError("bulunamadi", "Cihaz bulunamadı.");
    await db.query(
      "update sessions set revoked_at = $3, revoked_by = $2, revoke_reason = 'cihaz_kaldirildi' where device_id = $1 and revoked_at is null",
      [d.id, actor.userId, now()],
    );
    await recordLoginEvent(db, { type: "oturum_sonlandirildi", userId: actor.userId, meta: actor, deviceId: d.id });
  });
}

export interface LoginEventInfo {
  id: string;
  occurred_at: Date;
  event_type: string;
  ip: string | null;
  user_agent: string | null;
}

export async function myLoginHistory(actor: Actor, limit = 50): Promise<LoginEventInfo[]> {
  return withDb((db) =>
    many<LoginEventInfo>(
      db,
      `select id, occurred_at, event_type, host(ip) as ip, user_agent from login_events
        where user_id = $1 order by occurred_at desc, id desc limit $2`,
      [actor.userId, limit],
    ),
  );
}
