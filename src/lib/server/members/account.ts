import { audit } from "../audit";
import { recordLoginEvent } from "../auth/events";
import { revokeAllSessionsOfUser } from "../auth/login";
import { issueRecoveryCodes } from "../auth/recovery";
import { requireStepUp } from "../auth/session";
import { now } from "../clock";
import { one, withTx } from "../db";
import { KafError } from "../errors";
import { notify } from "../notify";
import { checkPasswordPolicy, hashPassword, verifyPassword } from "../password";
import type { Actor } from "../actor";

/** Kurtarma kodlarını yeniler (eski kodlar geçersiz olur). TOTP yeniden doğrulaması gerekir. */
export async function regenerateRecoveryCodes(actor: Actor): Promise<string[]> {
  return withTx(async (db) => {
    await requireStepUp(db, actor);
    const codes = await issueRecoveryCodes(db, actor.userId);
    await recordLoginEvent(db, { type: "kurtarma_kodlari_yenilendi", userId: actor.userId, meta: actor, sessionId: actor.sessionId });
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "kurtarma_kodlari_yenilendi", entityType: "user", entityId: actor.userId });
    await notify(db, actor.userId, { kind: "guvenlik", title: "Kurtarma kodlarınız yenilendi", body: "Eski kurtarma kodlarınız artık geçersiz.", email: true });
    return codes;
  });
}

/** Şifre değiştirir; diğer bütün oturumlar kapanır. */
export async function changePassword(actor: Actor, input: { current: string; next: string; confirm: string }) {
  return withTx(async (db) => {
    await requireStepUp(db, actor);
    const u = await one<{ password_hash: string; email: string; full_name: string }>(
      db,
      "select password_hash, email, full_name from users where id = $1 for update",
      [actor.userId],
    );
    if (!(await verifyPassword(u.password_hash, input.current))) throw new KafError("sifre", "Mevcut şifre hatalı.");
    if (input.next !== input.confirm) throw new KafError("sifre", "Yeni şifreler aynı değil.");
    const policy = checkPasswordPolicy(input.next, { email: u.email, fullName: u.full_name });
    if (policy) throw new KafError("sifre", policy);
    if (await verifyPassword(u.password_hash, input.next)) throw new KafError("sifre", "Yeni şifre eskisiyle aynı olamaz.");
    await db.query("update users set password_hash = $2, password_changed_at = $3 where id = $1", [
      actor.userId,
      await hashPassword(input.next),
      now(),
    ]);
    await revokeAllSessionsOfUser(db, actor.userId, actor.userId, "sifre_degisti", actor.sessionId);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "sifre_degistirildi", entityType: "user", entityId: actor.userId });
    await notify(db, actor.userId, {
      kind: "guvenlik",
      title: "Şifreniz değiştirildi",
      body: "Şifreniz değiştirildi ve diğer cihazlardaki oturumlar kapatıldı. Siz yapmadıysanız hemen yöneticiyle görüşün.",
      email: true,
    });
  });
}
