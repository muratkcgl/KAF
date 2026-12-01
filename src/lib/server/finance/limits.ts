import { z } from "zod";
import { audit } from "../audit";
import { requireStepUp } from "../auth/session";
import { requireActiveMember, requireCapability } from "../authz/roles";
import { now } from "../clock";
import { many, maybeOne, withDb, withTx, type Db } from "../db";
import { KafError } from "../errors";
import type { Actor } from "../actor";
import { consentKeys, requireConsentIfDelegate } from "../governance/delegation";
import { D, formatTl, parseAmount, toDb, type Dec } from "./money";

/** İşlem başına üst limit türleri (kullanıcı kararı, 2026-12-01). */
export type LimitType = "odeme" | "gider" | "alim_satim";
export const LIMIT_NAMES: Record<LimitType, string> = { odeme: "Üyeye ödeme", gider: "Gider", alim_satim: "Altın/döviz alım-satımı" };

/** Belirli anda geçerli limit; tanımlı değilse null (limit uygulanmaz). */
export async function limitAt(db: Db, type: LimitType, at: Date): Promise<Dec | null> {
  const r = await maybeOne<{ m: string }>(
    db,
    "select max_amount::text as m from approval_policies where tx_type = $1 and effective_at <= $2 order by effective_at desc, created_at desc limit 1",
    [type, at],
  );
  return r ? new D(r.m) : null;
}

/** Tutar, işlemin onaylandığı andaki limiti aşıyorsa işlem reddedilir. */
export async function enforceLimit(db: Db, type: LimitType, amount: Dec): Promise<void> {
  const max = await limitAt(db, type, now());
  if (max && amount.gt(max)) {
    throw new KafError("limit", `${LIMIT_NAMES[type]} için işlem başına üst limit ${formatTl(max)} TL; bu işlem ${formatTl(amount)} TL. İşlem bölünmeli veya limit (24 saat bekleme ile) değiştirilmeli.`);
  }
}

/** Limit değişikliği: gerekçe zorunlu, en erken 24 saat sonra yürürlüğe girer; bu sürede eski limit geçerlidir. */
export async function setLimit(actor: Actor, rawType: string, rawAmount: string, rawReason: string): Promise<{ effectiveAt: Date }> {
  const type = z.enum(["odeme", "gider", "alim_satim"], { message: "Limit türünü seçin." }).parse(rawType) as LimitType;
  const amount = parseAmount(rawAmount, 2, "Limit");
  const reason = z.string().trim().min(3, "Gerekçe yazın.").max(500).parse(rawReason);
  return withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    await requireStepUp(db, actor);
    await requireConsentIfDelegate(db, actor, consentKeys.limit(type, amount.toFixed()));
    const at = now();
    const effectiveAt = new Date(at.getTime() + 24 * 3600_000);
    const old = await limitAt(db, type, at);
    await db.query(
      "insert into approval_policies (tx_type, max_amount, effective_at, reason, created_by, created_at) values ($1, $2, $3, $4, $5, $6)",
      [type, toDb(amount), effectiveAt, reason, actor.userId, at],
    );
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: "limit_degisikligi_kaydedildi", entityType: "approval_policy", entityId: type,
      oldValue: { max_amount: old ? toDb(old) : null }, newValue: { max_amount: toDb(amount), effective_at: effectiveAt.toISOString() }, reason,
    });
    return { effectiveAt };
  });
}

export async function limitOverview(actor: Actor) {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    const at = now();
    const rows = await many<{ tx_type: LimitType; max_amount: string; effective_at: Date; reason: string; set_by: string | null }>(
      db,
      `select p.tx_type, p.max_amount::text, p.effective_at, p.reason, u.full_name as set_by
         from approval_policies p left join users u on u.id = p.created_by order by p.effective_at desc, p.created_at desc`,
    );
    const current = (Object.keys(LIMIT_NAMES) as LimitType[]).map((t) => {
      const cur = rows.find((r) => r.tx_type === t && r.effective_at.getTime() <= at.getTime()) ?? null;
      const pending = rows.filter((r) => r.tx_type === t && r.effective_at.getTime() > at.getTime());
      return { type: t, name: LIMIT_NAMES[t], current: cur, pending };
    });
    return { current, history: rows };
  });
}
