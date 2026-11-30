import { now } from "../clock";
import { SECURITY } from "../config";
import { randomToken, sha256 } from "../crypto";
import { maybeOne, one, withTx, type Db } from "../db";
import { decryptSecret } from "../crypto";
import { notify } from "../notify";
import { burnPasswordCheck, verifyPassword } from "../password";
import { checkTotp } from "../totp";
import type { RequestMeta } from "../actor";
import { deviceLabel } from "./device-label";
import { recordLoginEvent } from "./events";
import { activeLockUntil, lockMessage, maybeLock, serializeOn } from "./lockout";
import { consumeRecoveryCode } from "./recovery";

export type LoginStepResult =
  | { ok: true; pendingToken: string }
  | { ok: false; message: string };

export type SecondFactorResult =
  | { ok: true; sessionToken: string; deviceToken: string; newDevice: boolean }
  | { ok: false; message: string; restart: boolean };

const GENERIC_FAIL = "E-posta veya şifre hatalı.";
const BLOCKED = "Hesabınız şu anda giriş yapamıyor. Lütfen fon yöneticisiyle görüşün.";

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Bu durumdaki üyeler giriş yapabilir. Ayrılmış veya aday üyeler (henüz) giriş yapamaz. */
const LOGIN_MEMBER_STATUSES = ["aktif", "ayriliyor", "vefat_surecinde"];

async function canLogIn(db: Db, userId: string): Promise<boolean> {
  const r = await maybeOne<{ ok: boolean }>(
    db,
    `select (u.status = 'aktif' and m.status = any($2)
             and exists (select 1 from totp_factors f where f.user_id = u.id and f.disabled_at is null)) as ok
       from users u join members m on m.user_id = u.id where u.id = $1`,
    [userId, LOGIN_MEMBER_STATUSES],
  );
  return r?.ok ?? false;
}

/** 1. adım: e-posta + şifre. Başarılıysa yalnızca TOTP adımına geçmeye yarayan kısa ömürlü belirteç verir. */
export async function loginWithPassword(input: { email: string; password: string; meta: RequestMeta }): Promise<LoginStepResult> {
  const email = normalizeEmail(input.email);
  const { meta } = input;
  return withTx(async (db) => {
    if (meta.ip) await serializeOn(db, "ip", meta.ip);
    if (meta.ip) {
      const ipLock = await activeLockUntil(db, "ip", meta.ip);
      if (ipLock) {
        await recordLoginEvent(db, { type: "kilitli_deneme", email, meta });
        return { ok: false, message: lockMessage(ipLock) };
      }
    }
    const user = await maybeOne<{ id: string; password_hash: string }>(
      db,
      "select id, password_hash from users where email = $1",
      [email],
    );
    if (user) {
      await serializeOn(db, "hesap", user.id);
      const accLock = await activeLockUntil(db, "hesap", user.id);
      if (accLock) {
        await burnPasswordCheck(input.password);
        await recordLoginEvent(db, { type: "kilitli_deneme", userId: user.id, email, meta });
        return { ok: false, message: lockMessage(accLock) };
      }
    }
    const valid = user ? await verifyPassword(user.password_hash, input.password) : (await burnPasswordCheck(input.password), false);
    if (!user || !valid) {
      await recordLoginEvent(db, { type: "sifre_hatali", userId: user?.id, email, meta });
      const accUntil = user ? await maybeLock(db, "hesap", user.id, meta, user.id) : null;
      const ipUntil = meta.ip ? await maybeLock(db, "ip", meta.ip, meta) : null;
      const until = accUntil ?? ipUntil;
      return { ok: false, message: until ? lockMessage(until) : GENERIC_FAIL };
    }
    if (!(await canLogIn(db, user.id))) {
      await recordLoginEvent(db, { type: "erisim_engelli", userId: user.id, email, meta });
      return { ok: false, message: BLOCKED };
    }
    const token = randomToken();
    const at = now();
    const s = await one<{ id: string }>(
      db,
      `insert into sessions (user_id, token_hash, stage, created_at, last_seen_at, expires_at, ip, user_agent)
       values ($1, $2, 'sifre_dogrulandi', $3, $3, $4, $5, $6) returning id`,
      [user.id, sha256(token), at, new Date(at.getTime() + SECURITY.pendingSessionMinutes * 60_000), meta.ip, meta.userAgent],
    );
    await recordLoginEvent(db, { type: "sifre_dogru", userId: user.id, email, meta, sessionId: s.id });
    return { ok: true, pendingToken: token };
  });
}

/** Şifre adımını geçmiş ve süresi dolmamış bekleyen oturum var mı? (Sayfa yönlendirmesi için.) */
export async function hasPendingLogin(db: Db, pendingToken: string): Promise<boolean> {
  const r = await maybeOne(
    db,
    "select 1 from sessions where token_hash = $1 and stage = 'sifre_dogrulandi' and revoked_at is null and expires_at > $2",
    [sha256(pendingToken), now()],
  );
  return r !== null;
}

/** 2. adım: TOTP kodu veya kurtarma kodu. Başarılıysa tam oturum açılır (yeni belirteçle). */
export async function completeLogin(input: {
  pendingToken: string;
  method: "totp" | "kurtarma";
  code: string;
  deviceToken: string | null;
  meta: RequestMeta;
}): Promise<SecondFactorResult> {
  const { meta } = input;
  return withTx(async (db) => {
    const at = now();
    const pending = await maybeOne<{ id: string; user_id: string }>(
      db,
      `select id, user_id from sessions
        where token_hash = $1 and stage = 'sifre_dogrulandi' and revoked_at is null and expires_at > $2 for update`,
      [sha256(input.pendingToken), at],
    );
    if (!pending) return { ok: false, message: "Doğrulama süresi doldu. Lütfen yeniden giriş yapın.", restart: true };
    const userId = pending.user_id;
    await serializeOn(db, "hesap", userId);
    if (meta.ip) await serializeOn(db, "ip", meta.ip);

    const locks = [await activeLockUntil(db, "hesap", userId), meta.ip ? await activeLockUntil(db, "ip", meta.ip) : null];
    const lock = locks.find((l) => l !== null);
    if (lock) {
      await recordLoginEvent(db, { type: "kilitli_deneme", userId, meta, sessionId: pending.id });
      await revokeSession(db, pending.id, null, "kilit");
      return { ok: false, message: lockMessage(lock), restart: true };
    }
    if (!(await canLogIn(db, userId))) {
      await recordLoginEvent(db, { type: "erisim_engelli", userId, meta, sessionId: pending.id });
      await revokeSession(db, pending.id, null, "erisim_engelli");
      return { ok: false, message: BLOCKED, restart: true };
    }

    let remainingCodes: number | null = null;
    let success = false;
    if (input.method === "totp") {
      const factor = await one<{ id: string; secret_enc: string; last_used_step: string }>(
        db,
        "select id, secret_enc, last_used_step from totp_factors where user_id = $1 and disabled_at is null for update",
        [userId],
      );
      const step = await checkTotp(decryptSecret(factor.secret_enc), input.code, Number(factor.last_used_step));
      if (step !== null) {
        const upd = await db.query("update totp_factors set last_used_step = $2 where id = $1 and last_used_step < $2", [
          factor.id,
          step,
        ]);
        success = upd.rowCount === 1;
      }
    } else {
      remainingCodes = await consumeRecoveryCode(db, userId, input.code);
      success = remainingCodes !== null;
    }

    if (!success) {
      const type = input.method === "totp" ? "totp_hatali" : "kurtarma_kodu_hatali";
      await recordLoginEvent(db, { type, userId, meta, sessionId: pending.id });
      const until = (await maybeLock(db, "hesap", userId, meta, userId)) ?? (meta.ip ? await maybeLock(db, "ip", meta.ip, meta) : null);
      if (until) {
        await revokeSession(db, pending.id, null, "kilit");
        return { ok: false, message: lockMessage(until), restart: true };
      }
      return {
        ok: false,
        message: input.method === "totp" ? "Doğrulama kodu hatalı veya süresi geçmiş." : "Kurtarma kodu geçersiz.",
        restart: false,
      };
    }

    // Tanınan cihaz mı?
    let deviceId: string | null = null;
    let deviceToken = input.deviceToken;
    let newDevice = false;
    if (deviceToken) {
      const d = await maybeOne<{ id: string }>(
        db,
        "select id from trusted_devices where device_token_hash = $1 and user_id = $2 and revoked_at is null",
        [sha256(deviceToken), userId],
      );
      if (d) {
        deviceId = d.id;
        await db.query("update trusted_devices set last_seen_at = $2 where id = $1", [d.id, at]);
      }
    }
    if (!deviceId) {
      newDevice = true;
      deviceToken = randomToken();
      const label = deviceLabel(meta.userAgent);
      const d = await one<{ id: string }>(
        db,
        `insert into trusted_devices (user_id, device_token_hash, label, first_seen_at, first_ip, last_seen_at)
         values ($1, $2, $3, $4, $5, $4) returning id`,
        [userId, sha256(deviceToken), label, at, meta.ip],
      );
      deviceId = d.id;
      await recordLoginEvent(db, { type: "yeni_cihaz", userId, meta, deviceId });
      await notify(db, userId, {
        kind: "yeni_cihaz",
        title: "Yeni cihazdan giriş",
        body: `Hesabınıza yeni bir cihazdan giriş yapıldı: ${label}${meta.ip ? `, IP ${meta.ip}` : ""}. Siz değilseniz hemen Güvenlik sayfasından bu cihazı kaldırın ve şifrenizi değiştirin.`,
        email: true,
      });
    }

    await revokeSession(db, pending.id, null, "tam_oturuma_gecildi");
    const sessionToken = randomToken();
    const s = await one<{ id: string }>(
      db,
      `insert into sessions (user_id, token_hash, stage, created_at, last_seen_at, expires_at, ip, user_agent, device_id)
       values ($1, $2, 'tam', $3, $3, $4, $5, $6, $7) returning id`,
      [userId, sha256(sessionToken), at, new Date(at.getTime() + SECURITY.absoluteSessionHours * 3600_000), meta.ip, meta.userAgent, deviceId],
    );
    await recordLoginEvent(db, {
      type: input.method === "totp" ? "totp_dogru" : "kurtarma_kodu_kullanildi",
      userId,
      meta,
      sessionId: s.id,
      deviceId,
    });
    if (remainingCodes !== null) {
      await notify(db, userId, {
        kind: "kurtarma_kodu",
        title: "Kurtarma kodu kullanıldı",
        body: `Girişte bir kurtarma kodu kullanıldı. Kalan kod sayısı: ${remainingCodes}. Kodlarınız azaldıysa Güvenlik sayfasından yenileyin.`,
        email: true,
      });
    }
    return { ok: true, sessionToken, deviceToken: deviceToken!, newDevice };
  });
}

export async function revokeSession(db: Db, sessionId: string, byUserId: string | null, reason: string): Promise<boolean> {
  const r = await db.query(
    "update sessions set revoked_at = $2, revoked_by = $3, revoke_reason = $4 where id = $1 and revoked_at is null",
    [sessionId, now(), byUserId, reason],
  );
  return r.rowCount === 1;
}

export async function revokeAllSessionsOfUser(db: Db, userId: string, byUserId: string | null, reason: string, exceptSessionId?: string) {
  await db.query(
    `update sessions set revoked_at = $2, revoked_by = $3, revoke_reason = $4
      where user_id = $1 and revoked_at is null and ($5::uuid is null or id <> $5)`,
    [userId, now(), byUserId, reason, exceptSessionId ?? null],
  );
}
