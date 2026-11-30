import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { advanceClockForTests } from "../src/lib/server/clock";
import { closePool, maybeOne, withDb } from "../src/lib/server/db";
import { loginWithPassword } from "../src/lib/server/auth/login";
import { acceptInvitation, createInvitation, prepareInvitationAcceptance, revokeInvitation } from "../src/lib/server/members/invitations";
import {
  approveApplication,
  createApplicationLink,
  isApplicationLinkUsable,
  listApplications,
  rejectApplication,
  submitApplication,
} from "../src/lib/server/members/applications";
import type { Actor } from "../src/lib/server/actor";
import { createMainAdmin, freshDatabase, login, META, nextCode, stepUpNow, STRONG_PASSWORD, uniqueEmail, type TestUser } from "./support/fixtures";

let admin: TestUser;
let actor: Actor;

beforeAll(async () => {
  await freshDatabase();
  admin = await createMainAdmin();
  actor = (await login(admin)).actor;
});
afterAll(closePool);

const tokenOf = (url: string, part: string) => url.split(`/${part}/`)[1]!;

async function invite(email = uniqueEmail(), fullName = "Ayşe Kuzen") {
  await stepUpNow(actor, admin.secret);
  const inv = await createInvitation(actor, { email, fullName });
  return { email, token: tokenOf(inv.url, "davet"), id: inv.id };
}

describe("davet ile üyelik", () => {
  it("davet kabul edilince TOTP'li hesap ve aktif üyelik oluşur", async () => {
    const { email, token } = await invite();
    const view = await prepareInvitationAcceptance(token);
    expect(view?.email).toBe(email);
    expect(view?.qrDataUrl.startsWith("data:image/png;base64,")).toBe(true);
    // Sayfa yenilenirse aynı TOTP anahtarı gösterilir.
    expect((await prepareInvitationAcceptance(token))?.totpSecret).toBe(view!.totpSecret);
    const res = await acceptInvitation(token, { password: STRONG_PASSWORD, passwordConfirm: STRONG_PASSWORD, code: await nextCode(view!.totpSecret) }, META);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.recoveryCodes).toHaveLength(10);
    const row = await withDb((db) =>
      maybeOne<{ status: string; role: string }>(
        db,
        "select m.status, r.role from users u join members m on m.user_id = u.id join member_roles r on r.member_id = m.id and r.valid_to is null where u.email = $1",
        [email],
      ),
    );
    expect(row).toEqual({ status: "aktif", role: "uye" });
    expect((await login({ email, password: STRONG_PASSWORD, secret: view!.totpSecret })).actor.memberId).toBeTruthy();
  });

  it("davet ikinci kez kullanılamaz", async () => {
    const { token } = await invite();
    const view = await prepareInvitationAcceptance(token);
    const input = { password: STRONG_PASSWORD, passwordConfirm: STRONG_PASSWORD, code: await nextCode(view!.totpSecret) };
    expect((await acceptInvitation(token, input, META)).ok).toBe(true);
    expect((await acceptInvitation(token, { ...input, code: await nextCode(view!.totpSecret) }, META)).ok).toBe(false);
    expect(await prepareInvitationAcceptance(token)).toBeNull();
  });

  it("yanlış TOTP kodu ile hesap oluşmaz", async () => {
    const { email, token } = await invite();
    await prepareInvitationAcceptance(token);
    const r = await acceptInvitation(token, { password: STRONG_PASSWORD, passwordConfirm: STRONG_PASSWORD, code: "000000" }, META);
    expect(r.ok).toBe(false);
    expect(await withDb((db) => maybeOne(db, "select 1 from users where email = $1", [email]))).toBeNull();
  });

  it("zayıf veya eşleşmeyen şifre reddedilir", async () => {
    const { token } = await invite();
    const view = await prepareInvitationAcceptance(token);
    const code = await nextCode(view!.totpSecret);
    expect(await acceptInvitation(token, { password: "kısa", passwordConfirm: "kısa", code }, META)).toMatchObject({ ok: false, message: expect.stringMatching(/12/) });
    expect(await acceptInvitation(token, { password: "galatasaray1905", passwordConfirm: "galatasaray1905", code }, META)).toMatchObject({ ok: false, message: expect.stringMatching(/yaygın/) });
    expect(await acceptInvitation(token, { password: STRONG_PASSWORD, passwordConfirm: STRONG_PASSWORD + "x", code }, META)).toMatchObject({ ok: false, message: expect.stringMatching(/aynı değil/) });
  });

  it("süresi dolan davet kullanılamaz", async () => {
    const { token } = await invite();
    advanceClockForTests(8 * 86400_000);
    expect(await prepareInvitationAcceptance(token)).toBeNull();
    actor = (await login(admin)).actor; // saat ilerlediği için yeni oturum
  });

  it("iptal edilen davet kullanılamaz; aynı adrese açık davet varken ikinci davet oluşturulamaz", async () => {
    const { email, token, id } = await invite();
    await stepUpNow(actor, admin.secret);
    await expect(createInvitation(actor, { email, fullName: "Tekrar" })).rejects.toThrow(/henüz kullanılmamış bir davet/);
    await revokeInvitation(actor, id, "Yanlış adres");
    expect(await prepareInvitationAcceptance(token)).toBeNull();
    await stepUpNow(actor, admin.secret);
    await expect(createInvitation(actor, { email, fullName: "Tekrar" })).resolves.toBeTruthy();
  });

  it("mevcut üyenin adresine davet gönderilemez", async () => {
    await stepUpNow(actor, admin.secret);
    await expect(createInvitation(actor, { email: admin.email, fullName: "Kopya" })).rejects.toThrow(/zaten var/);
  });
});

describe("başvuru bağlantısı ile üyelik", () => {
  async function newLink(maxUses: number | null = null) {
    await stepUpNow(actor, admin.secret);
    const l = await createApplicationLink(actor, { label: "Aile grubu", days: 7, maxUses });
    return tokenOf(l.url, "basvuru");
  }

  it("başvuru → onay → davet → hesap", async () => {
    const token = await newLink();
    const email = uniqueEmail("basvuran");
    expect(await submitApplication(token, { fullName: "Mehmet Kuzen", email, phone: "05550000000", message: "Merhaba" }, { ...META, ip: "10.2.0.1" })).toEqual({ ok: true });
    const app = (await listApplications(actor)).find((a) => a.email === email)!;
    expect(app.status).toBe("bekliyor");
    // Onaylanmadan giriş yapılamaz (hesap yok).
    expect((await loginWithPassword({ email, password: STRONG_PASSWORD, meta: META })).ok).toBe(false);
    await stepUpNow(actor, admin.secret);
    const inv = await approveApplication(actor, app.id);
    const invToken = tokenOf(inv.url, "davet");
    const view = await prepareInvitationAcceptance(invToken);
    expect(view?.fullName).toBe("Mehmet Kuzen");
    const res = await acceptInvitation(invToken, { password: STRONG_PASSWORD, passwordConfirm: STRONG_PASSWORD, code: await nextCode(view!.totpSecret) }, META);
    expect(res.ok).toBe(true);
  });

  it("ret gerekçesiz yapılamaz; reddedilen başvuru onaylanamaz", async () => {
    const token = await newLink();
    const email = uniqueEmail("ret");
    await submitApplication(token, { fullName: "Tanımadığımız Kişi", email }, { ...META, ip: "10.2.0.2" });
    const app = (await listApplications(actor)).find((a) => a.email === email)!;
    await expect(rejectApplication(actor, app.id, "")).rejects.toThrow();
    await rejectApplication(actor, app.id, "Aile dışından");
    await stepUpNow(actor, admin.secret);
    await expect(approveApplication(actor, app.id)).rejects.toThrow(/bulunamadı/);
  });

  it("kullanım sınırı dolan bağlantı kapanır", async () => {
    const token = await newLink(1);
    await submitApplication(token, { fullName: "Bir Kişi", email: uniqueEmail() }, { ...META, ip: "10.2.0.3" });
    expect(await isApplicationLinkUsable(token)).toBe(false);
    expect((await submitApplication(token, { fullName: "İki Kişi", email: uniqueEmail() }, { ...META, ip: "10.2.0.3" })).ok).toBe(false);
  });

  it("aynı IP'den saatte 5'ten fazla başvuru kabul edilmez", async () => {
    const token = await newLink();
    for (let i = 0; i < 5; i++) {
      expect((await submitApplication(token, { fullName: `Kişi ${i}`, email: uniqueEmail() }, { ...META, ip: "10.2.0.4" })).ok).toBe(true);
    }
    expect((await submitApplication(token, { fullName: "Altıncı", email: uniqueEmail() }, { ...META, ip: "10.2.0.4" })).ok).toBe(false);
  });

  it("geçersiz bağlantıyla başvuru yapılamaz", async () => {
    expect((await submitApplication("uydurma-belirtec", { fullName: "X Y", email: uniqueEmail() }, META)).ok).toBe(false);
  });
});
