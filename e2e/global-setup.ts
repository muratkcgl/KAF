import { writeFileSync } from "node:fs";
import path from "node:path";

export const FIXTURE_FILE = path.join(process.cwd(), "e2e", ".fixture.json");

export default async function globalSetup() {
  const superuserUrl = process.env.TEST_SUPERUSER_URL ?? "postgres://postgres@localhost:5432/postgres";
  const ownerUrl = process.env.E2E_OWNER_DATABASE_URL ?? "postgres://kaf_owner:owner_dev@localhost:5432/kaf_e2e";
  process.env.DATABASE_URL = process.env.E2E_APP_DATABASE_URL ?? "postgres://kaf_app:app_dev@localhost:5432/kaf_e2e";
  process.env.KAF_ENV = "test";
  process.env.KAF_BASE_URL = "http://localhost:3100";
  process.env.KAF_ENCRYPTION_KEY = "a2FmLWUyZS1hbmFodGFyaS15YWxuaXpjYS10ZXN0ISE=";

  const { resetTestDatabase } = await import("../tests/support/db");
  await resetTestDatabase({ superuserUrl, ownerUrl, dbName: "kaf_e2e" });

  const { withTx, closePool } = await import("../src/lib/server/db");
  const { createMemberAccount } = await import("../src/lib/server/members/create");
  const { hashPassword } = await import("../src/lib/server/password");
  const { newTotpSecret } = await import("../src/lib/server/totp");
  const secret = newTotpSecret();
  const admin = { email: "ana.yonetici@ornek.test", password: "Uzun-Ve-Guclu-Sifre-2026", name: "Ana Yönetici", secret };
  const adminIds = await withTx(async (db) =>
    createMemberAccount(db, {
      fullName: admin.name,
      email: admin.email,
      phone: null,
      passwordHash: await hashPassword(admin.password),
      totpSecret: secret,
      totpStep: 0,
      role: "ana_yonetici",
      createdBy: null,
      reason: "E2E kurulumu",
    }),
  );
  // Çift onay akışları için görev yetkili bir yardımcı yönetici (yetkiyi ana yönetici vermiş sayılır).
  const deputy = { email: "yardimci@ornek.test", password: "Baska-Uzun-Sifre-2026!", name: "Yardımcı Yönetici", secret: newTotpSecret() };
  await withTx(async (db) => {
    const d = await createMemberAccount(db, {
      fullName: deputy.name,
      email: deputy.email,
      phone: null,
      passwordHash: await hashPassword(deputy.password),
      totpSecret: deputy.secret,
      totpStep: 0,
      role: "yardimci_yonetici",
      createdBy: adminIds.userId,
      reason: "E2E kurulumu",
    });
    for (const code of ["odeme_kontrolu", "islem_dogrulama", "manuel_fiyat_girisi"]) {
      await db.query(
        "insert into member_permissions (member_id, permission_code, granted_by, reason) values ($1, $2, $3, 'E2E kurulumu')",
        [d.memberId, code, adminIds.userId],
      );
    }
  });
  await closePool();
  writeFileSync(FIXTURE_FILE, JSON.stringify({ admin, deputy }));
  writeFileSync(path.join(process.cwd(), "e2e", ".steps.json"), "{}");
}
