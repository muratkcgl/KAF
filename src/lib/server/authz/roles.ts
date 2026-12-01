import { now } from "../clock";
import { many, maybeOne, type Db } from "../db";
import { YetkiHatasi } from "../errors";
import type { Actor } from "../actor";

export type Role = "ana_yonetici" | "yardimci_yonetici" | "uye";

export const ROLE_NAMES: Record<Role, string> = {
  ana_yonetici: "Ana yönetici",
  yardimci_yonetici: "Yardımcı yönetici",
  uye: "Üye",
};

/** Görev yetkileri (veritabanındaki permissions tablosuyla aynı). Yardımcı yöneticiye tek tek verilir. */
export const PERMISSION_CODES = [
  "odeme_kontrolu",
  "ekstre_inceleme",
  "islem_dogrulama",
  "fiziki_sayim_onayi",
  "manuel_fiyat_girisi",
] as const;
export type PermissionCode = (typeof PERMISSION_CODES)[number];

/**
 * Yetenekler. Görev yetkileri dışındakiler role bağlıdır ve devredilemez:
 * - uye_yonetimi: davet, başvuru onayı, erişimi askıya alma (yalnızca ana yönetici)
 * - rol_yetki_atama: yardımcı yönetici atama, görev yetkisi verme/geri alma (yalnızca ana yönetici)
 * - denetim_kaydi: denetim kaydını görme (ana ve yardımcı yönetici)
 * - fon_yonetimi: hesap açma, sahiplik kaydı, alım-satım başlatma, tatil günleri (yalnızca ana yönetici)
 */
export type Capability = "uye_yonetimi" | "rol_yetki_atama" | "denetim_kaydi" | "fon_yonetimi" | PermissionCode;

export interface Authority {
  role: Role;
  memberStatus: string;
  permissions: Set<PermissionCode>;
  /** Geçici devirle ana yönetici yetkileriyle çalışan yardımcı yönetici (Karar 17). */
  delegate: boolean;
  /** Geçici devir süresince ana yöneticinin yönetim yetkileri askıdadır. */
  suspended: boolean;
}

export async function loadAuthority(db: Db, memberId: string | null): Promise<Authority | null> {
  if (!memberId) return null;
  const r = await maybeOne<{ role: Role; status: string }>(
    db,
    `select r.role, m.status from members m
       join member_roles r on r.member_id = m.id and r.valid_to is null
      where m.id = $1`,
    [memberId],
  );
  if (!r) return null;
  const at = now();
  const d = await maybeOne<{ delegate_member_id: string }>(
    db,
    "select delegate_member_id from admin_delegations where starts_at <= $1 and $1 < ends_at and (revoked_at is null or $1 < revoked_at)",
    [at],
  );
  const delegate = Boolean(d && d.delegate_member_id === memberId && r.role === "yardimci_yonetici");
  const suspended = Boolean(d && r.role === "ana_yonetici");
  const perms = await many<{ permission_code: PermissionCode }>(
    db,
    `select permission_code from member_permissions
      where member_id = $1 and revoked_at is null and (valid_until is null or valid_until > $2)`,
    [memberId, at],
  );
  const permissions =
    (r.role === "ana_yonetici" && !suspended) || delegate
      ? new Set<PermissionCode>(PERMISSION_CODES)
      : r.role === "yardimci_yonetici"
        ? new Set(perms.map((p) => p.permission_code))
        : new Set<PermissionCode>();
  return { role: r.role, memberStatus: r.status, permissions, delegate, suspended };
}

export function hasCapability(a: Authority | null, cap: Capability): boolean {
  if (!a || a.memberStatus !== "aktif") return false;
  switch (cap) {
    case "uye_yonetimi":
    case "rol_yetki_atama":
    case "fon_yonetimi":
      return (a.role === "ana_yonetici" && !a.suspended) || a.delegate;
    case "denetim_kaydi":
      return a.role === "ana_yonetici" || a.role === "yardimci_yonetici" || a.delegate;
    default:
      return a.permissions.has(cap);
  }
}

/** Sunucu tarafı yetki denetimi: rol ve yetkiler her çağrıda veritabanından taze okunur. */
export async function requireCapability(db: Db, actor: Actor, cap: Capability): Promise<Authority> {
  const a = await loadAuthority(db, actor.memberId);
  if (!hasCapability(a, cap)) throw new YetkiHatasi();
  return a!;
}

/** Herhangi bir aktif üye (salt okuma ekranları için). */
export async function requireActiveMember(db: Db, actor: Actor): Promise<Authority> {
  const a = await loadAuthority(db, actor.memberId);
  if (!a || !["aktif", "ayriliyor", "vefat_surecinde"].includes(a.memberStatus)) throw new YetkiHatasi();
  return a;
}
