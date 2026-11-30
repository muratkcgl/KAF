/**
 * Senaryo 19 – yetkisiz kullanıcı: her yönetim işlemi sunucu tarafında, arayüzden bağımsız
 * olarak reddedilmeli. Bu testler servis fonksiyonlarını doğrudan çağırır (arayüz yokmuş gibi).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { advanceClockForTests } from "../src/lib/server/clock";
import { closePool, withDb } from "../src/lib/server/db";
import { loadAuthority, requireCapability } from "../src/lib/server/authz/roles";
import { createInvitation, listInvitations, revokeInvitation } from "../src/lib/server/members/invitations";
import { approveApplication, createApplicationLink, listApplications, rejectApplication } from "../src/lib/server/members/applications";
import { assignRole, grantPermission, revokePermission, setUserAccess } from "../src/lib/server/members/admin";
import { auditLogPage, getMemberDetail, listMembers } from "../src/lib/server/members/queries";
import type { Actor } from "../src/lib/server/actor";
import { createMainAdmin, freshDatabase, inviteMember, login, makeDeputy, stepUpNow, uniqueEmail, type TestUser } from "./support/fixtures";

let admin: TestUser;
let adminActor: Actor;
let member: TestUser;
let memberActor: Actor;
let deputy: TestUser;
let deputyActor: Actor;

beforeAll(async () => {
  await freshDatabase();
  admin = await createMainAdmin();
  adminActor = (await login(admin)).actor;
  member = await inviteMember(adminActor, admin.secret, "Normal Üye");
  deputy = await inviteMember(adminActor, admin.secret, "Yardımcı Kuzen");
  await makeDeputy(adminActor, admin.secret, deputy.memberId);
  memberActor = (await login(member)).actor;
  deputyActor = (await login(deputy)).actor;
});
afterAll(closePool);

const FAKE_ID = "00000000-0000-0000-0000-000000000000";

describe("normal üye hiçbir yönetim işlemi yapamaz (TOTP'yi yeniden doğrulamış olsa bile)", () => {
  it.each([
    ["davet oluşturma", (a: Actor) => createInvitation(a, { email: uniqueEmail(), fullName: "Kaçak Davet" })],
    ["davet listesi", (a: Actor) => listInvitations(a)],
    ["davet iptali", (a: Actor) => revokeInvitation(a, FAKE_ID, "deneme")],
    ["başvuru bağlantısı", (a: Actor) => createApplicationLink(a, { label: "x", days: 1, maxUses: null })],
    ["başvuru listesi", (a: Actor) => listApplications(a)],
    ["başvuru onayı", (a: Actor) => approveApplication(a, FAKE_ID)],
    ["başvuru reddi", (a: Actor) => rejectApplication(a, FAKE_ID, "deneme")],
    ["rol atama", (a: Actor) => assignRole(a, deputy.memberId, "uye", "darbe girişimi")],
    ["kendine yardımcı yöneticilik", (a: Actor) => assignRole(a, member.memberId, "yardimci_yonetici", "kendime")],
    ["yetki verme", (a: Actor) => grantPermission(a, deputy.memberId, { permission: "odeme_kontrolu", validUntil: null, reason: "deneme" })],
    ["yetki geri alma", (a: Actor) => revokePermission(a, FAKE_ID, "deneme")],
    ["erişimi askıya alma", (a: Actor) => setUserAccess(a, deputy.memberId, "askida", "deneme")],
    ["denetim kaydı", (a: Actor) => auditLogPage(a)],
    ["üye ayrıntısı", (a: Actor) => getMemberDetail(a, deputy.memberId)],
  ])("%s reddedilir", async (_name, fn) => {
    await stepUpNow(memberActor, member.secret);
    await expect(fn(memberActor)).rejects.toThrow(/yetkiniz yok/);
  });

  it("üye listesini görür ama başkalarının e-postasını görmez", async () => {
    const rows = await listMembers(memberActor);
    expect(rows.length).toBe(3);
    expect(rows.every((r) => r.email === null && r.user_status === null)).toBe(true);
  });
});

describe("yardımcı yönetici sınırları", () => {
  it("üye kabul edemez, rol ve yetki atayamaz", async () => {
    await stepUpNow(deputyActor, deputy.secret);
    await expect(createInvitation(deputyActor, { email: uniqueEmail(), fullName: "X Y" })).rejects.toThrow(/yetkiniz yok/);
    await expect(assignRole(deputyActor, member.memberId, "yardimci_yonetici", "deneme")).rejects.toThrow(/yetkiniz yok/);
    await expect(grantPermission(deputyActor, deputy.memberId, { permission: "odeme_kontrolu", validUntil: null, reason: "kendime" })).rejects.toThrow(/yetkiniz yok/);
    await expect(setUserAccess(deputyActor, member.memberId, "askida", "deneme")).rejects.toThrow(/yetkiniz yok/);
  });

  it("denetim kaydını görebilir", async () => {
    const page = await auditLogPage(deputyActor);
    expect(page.rows.length).toBeGreaterThan(0);
    expect(page.chain.ok).toBe(true);
  });

  it("verilmemiş görev yetkisini kullanamaz; verilen süreli yetki süre bitince kendiliğinden düşer", async () => {
    await expect(withDb((db) => requireCapability(db, deputyActor, "odeme_kontrolu"))).rejects.toThrow(/yetkiniz yok/);
    await stepUpNow(adminActor, admin.secret);
    const until = new Date(Date.now() + 3 * 86400_000 + 3600_000);
    await grantPermission(adminActor, deputy.memberId, { permission: "odeme_kontrolu", validUntil: until, reason: "Tatil boyunca" });
    await expect(withDb((db) => requireCapability(db, deputyActor, "odeme_kontrolu"))).resolves.toBeTruthy();
    advanceClockForTests(4 * 86400_000);
    await expect(withDb((db) => requireCapability(db, deputyActor, "odeme_kontrolu"))).rejects.toThrow(/yetkiniz yok/);
    adminActor = (await login(admin)).actor;
    deputyActor = (await login(deputy)).actor;
    memberActor = (await login(member)).actor;
  });

  it("geri alınan yetki hemen etkisiz olur", async () => {
    await stepUpNow(adminActor, admin.secret);
    const id = await grantPermission(adminActor, deputy.memberId, { permission: "islem_dogrulama", validUntil: null, reason: "Görev" });
    await expect(withDb((db) => requireCapability(db, deputyActor, "islem_dogrulama"))).resolves.toBeTruthy();
    await revokePermission(adminActor, id, "Görev bitti");
    await expect(withDb((db) => requireCapability(db, deputyActor, "islem_dogrulama"))).rejects.toThrow(/yetkiniz yok/);
  });
});

describe("ana yönetici sınırları", () => {
  it("kritik işlemler TOTP yeniden doğrulaması olmadan reddedilir", async () => {
    advanceClockForTests(6 * 60_000);
    adminActor = (await login(admin)).actor;
    await expect(createInvitation(adminActor, { email: uniqueEmail(), fullName: "X Y" })).rejects.toThrow(/yeniden girmeniz/);
    await expect(assignRole(adminActor, member.memberId, "yardimci_yonetici", "deneme")).rejects.toThrow(/yeniden girmeniz/);
    await expect(grantPermission(adminActor, deputy.memberId, { permission: "ekstre_inceleme", validUntil: null, reason: "x y z" })).rejects.toThrow(/yeniden girmeniz/);
    await expect(setUserAccess(adminActor, member.memberId, "askida", "deneme")).rejects.toThrow(/yeniden girmeniz/);
  });

  it("kendi rolünü değiştiremez, kendine yetki veremez, kendini askıya alamaz", async () => {
    await stepUpNow(adminActor, admin.secret);
    await expect(assignRole(adminActor, admin.memberId, "uye", "deneme")).rejects.toThrow(/Kendi rolünüzü/);
    await expect(setUserAccess(adminActor, admin.memberId, "askida", "deneme")).rejects.toThrow(/Kendi erişiminizi/);
  });

  it("görev yetkisi yalnızca yardımcı yöneticiye verilir", async () => {
    await stepUpNow(adminActor, admin.secret);
    await expect(grantPermission(adminActor, member.memberId, { permission: "odeme_kontrolu", validUntil: null, reason: "deneme" })).rejects.toThrow(/yalnızca yardımcı yöneticiye/);
  });

  it("yardımcı yöneticilikten alınan kişinin bütün görev yetkileri kapanır", async () => {
    await stepUpNow(adminActor, admin.secret);
    await grantPermission(adminActor, deputy.memberId, { permission: "fiziki_sayim_onayi", validUntil: null, reason: "Sayım" });
    await assignRole(adminActor, deputy.memberId, "uye", "Görev değişikliği");
    const a = await withDb((db) => loadAuthority(db, deputy.memberId));
    expect(a?.role).toBe("uye");
    expect(a?.permissions.size).toBe(0);
  });

  it("geçersiz rol adı reddedilir (ana yönetici bu yolla atanamaz)", async () => {
    await stepUpNow(adminActor, admin.secret);
    await expect(assignRole(adminActor, member.memberId, "ana_yonetici", "darbe")).rejects.toThrow();
  });
});

describe("oturumsuz / geçersiz kimlik", () => {
  it("üyeliği olmayan veya uydurma kimlik hiçbir şeye erişemez", async () => {
    const ghost: Actor = { userId: FAKE_ID, sessionId: FAKE_ID, memberId: null, steppedUpAt: null, ip: null, userAgent: null };
    await expect(listMembers(ghost)).rejects.toThrow(/yetkiniz yok/);
    await expect(listInvitations(ghost)).rejects.toThrow(/yetkiniz yok/);
    await expect(auditLogPage(ghost)).rejects.toThrow(/yetkiniz yok/);
  });
});
