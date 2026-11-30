import { now } from "../clock";
import { encryptSecret } from "../crypto";
import { one, type Db } from "../db";
import { issueRecoveryCodes } from "../auth/recovery";
import type { Role } from "../authz/roles";

/**
 * Kullanıcı + doğrulanmış TOTP + üyelik + rol + kurtarma kodlarını tek işlemde oluşturur.
 * TOTP doğrulanmadan hiçbir hesap oluşturulmaz.
 */
export async function createMemberAccount(
  db: Db,
  input: {
    fullName: string;
    email: string;
    phone: string | null;
    passwordHash: string;
    totpSecret: string;
    totpStep: number;
    role: Role;
    createdBy: string | null;
    reason: string;
  },
): Promise<{ userId: string; memberId: string; recoveryCodes: string[] }> {
  const at = now();
  const u = await one<{ id: string }>(
    db,
    `insert into users (full_name, email, phone, password_hash, password_changed_at, status, created_at, created_by)
     values ($1, $2, $3, $4, $5, 'aktif', $5, $6) returning id`,
    [input.fullName.trim(), input.email, input.phone, input.passwordHash, at, input.createdBy],
  );
  await db.query(
    "insert into totp_factors (user_id, secret_enc, verified_at, last_used_step, created_at) values ($1, $2, $3, $4, $3)",
    [u.id, encryptSecret(input.totpSecret), at, input.totpStep],
  );
  const m = await one<{ id: string }>(
    db,
    "insert into members (user_id, status, joined_at, created_at, created_by) values ($1, 'aktif', $2, $2, $3) returning id",
    [u.id, at, input.createdBy],
  );
  await db.query(
    "insert into member_status_history (member_id, from_status, to_status, changed_at, changed_by, reason) values ($1, null, 'aktif', $2, $3, $4)",
    [m.id, at, input.createdBy, input.reason],
  );
  await db.query(
    "insert into member_roles (member_id, role, valid_from, assigned_by, reason) values ($1, $2, $3, $4, $5)",
    [m.id, input.role, at, input.createdBy, input.reason],
  );
  const recoveryCodes = await issueRecoveryCodes(db, u.id);
  return { userId: u.id, memberId: m.id, recoveryCodes };
}
