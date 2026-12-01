import { verifyAuditChain } from "../audit";
import { loadAuthority, requireActiveMember, requireCapability, type Authority, type Role } from "../authz/roles";
import { now } from "../clock";
import { many, maybeOne, one, withDb, withTx } from "../db";
import { KafError } from "../errors";
import type { Actor } from "../actor";

export interface Me {
  userId: string;
  memberId: string | null;
  fullName: string;
  email: string;
  phone: string | null;
  memberStatus: string | null;
  joinedAt: Date | null;
  authority: Authority | null;
  unusedRecoveryCodes: number;
}

export async function getMe(actor: Actor): Promise<Me> {
  return withDb(async (db) => {
    const u = await one<{ full_name: string; email: string; phone: string | null; status: string | null; joined_at: Date | null; codes: number }>(
      db,
      `select u.full_name, u.email, u.phone, m.status, m.joined_at,
              (select count(*)::int from recovery_codes c where c.user_id = u.id and c.used_at is null and c.invalidated_at is null) as codes
         from users u left join members m on m.user_id = u.id where u.id = $1`,
      [actor.userId],
    );
    return {
      userId: actor.userId,
      memberId: actor.memberId,
      fullName: u.full_name,
      email: u.email,
      phone: u.phone,
      memberStatus: u.status,
      joinedAt: u.joined_at,
      authority: await loadAuthority(db, actor.memberId),
      unusedRecoveryCodes: u.codes,
    };
  });
}

export interface MemberListRow {
  member_id: string;
  full_name: string;
  email: string | null;
  status: string;
  user_status: string | null;
  role: Role;
  joined_at: Date;
}

/** Bütün üyeler birbirini görür (ad, durum, rol). E-posta ve erişim durumu yalnızca yöneticilere. */
export async function listMembers(actor: Actor): Promise<MemberListRow[]> {
  return withDb(async (db) => {
    const a = await requireActiveMember(db, actor);
    const admin = a.role === "ana_yonetici" && a.memberStatus === "aktif";
    return many<MemberListRow>(
      db,
      `select m.id as member_id, u.full_name, case when $1 then u.email end as email, m.status,
              case when $1 then u.status::text end as user_status, r.role, m.joined_at
         from members m join users u on u.id = m.user_id
         join member_roles r on r.member_id = m.id and r.valid_to is null
        order by (r.role = 'ana_yonetici') desc, (r.role = 'yardimci_yonetici') desc, u.full_name`,
      [admin],
    );
  });
}

export interface MemberDetail {
  member: MemberListRow;
  roles: { id: string; role: Role; valid_from: Date; valid_to: Date | null; reason: string; assigned_by_name: string | null }[];
  permissions: {
    id: string;
    permission_code: string;
    permission_name: string;
    granted_at: Date;
    valid_until: Date | null;
    revoked_at: Date | null;
    reason: string;
    revoke_reason: string | null;
    granted_by_name: string;
    active: boolean;
  }[];
}

export async function getMemberDetail(actor: Actor, memberId: string): Promise<MemberDetail> {
  return withDb(async (db) => {
    await requireCapability(db, actor, "uye_yonetimi");
    const member = await maybeOne<MemberListRow>(
      db,
      `select m.id as member_id, u.full_name, u.email, m.status, u.status::text as user_status, r.role, m.joined_at
         from members m join users u on u.id = m.user_id
         join member_roles r on r.member_id = m.id and r.valid_to is null where m.id = $1`,
      [memberId],
    );
    if (!member) throw new KafError("bulunamadi", "Üye bulunamadı.");
    const roles = await many<MemberDetail["roles"][number]>(
      db,
      `select r.id, r.role, r.valid_from, r.valid_to, r.reason, u.full_name as assigned_by_name
         from member_roles r left join users u on u.id = r.assigned_by where r.member_id = $1 order by r.valid_from desc`,
      [memberId],
    );
    const permissions = await many<MemberDetail["permissions"][number]>(
      db,
      `select p.id, p.permission_code, pr.name as permission_name, p.granted_at, p.valid_until, p.revoked_at, p.reason,
              p.revoke_reason, u.full_name as granted_by_name,
              (p.revoked_at is null and (p.valid_until is null or p.valid_until > $2)) as active
         from member_permissions p join permissions pr on pr.code = p.permission_code
         join users u on u.id = p.granted_by
        where p.member_id = $1 order by p.granted_at desc`,
      [memberId, now()],
    );
    return { member, roles, permissions };
  });
}

export async function listPermissionCatalog(): Promise<{ code: string; name: string; description: string }[]> {
  return withDb((db) => many(db, "select code, name, description from permissions order by name"));
}

export interface NotificationRow {
  id: string;
  kind: string;
  title: string;
  body: string;
  created_at: Date;
  read_at: Date | null;
}

export async function myNotifications(actor: Actor, limit = 20): Promise<NotificationRow[]> {
  return withDb((db) =>
    many<NotificationRow>(
      db,
      "select id, kind, title, body, created_at, read_at from notifications where user_id = $1 order by created_at desc limit $2",
      [actor.userId, limit],
    ),
  );
}

export async function markNotificationsRead(actor: Actor): Promise<void> {
  await withTx((db) => db.query("update notifications set read_at = $2 where user_id = $1 and read_at is null", [actor.userId, now()]));
}

export interface FundOverview {
  activeMembers: number;
  allMembers: number;
  admins: number;
}

export async function fundOverview(actor: Actor): Promise<FundOverview> {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    return one<FundOverview>(
      db,
      `select count(*) filter (where m.status = 'aktif')::int as "activeMembers",
              count(*)::int as "allMembers",
              count(*) filter (where r.role in ('ana_yonetici', 'yardimci_yonetici'))::int as admins
         from members m join member_roles r on r.member_id = m.id and r.valid_to is null`,
    );
  });
}

export interface AuditRow {
  seq: string;
  occurred_at: Date;
  actor_name: string | null;
  actor_ip: string | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  old_value: unknown;
  new_value: unknown;
  reason: string | null;
}

export async function auditLogPage(actor: Actor, beforeSeq?: string, limit = 100) {
  return withDb(async (db) => {
    await requireCapability(db, actor, "denetim_kaydi");
    const rows = await many<AuditRow>(
      db,
      `select a.seq, a.occurred_at, u.full_name as actor_name, host(a.actor_ip) as actor_ip, a.action, a.entity_type,
              a.entity_id, a.old_value, a.new_value, a.reason
         from audit_log a left join users u on u.id = a.actor_user_id
        where ($1::bigint is null or a.seq < $1) order by a.seq desc limit $2`,
      [beforeSeq ?? null, limit],
    );
    const chain = await verifyAuditChain(db);
    return { rows, chain };
  });
}
