import { z } from "zod";
import { audit } from "./audit";
import { requireActiveMember } from "./authz/roles";
import { now } from "./clock";
import { many, maybeOne, withDb, withTx } from "./db";
import { KafError } from "./errors";
import type { Actor } from "./actor";

/** Bu cihazın tarayıcısından gelen Web Push aboneliği. Abonelik yalnızca oturum sahibine bağlanır. */
/**
 * Sunucu bu adrese istek gönderdiği için yalnızca bilinen tarayıcı bildirim servislerine izin verilir
 * (iç ağdaki bir adrese istek attırma girişimini önler).
 */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/, /^([a-z0-9-]+\.)*notify\.windows\.com$/, /^([a-z0-9-]+\.)*push\.apple\.com$/];
export function isAllowedPushEndpoint(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return u.protocol === "https:" && !u.port && !u.username && !u.password && PUSH_HOSTS.some((h) => h.test(u.hostname));
  } catch {
    return false;
  }
}

const SUB = z.object({
  endpoint: z.string().url().max(1000).refine(isAllowedPushEndpoint),
  keys: z.object({ p256dh: z.string().min(20).max(200), auth: z.string().min(8).max(100) }),
});

export async function subscribePush(actor: Actor, raw: unknown, userAgent: string | null): Promise<void> {
  const parsed = SUB.safeParse(raw);
  if (!parsed.success) throw new KafError("abonelik", "Tarayıcı bildirim aboneliği geçersiz.");
  const s = parsed.data;
  await withTx(async (db) => {
    await requireActiveMember(db, actor);
    const existing = await maybeOne<{ id: string; user_id: string }>(
      db, "select id, user_id from push_subscriptions where endpoint = $1 and revoked_at is null for update", [s.endpoint]);
    if (existing && existing.user_id === actor.userId) return;
    if (existing) {
      // Aynı tarayıcıda başka bir hesap bildirim açtı: eski hesabın aboneliği kapanır (bildirimler yanlış kişiye gitmesin).
      await db.query("update push_subscriptions set revoked_at = $2, revoke_reason = 'Cihazda başka hesap bildirim açtı' where id = $1", [existing.id, now()]);
    }
    await db.query("insert into push_subscriptions (user_id, endpoint, p256dh, auth, user_agent, created_at) values ($1, $2, $3, $4, $5, $6)",
      [actor.userId, s.endpoint, s.keys.p256dh, s.keys.auth, userAgent?.slice(0, 300) ?? null, now()]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "push_acildi", entityType: "user", entityId: actor.userId });
  });
}

export async function unsubscribePush(actor: Actor, endpoint: string): Promise<void> {
  await withTx(async (db) => {
    const r = await db.query("update push_subscriptions set revoked_at = $3, revoke_reason = 'Üye kapattı' where user_id = $1 and endpoint = $2 and revoked_at is null", [actor.userId, endpoint, now()]);
    if (r.rowCount) await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "push_kapatildi", entityType: "user", entityId: actor.userId });
  });
}

export async function myPushDevices(actor: Actor) {
  return withDb((db) => many<{ id: string; user_agent: string | null; created_at: Date }>(
    db, "select id, user_agent, created_at from push_subscriptions where user_id = $1 and revoked_at is null order by created_at desc", [actor.userId],
  ));
}
