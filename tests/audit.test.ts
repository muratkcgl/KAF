/** Kabul ölçütü: her yönetim işlemi denetim kaydına düşer ve zincir sağlam kalır. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, many, withDb } from "../src/lib/server/db";
import { verifyAuditChain } from "../src/lib/server/audit";
import { createInvitation, revokeInvitation } from "../src/lib/server/members/invitations";
import { approveApplication, createApplicationLink, listApplications, rejectApplication, revokeApplicationLink, submitApplication } from "../src/lib/server/members/applications";
import { assignRole, grantPermission, revokePermission, setUserAccess } from "../src/lib/server/members/admin";
import { changePassword, regenerateRecoveryCodes } from "../src/lib/server/members/account";
import type { Actor } from "../src/lib/server/actor";
import { createMainAdmin, freshDatabase, inviteMember, login, META, stepUpNow, uniqueEmail, type TestUser } from "./support/fixtures";

let admin: TestUser;
let a: Actor;

beforeAll(async () => {
  await freshDatabase();
  admin = await createMainAdmin();
  a = (await login(admin)).actor;
});
afterAll(closePool);

async function lastAudit(action: string) {
  const rows = await withDb((db) =>
    many<{ actor_user_id: string | null; entity_id: string | null; reason: string | null; old_value: unknown; new_value: unknown }>(
      db,
      "select actor_user_id, entity_id, reason, old_value, new_value from audit_log where action = $1 order by seq desc limit 1",
      [action],
    ),
  );
  return rows[0];
}

describe("denetim kaydı kapsamı", () => {
  it("her yönetim işlemi kim, ne, eski/yeni değer ve gerekçe ile kaydedilir", async () => {
    const step = () => stepUpNow(a, admin.secret);

    await step();
    const inv = await createInvitation(a, { email: uniqueEmail(), fullName: "Davetli Bir" });
    expect(await lastAudit("davet_olusturuldu")).toMatchObject({ actor_user_id: admin.userId, entity_id: inv.id });

    await revokeInvitation(a, inv.id, "Vazgeçildi");
    expect(await lastAudit("davet_iptal_edildi")).toMatchObject({ actor_user_id: admin.userId, reason: "Vazgeçildi" });

    await step();
    const link = await createApplicationLink(a, { label: "Bağlantı", days: 3, maxUses: 10 });
    expect(await lastAudit("basvuru_baglantisi_olusturuldu")).toMatchObject({ actor_user_id: admin.userId, entity_id: link.id });

    const token = link.url.split("/basvuru/")[1]!;
    const e1 = uniqueEmail();
    const e2 = uniqueEmail();
    await submitApplication(token, { fullName: "Başvuran Bir", email: e1 }, META);
    await submitApplication(token, { fullName: "Başvuran İki", email: e2 }, META);
    expect(await lastAudit("basvuru_alindi")).toMatchObject({ actor_user_id: null });
    const apps = await listApplications(a);

    await step();
    await approveApplication(a, apps.find((x) => x.email === e1)!.id);
    expect(await lastAudit("basvuru_onaylandi")).toMatchObject({ actor_user_id: admin.userId, new_value: { status: "onaylandi" } });

    await rejectApplication(a, apps.find((x) => x.email === e2)!.id, "Tanınmıyor");
    expect(await lastAudit("basvuru_reddedildi")).toMatchObject({ reason: "Tanınmıyor" });

    await revokeApplicationLink(a, link.id);
    expect(await lastAudit("basvuru_baglantisi_iptal_edildi")).toMatchObject({ actor_user_id: admin.userId });

    const m = await inviteMember(a, admin.secret, "Kayıt Üye");
    expect(await lastAudit("davet_kabul_edildi")).toMatchObject({ actor_user_id: m.userId, entity_id: m.memberId });

    await step();
    await assignRole(a, m.memberId, "yardimci_yonetici", "Yardım için");
    expect(await lastAudit("rol_degistirildi")).toMatchObject({
      actor_user_id: admin.userId,
      old_value: { role: "uye" },
      new_value: { role: "yardimci_yonetici" },
      reason: "Yardım için",
    });

    const grant = await grantPermission(a, m.memberId, { permission: "ekstre_inceleme", validUntil: null, reason: "Ekstreler" });
    expect(await lastAudit("yetki_verildi")).toMatchObject({ new_value: { grant_id: grant, permission: "ekstre_inceleme" }, reason: "Ekstreler" });

    await revokePermission(a, grant, "Bitti");
    expect(await lastAudit("yetki_geri_alindi")).toMatchObject({ reason: "Bitti" });

    await setUserAccess(a, m.memberId, "askida", "Güvenlik");
    expect(await lastAudit("erisim_askiya_alindi")).toMatchObject({ old_value: { status: "aktif" }, new_value: { status: "askida" } });
    await setUserAccess(a, m.memberId, "aktif", "Sorun çözüldü");
    expect(await lastAudit("erisim_acildi")).toBeTruthy();

    await regenerateRecoveryCodes(a);
    expect(await lastAudit("kurtarma_kodlari_yenilendi")).toMatchObject({ actor_user_id: admin.userId });
    await changePassword(a, { current: admin.password, next: "Baska-Guclu-Sifre-2027", confirm: "Baska-Guclu-Sifre-2027" });
    expect(await lastAudit("sifre_degistirildi")).toMatchObject({ actor_user_id: admin.userId });

    expect(await withDb(verifyAuditChain)).toEqual({ ok: true });
  });

  it("işlem başarısız olursa denetim kaydı da yazılmaz (aynı veritabanı işlemi)", async () => {
    const before = await withDb((db) => many<{ n: number }>(db, "select count(*)::int as n from audit_log"));
    await stepUpNow(a, admin.secret);
    await expect(createInvitation(a, { email: admin.email, fullName: "Kopya" })).rejects.toThrow();
    const after = await withDb((db) => many<{ n: number }>(db, "select count(*)::int as n from audit_log"));
    expect(after[0]!.n).toBe(before[0]!.n);
  });
});
