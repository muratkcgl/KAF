import { z } from "zod";
import { audit } from "../audit";
import { requireStepUp } from "../auth/session";
import { loadAuthority, requireActiveMember } from "../authz/roles";
import { now } from "../clock";
import { many, maybeOne, one, withDb, withTx, type Db } from "../db";
import { KafError, YetkiHatasi } from "../errors";
import { notify } from "../notify";
import type { Actor } from "../actor";
import { openProposal } from "./proposals";

/**
 * Geçici devir (Karar 17): ana yönetici, yetkilerini başlangıç ve bitiş zamanıyla bir yardımcı yöneticiye devreder.
 * Devir süresince devralan kişi ana yöneticinin yetkileriyle çalışır, ana yöneticinin yönetim yetkileri askıya alınır;
 * süre bitince (veya ana yönetici dönüp devri bitirince) her şey kendiliğinden eski hâline döner.
 * Devralan kişinin "önemli işlemleri" (çift onaylı işlemlerin onayı, rol, görev yetkisi ve limit değişiklikleri)
 * üyelerin salt çoğunluk onayını gerektirir. Bu kural veritabanında da zorunludur.
 */

export interface DelegationRow {
  id: string;
  delegate_member_id: string;
  delegate_name: string;
  starts_at: Date;
  ends_at: Date;
  reason: string;
  created_at: Date;
  revoked_at: Date | null;
  revoke_reason: string | null;
}

export async function activeDelegationFor(db: Db, memberId: string | null, at: Date = now()): Promise<{ id: string } | null> {
  if (!memberId) return null;
  return maybeOne<{ id: string }>(
    db,
    `select id from admin_delegations where delegate_member_id = $1 and starts_at <= $2 and $2 < ends_at and (revoked_at is null or $2 < revoked_at)`,
    [memberId, at],
  );
}

export async function activeDelegation(db: Db, at: Date = now()): Promise<{ id: string; delegate_member_id: string } | null> {
  return maybeOne(
    db,
    `select id, delegate_member_id from admin_delegations where starts_at <= $1 and $1 < ends_at and (revoked_at is null or $1 < revoked_at)`,
    [at],
  );
}

async function mainAdmin(db: Db): Promise<{ member_id: string; user_id: string } | null> {
  return maybeOne(db, "select r.member_id, m.user_id from member_roles r join members m on m.id = r.member_id where r.role = 'ana_yonetici' and r.valid_to is null");
}

export async function createDelegation(actor: Actor, raw: { delegateMemberId: string; startsAt: Date; endsAt: Date; reason: string }): Promise<string> {
  const delegateMemberId = z.string().uuid("Yardımcı yöneticiyi seçin.").parse(raw.delegateMemberId);
  const reason = z.string().trim().min(3, "Gerekçe yazın.").max(500).parse(raw.reason);
  if (Number.isNaN(raw.startsAt.getTime()) || Number.isNaN(raw.endsAt.getTime())) throw new KafError("tarih", "Başlangıç ve bitiş zamanını girin.");
  return withTx(async (db) => {
    const admin = await mainAdmin(db);
    if (!admin || admin.member_id !== actor.memberId) throw new YetkiHatasi("Geçici devri yalnızca ana yönetici yapar.");
    await requireStepUp(db, actor);
    const at = now();
    const startsAt = raw.startsAt.getTime() < at.getTime() ? at : raw.startsAt;
    if (raw.endsAt.getTime() <= startsAt.getTime()) throw new KafError("tarih", "Bitiş, başlangıçtan sonra olmalı.");
    if (raw.endsAt.getTime() - startsAt.getTime() > 90 * 24 * 3600_000) throw new KafError("tarih", "Geçici devir en fazla 90 gün olabilir.");
    const t = await maybeOne<{ role: string; status: string; user_id: string }>(
      db,
      "select r.role, m.status, m.user_id from members m join member_roles r on r.member_id = m.id and r.valid_to is null where m.id = $1",
      [delegateMemberId],
    );
    if (!t || t.role !== "yardimci_yonetici" || t.status !== "aktif") throw new KafError("uye", "Geçici devir yalnızca aktif bir yardımcı yöneticiye yapılır.");
    const overlap = await maybeOne(
      db,
      "select 1 from admin_delegations where revoked_at is null and tstzrange(starts_at, ends_at) && tstzrange($1, $2)",
      [startsAt, raw.endsAt],
    );
    if (overlap) throw new KafError("cakisma", "Bu zaman aralığında başka bir geçici devir var.");
    const r = await one<{ id: string }>(
      db,
      `insert into admin_delegations (delegate_member_id, starts_at, ends_at, reason, created_by, created_at) values ($1, $2, $3, $4, $5, $6) returning id`,
      [delegateMemberId, startsAt, raw.endsAt, reason, actor.userId, at],
    );
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: "gecici_devir_yapildi", entityType: "member", entityId: delegateMemberId,
      newValue: { starts_at: startsAt.toISOString(), ends_at: raw.endsAt.toISOString() }, reason,
    });
    const members = await many<{ user_id: string }>(db, "select m.user_id from members m where m.status = 'aktif'");
    for (const m of members) {
      await notify(db, m.user_id, {
        kind: "devir", title: "Geçici yönetici devri",
        body: `Ana yönetici yetkileri ${startsAt.toLocaleString("tr-TR", { timeZone: "Europe/Istanbul" })} – ${raw.endsAt.toLocaleString("tr-TR", { timeZone: "Europe/Istanbul" })} arasında geçici olarak devredildi. Bu sürede önemli işlemler üye onayına sunulur.`,
        email: true,
      });
    }
    return r.id;
  });
}

/** Ana yönetici dönünce devri erken bitirir. */
export async function endDelegation(actor: Actor, id: string, rawReason: string): Promise<void> {
  const reason = z.string().trim().min(3, "Gerekçe yazın.").max(500).parse(rawReason);
  await withTx(async (db) => {
    const admin = await mainAdmin(db);
    if (!admin || admin.member_id !== actor.memberId) throw new YetkiHatasi("Devri yalnızca ana yönetici bitirir.");
    await requireStepUp(db, actor);
    const at = now();
    const d = await maybeOne<{ id: string; delegate_member_id: string }>(
      db, "select id, delegate_member_id from admin_delegations where id = $1 and revoked_at is null and ends_at > $2 for update", [id, at],
    );
    if (!d) throw new KafError("bulunamadi", "Bitirilecek geçici devir bulunamadı.");
    await db.query("update admin_delegations set revoked_at = $2, revoked_by = $3, revoke_reason = $4 where id = $1", [id, at, actor.userId, reason]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "gecici_devir_bitirildi", entityType: "member", entityId: d.delegate_member_id, reason });
  });
}

export async function listDelegations(actor: Actor): Promise<DelegationRow[]> {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    return many<DelegationRow>(
      db,
      `select d.id, d.delegate_member_id, u.full_name as delegate_name, d.starts_at, d.ends_at, d.reason, d.created_at, d.revoked_at, d.revoke_reason
         from admin_delegations d join members m on m.id = d.delegate_member_id join users u on u.id = m.user_id
        order by d.starts_at desc limit 50`,
    );
  });
}

// ---------------------------------------------------------------- Önemli işlemler için üye onayı

/** Onay anahtarları veritabanındaki tetikleyicilerle birebir aynı biçimdedir. */
export const consentKeys = {
  approval: (subjectType: string, subjectId: string) => `onay:${subjectType}:${subjectId}`,
  role: (memberId: string, role: string) => `rol:${memberId}:${role}`,
  grant: (memberId: string, code: string) => `yetki_ver:${memberId}:${code}`,
  revoke: (memberId: string, code: string) => `yetki_al:${memberId}:${code}`,
  limit: (txType: string, amount: string) => `limit:${txType}:${amount}`,
};

/**
 * İşlemi yapan kişi şu an devralan yöneticiyse, bu işlem için kabul edilmiş ve kullanılmamış üye onayı arar.
 * Yoksa açıklayıcı bir hata verir. Onay, işlem kaydı yazılırken veritabanında kullanılmış sayılır.
 */
export async function requireConsentIfDelegate(db: Db, actor: Actor, key: string): Promise<void> {
  if (!(await activeDelegationFor(db, actor.memberId))) return;
  const ok = await maybeOne(db, "select 1 from proposals where kind = 'devir_onayi' and status = 'kabul' and applied_at is null and consent_key = $1", [key]);
  if (ok) return;
  const open = await maybeOne(db, "select 1 from proposals where kind = 'devir_onayi' and status = 'acik' and consent_key = $1", [key]);
  throw new KafError(
    "uye_onayi_gerekli",
    open
      ? "Bu işlem için üye onayı oylaması sürüyor. Üyelerin salt çoğunluğu kabul edince işlemi yeniden yapın."
      : "Geçici devir döneminde bu işlem üyelerin salt çoğunluk onayını gerektirir. \"Üye onayına sun\" ile oylama açın; kabul edilince işlemi yeniden yapın.",
  );
}

/** Devralan yönetici, önemli bir işlemi üye onayına sunar (salt çoğunluk). */
export async function requestConsent(actor: Actor, rawKey: string, rawTitle: string, rawBody: string): Promise<string> {
  const key = z.string().regex(/^(onay|rol|yetki_ver|yetki_al|limit):[A-Za-z0-9_:.\-]{3,110}$/, "Geçersiz işlem.").parse(rawKey);
  const title = z.string().trim().min(3).max(200).parse(rawTitle);
  const body = z.string().trim().min(3, "Açıklama yazın.").max(5000).parse(rawBody);
  return withTx(async (db) => {
    const a = await loadAuthority(db, actor.memberId);
    if (!a?.delegate) throw new YetkiHatasi("Üye onayına yalnızca geçici devralan yönetici sunar.");
    await requireStepUp(db, actor);
    if (await maybeOne(db, "select 1 from proposals where kind = 'devir_onayi' and consent_key = $1 and (status = 'acik' or (status = 'kabul' and applied_at is null))", [key])) {
      throw new KafError("acik_teklif", "Bu işlem için açık veya kullanılmamış bir üye onayı zaten var.");
    }
    return openProposal(db, { kind: "devir_onayi", title, body, openedBy: actor.userId, consentKey: key });
  });
}

/** Devralan yöneticinin üye onayına sunabileceği, onay bekleyen çift onaylı işlemler. */
export async function pendingDoubleApprovals(actor: Actor): Promise<{ subject_type: string; id: string; label: string; consent: string | null }[]> {
  return withDb(async (db) => {
    const a = await loadAuthority(db, actor.memberId);
    if (!a?.delegate) return [];
    return many(
      db,
      `with items as (
         select 'expense' as subject_type, id, 'Gider: ' || description || ' (' || amount::numeric(20,2) || ' TL)' as label from expenses where status = 'onay_bekliyor'
         union all select 'income', id, 'Gelir: ' || description || ' (' || amount::numeric(20,2) || ' TL)' from incomes where status = 'onay_bekliyor'
         union all select 'trade', id, 'Alım-satım: ' || side || ' ' || gross_amount::numeric(20,2) || ' TL' from trades where status = 'onay_bekliyor'
         union all select 'payout', id, 'Üyeye ödeme: ' || amount::numeric(20,2) || ' TL' from payouts where status = 'onay_bekliyor'
         union all select 'price', id, 'Fiyat: ' || asset_type || ' ' || value from prices where status = 'onay_bekliyor'
         union all select 'physical_rate', id, 'Fiziki altın kesinti oranı' from physical_gold_rates where status = 'onay_bekliyor'
         union all select 'physical_count', id, 'Fiziki sayım ' || count_date from physical_counts where status = 'onay_bekliyor'
         union all select 'investment_purchase', p.id, 'Yatırım alımı: ' || i.name || ' (' || p.cost::numeric(20,2) || ' TL)' from investment_purchases p join investments i on i.id = p.investment_id where p.status = 'onay_bekliyor'
         union all select 'investment_valuation', v.id, 'Değer tespiti: ' || i.name || ' (' || v.value::numeric(20,2) || ' TL)' from investment_valuations v join investments i on i.id = v.investment_id where v.status = 'onay_bekliyor'
         union all select 'investment_disposal', d.id, 'Yatırım satışı: ' || i.name || ' (' || d.proceeds::numeric(20,2) || ' TL)' from investment_disposals d join investments i on i.id = d.investment_id where d.status = 'onay_bekliyor'
         union all select 'investment_contribution', c.id, 'Ek katkı: ' || i.name || ' (' || c.amount::numeric(20,2) || ' TL)' from investment_contributions c join investments i on i.id = c.investment_id where c.status = 'onay_bekliyor'
         union all select 'investment_refund', r.id, 'Ek katkı iadesi (' || r.amount::numeric(20,2) || ' TL)' from investment_refunds r where r.status = 'onay_bekliyor'
       )
       select x.subject_type, x.id, x.label,
              (select p.status from proposals p where p.kind = 'devir_onayi' and p.consent_key = 'onay:' || x.subject_type || ':' || x.id order by p.opened_at desc limit 1) as consent
         from items x order by x.label`,
    );
  });
}
