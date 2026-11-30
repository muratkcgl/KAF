import { advanceClockForTests } from "../../src/lib/server/clock";
import { closePool, withTx } from "../../src/lib/server/db";
import { completeLogin, loginWithPassword } from "../../src/lib/server/auth/login";
import { resolveSession, stepUp } from "../../src/lib/server/auth/session";
import { hashPassword } from "../../src/lib/server/password";
import { currentTotp, newTotpSecret } from "../../src/lib/server/totp";
import { createMemberAccount } from "../../src/lib/server/members/create";
import { acceptInvitation, createInvitation, prepareInvitationAcceptance } from "../../src/lib/server/members/invitations";
import { assignRole } from "../../src/lib/server/members/admin";
import type { Actor, RequestMeta } from "../../src/lib/server/actor";
import { resetTestDatabase } from "./db";

export const META: RequestMeta = { ip: "10.0.0.1", userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0 Safari/537.36" };

export async function freshDatabase(): Promise<void> {
  await closePool();
  await resetTestDatabase({
    superuserUrl: process.env.TEST_SUPERUSER_URL!,
    ownerUrl: process.env.TEST_OWNER_DATABASE_URL!,
    dbName: process.env.TEST_DB_NAME!,
  });
}

/** Aynı kod iki kez kabul edilmediği için her kodda saati bir dilim ileri alır. */
export async function nextCode(secret: string): Promise<string> {
  advanceClockForTests(30_000);
  return currentTotp(secret);
}

export interface TestUser {
  email: string;
  password: string;
  secret: string;
  userId: string;
  memberId: string;
  recoveryCodes: string[];
}

let counter = 0;
export function uniqueEmail(prefix = "uye"): string {
  counter += 1;
  return `${prefix}${counter}-${Date.now()}@ornek.test`;
}

export const STRONG_PASSWORD = "Kuzen-Fonu-Deneme-2026!";

export async function createMainAdmin(): Promise<TestUser> {
  const secret = newTotpSecret();
  const email = uniqueEmail("ana");
  const r = await withTx(async (db) =>
    createMemberAccount(db, {
      fullName: "Ana Yönetici",
      email,
      phone: null,
      passwordHash: await hashPassword(STRONG_PASSWORD),
      totpSecret: secret,
      totpStep: 0,
      role: "ana_yonetici",
      createdBy: null,
      reason: "Test kurulumu",
    }),
  );
  return { email, password: STRONG_PASSWORD, secret, ...r };
}

export async function login(user: { email: string; password: string; secret: string }, meta: RequestMeta = META) {
  const p = await loginWithPassword({ email: user.email, password: user.password, meta });
  if (!p.ok) throw new Error(`Şifre adımı başarısız: ${p.message}`);
  const f = await completeLogin({ pendingToken: p.pendingToken, method: "totp", code: await nextCode(user.secret), deviceToken: null, meta });
  if (!f.ok) throw new Error(`TOTP adımı başarısız: ${f.message}`);
  const actor = await resolveSession(f.sessionToken, meta);
  if (!actor) throw new Error("Oturum çözülemedi");
  return { actor, token: f.sessionToken, deviceToken: f.deviceToken };
}

export async function stepUpNow(actor: Actor, secret: string): Promise<Actor> {
  const r = await stepUp(actor, await nextCode(secret));
  if (!r.ok) throw new Error(`Adım doğrulama başarısız: ${r.message}`);
  return actor;
}

/** Davet + kabul ile normal üye oluşturur. */
export async function inviteMember(admin: Actor, adminSecret: string, fullName = "Deneme Üye"): Promise<TestUser> {
  await stepUpNow(admin, adminSecret);
  const email = uniqueEmail();
  const inv = await createInvitation(admin, { email, fullName });
  const token = inv.url.split("/davet/")[1]!;
  const view = await prepareInvitationAcceptance(token);
  if (!view) throw new Error("Davet bulunamadı");
  const res = await acceptInvitation(
    token,
    { password: STRONG_PASSWORD, passwordConfirm: STRONG_PASSWORD, code: await nextCode(view.totpSecret) },
    META,
  );
  if (!res.ok) throw new Error(`Kabul başarısız: ${res.message}`);
  const { maybeOne, withDb } = await import("../../src/lib/server/db");
  const ids = await withDb((db) =>
    maybeOne<{ user_id: string; member_id: string }>(
      db,
      "select u.id as user_id, m.id as member_id from users u join members m on m.user_id = u.id where u.email = $1",
      [email],
    ),
  );
  return { email, password: STRONG_PASSWORD, secret: view.totpSecret, userId: ids!.user_id, memberId: ids!.member_id, recoveryCodes: res.recoveryCodes };
}

export async function makeDeputy(admin: Actor, adminSecret: string, memberId: string): Promise<void> {
  await stepUpNow(admin, adminSecret);
  await assignRole(admin, memberId, "yardimci_yonetici", "Test için yardımcı yönetici");
}
