import type { Db } from "./db";

export interface AuditEntry {
  actorUserId: string | null;
  actorIp: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  oldValue?: unknown;
  newValue?: unknown;
  reason?: string | null;
}

/**
 * Denetim kaydı ekler. Çağıran işlemle aynı veritabanı işleminde çalışmalıdır; böylece işlem geri
 * alınırsa kayıt da geri alınır, işlem olursa kayıt mutlaka olur. Sıra, zaman ve zincir özeti
 * veritabanı tetikleyicisi tarafından atanır.
 */
export async function audit(db: Db, e: AuditEntry): Promise<void> {
  await db.query(
    `insert into audit_log (actor_user_id, actor_ip, action, entity_type, entity_id, old_value, new_value, reason)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      e.actorUserId,
      e.actorIp,
      e.action,
      e.entityType,
      e.entityId,
      e.oldValue === undefined ? null : JSON.stringify(e.oldValue),
      e.newValue === undefined ? null : JSON.stringify(e.newValue),
      e.reason ?? null,
    ],
  );
}

export async function verifyAuditChain(db: Db): Promise<{ ok: true } | { ok: false; seq: string; problem: string }> {
  const r = await db.query<{ bad_seq: string; problem: string }>("select * from kaf_audit_verify()");
  const bad = r.rows[0];
  return bad ? { ok: false, seq: bad.bad_seq, problem: bad.problem } : { ok: true };
}
