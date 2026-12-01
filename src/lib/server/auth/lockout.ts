import { now } from "../clock";
import { SECURITY } from "../config";
import { maybeOne, one, type Db } from "../db";
import { FAILURE_EVENTS, SUCCESS_EVENTS, recordLoginEvent } from "./events";
import type { RequestMeta } from "../actor";

export type LockScope = "hesap" | "ip";

/** Aynı anahtar için eşzamanlı denemeleri sıraya sokar (sayaç yarışını önler). */
export async function serializeOn(db: Db, scope: LockScope, key: string): Promise<void> {
  await db.query("select pg_advisory_xact_lock(hashtext($1))", [`kaf-lock:${scope}:${key}`]);
}

export async function activeLockUntil(db: Db, scope: LockScope, key: string): Promise<Date | null> {
  const r = await maybeOne<{ locked_until: Date }>(
    db,
    `select locked_until from lockouts where scope = $1 and lock_key = $2 and locked_until > $3
     order by locked_until desc limit 1`,
    [scope, key, now()],
  );
  return r?.locked_until ?? null;
}

/**
 * Hatalı denemeden sonra çağrılır (olay zaten kaydedilmiş olmalı). Eşik aşıldıysa yeni kilit
 * oluşturur ve kilidin bitiş zamanını döndürür.
 */
export async function maybeLock(db: Db, scope: LockScope, key: string, meta: RequestMeta, userId?: string): Promise<Date | null> {
  const at = now();
  const dayAgo = new Date(at.getTime() - 24 * 3600_000);
  const keyCol = scope === "hesap" ? "user_id::text" : "host(ip)";
  const lastLock = await maybeOne<{ created_at: Date }>(
    db,
    "select created_at from lockouts where scope = $1 and lock_key = $2 order by created_at desc limit 1",
    [scope, key],
  );
  const lastSuccess = await maybeOne<{ occurred_at: Date }>(
    db,
    `select occurred_at from login_events where ${keyCol} = $1 and event_type = any($2) order by occurred_at desc limit 1`,
    [key, SUCCESS_EVENTS],
  );
  const since = new Date(
    Math.max(dayAgo.getTime(), lastLock?.created_at.getTime() ?? 0, lastSuccess?.occurred_at.getTime() ?? 0),
  );
  const { n } = await one<{ n: number }>(
    db,
    `select count(*)::int as n from login_events where ${keyCol} = $1 and event_type = any($2) and occurred_at > $3`,
    [key, FAILURE_EVENTS, since],
  );
  const threshold = scope === "hesap" ? SECURITY.accountFailureThreshold : SECURITY.ipFailureThreshold;
  if (n < threshold) return null;

  const { level } = await one<{ level: number }>(
    db,
    "select count(*)::int + 1 as level from lockouts where scope = $1 and lock_key = $2 and created_at > $3",
    [scope, key, dayAgo],
  );
  const minutes = Math.min(SECURITY.baseLockMinutes * 2 ** (level - 1), SECURITY.maxLockMinutes);
  const until = new Date(at.getTime() + minutes * 60_000);
  await db.query("insert into lockouts (scope, lock_key, level, created_at, locked_until) values ($1, $2, $3, $4, $5)", [
    scope,
    key,
    level,
    at,
    until,
  ]);
  await recordLoginEvent(db, { type: scope === "hesap" ? "hesap_kilitlendi" : "ip_kilitlendi", userId, meta });
  return until;
}

export function lockMessage(until: Date): string {
  const minutes = Math.max(1, Math.ceil((until.getTime() - now().getTime()) / 60_000));
  return `Çok fazla hatalı deneme yapıldı. Güvenliğiniz için giriş ${minutes} dakika kapalı.`;
}
