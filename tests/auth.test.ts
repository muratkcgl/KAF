import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { advanceClockForTests } from "../src/lib/server/clock";
import { closePool, many, maybeOne, withDb } from "../src/lib/server/db";
import { completeLogin, loginWithPassword } from "../src/lib/server/auth/login";
import {
  listMyDevices,
  logout,
  myLoginHistory,
  resolveSession,
  revokeMyDevice,
  revokeMySession,
  stepUp,
} from "../src/lib/server/auth/session";
import { changePassword, regenerateRecoveryCodes } from "../src/lib/server/members/account";
import { setUserAccess } from "../src/lib/server/members/admin";
import { currentTotp } from "../src/lib/server/totp";
import type { RequestMeta } from "../src/lib/server/actor";
import { createMainAdmin, freshDatabase, inviteMember, login, META, nextCode, stepUpNow, STRONG_PASSWORD, type TestUser } from "./support/fixtures";

let admin: TestUser;
let ipCounter = 10;
/** Her testte farklı IP: IP kilidi testleri birbirini etkilemesin. */
let meta: RequestMeta;

beforeAll(async () => {
  await freshDatabase();
  admin = await createMainAdmin();
});
beforeEach(() => {
  ipCounter += 1;
  meta = { ip: `10.0.1.${ipCounter}`, userAgent: META.userAgent };
});
afterAll(closePool);

async function newMember(): Promise<TestUser> {
  const { actor } = await login(admin, meta);
  return inviteMember(actor, admin.secret);
}

describe("TOTP zorunluluğu", () => {
  it("yalnızca şifreyle tam oturum açılamaz", async () => {
    const p = await loginWithPassword({ email: admin.email, password: admin.password, meta });
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    // Bekleyen (şifre doğrulanmış) belirteç, sayfa erişimi için geçerli oturum sayılmaz.
    expect(await resolveSession(p.pendingToken, meta)).toBeNull();
  });

  it("hatalı TOTP kodu oturum açmaz", async () => {
    const p = await loginWithPassword({ email: admin.email, password: admin.password, meta });
    if (!p.ok) throw new Error();
    const f = await completeLogin({ pendingToken: p.pendingToken, method: "totp", code: "000000", deviceToken: null, meta });
    expect(f.ok).toBe(false);
  });

  it("aynı TOTP kodu ikinci kez kullanılamaz", async () => {
    advanceClockForTests(30_000);
    const code = await currentTotp(admin.secret);
    const p1 = await loginWithPassword({ email: admin.email, password: admin.password, meta });
    if (!p1.ok) throw new Error();
    expect((await completeLogin({ pendingToken: p1.pendingToken, method: "totp", code, deviceToken: null, meta })).ok).toBe(true);
    const p2 = await loginWithPassword({ email: admin.email, password: admin.password, meta });
    if (!p2.ok) throw new Error();
    expect((await completeLogin({ pendingToken: p2.pendingToken, method: "totp", code, deviceToken: null, meta })).ok).toBe(false);
  });

  it("TOTP adımı 5 dakika içinde tamamlanmazsa yeniden giriş gerekir", async () => {
    const p = await loginWithPassword({ email: admin.email, password: admin.password, meta });
    if (!p.ok) throw new Error();
    advanceClockForTests(6 * 60_000);
    const f = await completeLogin({ pendingToken: p.pendingToken, method: "totp", code: await currentTotp(admin.secret), deviceToken: null, meta });
    expect(f).toMatchObject({ ok: false, restart: true });
  });

  it("şifre adımında hesap var/yok ayrımı yapılmaz", async () => {
    const a = await loginWithPassword({ email: admin.email, password: "yanlis-sifre-123456", meta });
    const b = await loginWithPassword({ email: "olmayan@ornek.test", password: "yanlis-sifre-123456", meta });
    expect(a).toEqual(b);
  });
});

describe("kurtarma kodları", () => {
  it("kurtarma kodu bir kez kullanılır, sonra geçersizdir", async () => {
    const m = await newMember();
    const code = m.recoveryCodes[0]!;
    const p1 = await loginWithPassword({ email: m.email, password: m.password, meta });
    if (!p1.ok) throw new Error();
    const f1 = await completeLogin({ pendingToken: p1.pendingToken, method: "kurtarma", code: code.toLowerCase(), deviceToken: null, meta });
    expect(f1.ok).toBe(true);
    const p2 = await loginWithPassword({ email: m.email, password: m.password, meta });
    if (!p2.ok) throw new Error();
    expect((await completeLogin({ pendingToken: p2.pendingToken, method: "kurtarma", code, deviceToken: null, meta })).ok).toBe(false);
  });

  it("yenilenen kodlar eskileri geçersiz kılar ve TOTP yeniden doğrulaması ister", async () => {
    const m = await newMember();
    const { actor } = await login(m, meta);
    await expect(regenerateRecoveryCodes(actor)).rejects.toThrow(/yeniden girmeniz/);
    await stepUpNow(actor, m.secret);
    const fresh = await regenerateRecoveryCodes(actor);
    expect(fresh).toHaveLength(10);
    const p = await loginWithPassword({ email: m.email, password: m.password, meta });
    if (!p.ok) throw new Error();
    expect((await completeLogin({ pendingToken: p.pendingToken, method: "kurtarma", code: m.recoveryCodes[1]!, deviceToken: null, meta })).ok).toBe(false);
    const p2 = await loginWithPassword({ email: m.email, password: m.password, meta });
    if (!p2.ok) throw new Error();
    expect((await completeLogin({ pendingToken: p2.pendingToken, method: "kurtarma", code: fresh[0]!, deviceToken: null, meta })).ok).toBe(true);
  });
});

describe("kilitleme", () => {
  it("5 hatalı şifreden sonra hesap 15 dakika kilitlenir, doğru şifre de kabul edilmez", async () => {
    const m = await newMember();
    for (let i = 0; i < 4; i++) {
      const r = await loginWithPassword({ email: m.email, password: "yanlis-sifre-123456", meta });
      expect(r).toEqual({ ok: false, message: "E-posta veya şifre hatalı." });
    }
    const fifth = await loginWithPassword({ email: m.email, password: "yanlis-sifre-123456", meta });
    expect(fifth.ok).toBe(false);
    if (!fifth.ok) expect(fifth.message).toMatch(/15 dakika/);
    const correct = await loginWithPassword({ email: m.email, password: m.password, meta });
    expect(correct.ok).toBe(false);
    advanceClockForTests(16 * 60_000);
    expect((await loginWithPassword({ email: m.email, password: m.password, meta })).ok).toBe(true);
  });

  it("tekrarlayan kilitlerde süre iki katına çıkar", async () => {
    const m = await newMember();
    for (let i = 0; i < 5; i++) await loginWithPassword({ email: m.email, password: "yanlis-sifre-123456", meta });
    advanceClockForTests(16 * 60_000);
    for (let i = 0; i < 4; i++) await loginWithPassword({ email: m.email, password: "yanlis-sifre-123456", meta });
    const r = await loginWithPassword({ email: m.email, password: "yanlis-sifre-123456", meta });
    if (r.ok) throw new Error();
    expect(r.message).toMatch(/30 dakika/);
  });

  it("hatalı TOTP denemeleri de kilide sayılır", async () => {
    const m = await newMember();
    for (let i = 0; i < 5; i++) {
      const p = await loginWithPassword({ email: m.email, password: m.password, meta });
      if (!p.ok) break;
      await completeLogin({ pendingToken: p.pendingToken, method: "totp", code: "123456", deviceToken: null, meta });
    }
    const after = await loginWithPassword({ email: m.email, password: m.password, meta });
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.message).toMatch(/dakika/);
  });

  it("aynı IP'den farklı hesaplara 20 hatalı denemede IP kilitlenir", async () => {
    for (let i = 0; i < 20; i++) await loginWithPassword({ email: `yok${i}@ornek.test`, password: "yanlis-sifre-123456", meta });
    const r = await loginWithPassword({ email: admin.email, password: admin.password, meta });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toMatch(/dakika/);
    // Başka IP'den giriş etkilenmez.
    expect((await loginWithPassword({ email: admin.email, password: admin.password, meta: { ...meta, ip: "10.9.9.9" } })).ok).toBe(true);
  });
});

describe("oturumlar ve cihazlar", () => {
  it("30 dakika hareketsiz kalan oturum kapanır", async () => {
    const m = await newMember();
    const { token } = await login(m, meta);
    advanceClockForTests(31 * 60_000);
    expect(await resolveSession(token, meta)).toBeNull();
  });

  it("oturum en fazla 12 saat sürer", async () => {
    const m = await newMember();
    const { token } = await login(m, meta);
    for (let i = 0; i < 25; i++) {
      advanceClockForTests(29 * 60_000);
      if (!(await resolveSession(token, meta))) break;
    }
    expect(await resolveSession(token, meta)).toBeNull();
  });

  it("çıkış yapınca oturum geçersiz olur", async () => {
    const m = await newMember();
    const { actor, token } = await login(m, meta);
    await logout(actor);
    expect(await resolveSession(token, meta)).toBeNull();
  });

  it("yeni cihazdan girişte bildirim ve e-posta kuyruğa girer; tanınan cihazda girmez", async () => {
    const m = await newMember();
    const first = await login(m, meta);
    const count = () =>
      withDb((db) => maybeOne<{ n: number }>(db, "select count(*)::int as n from notifications where user_id = $1 and kind = 'yeni_cihaz'", [m.userId]));
    expect((await count())!.n).toBe(1);
    const p = await loginWithPassword({ email: m.email, password: m.password, meta });
    if (!p.ok) throw new Error();
    const f = await completeLogin({ pendingToken: p.pendingToken, method: "totp", code: await nextCode(m.secret), deviceToken: first.deviceToken, meta });
    expect(f.ok && f.newDevice).toBe(false);
    expect((await count())!.n).toBe(1);
    const emails = await withDb((db) => many(db, "select subject from email_outbox where to_email = $1 and subject like '%Yeni cihaz%'", [m.email]));
    expect(emails).toHaveLength(1);
  });

  it("cihaz kaldırılınca o cihazdaki oturum kapanır", async () => {
    const m = await newMember();
    const a = await login(m, meta);
    const b = await login(m, meta);
    const devices = await listMyDevices(b.actor);
    const deviceOfA = devices.find((d) => d.id !== undefined && d.id !== null);
    expect(devices.length).toBe(2);
    const aSession = await withDb((db) => maybeOne<{ device_id: string }>(db, "select device_id from sessions where id = $1", [a.actor.sessionId]));
    await revokeMyDevice(b.actor, aSession!.device_id);
    expect(await resolveSession(a.token, meta)).toBeNull();
    expect(await resolveSession(b.token, meta)).not.toBeNull();
    expect(deviceOfA).toBeDefined();
  });

  it("başkasının oturumu veya cihazı kapatılamaz", async () => {
    const m1 = await newMember();
    const m2 = await newMember();
    const s1 = await login(m1, meta);
    const s2 = await login(m2, meta);
    await expect(revokeMySession(s2.actor, s1.actor.sessionId)).rejects.toThrow(/bulunamadı/);
    const d1 = await withDb((db) => maybeOne<{ device_id: string }>(db, "select device_id from sessions where id = $1", [s1.actor.sessionId]));
    await expect(revokeMyDevice(s2.actor, d1!.device_id)).rejects.toThrow(/bulunamadı/);
    expect(await resolveSession(s1.token, meta)).not.toBeNull();
  });

  it("giriş geçmişi başarılı ve başarısız denemeleri gösterir", async () => {
    const m = await newMember();
    await loginWithPassword({ email: m.email, password: "yanlis-sifre-123456", meta });
    const { actor } = await login(m, meta);
    const types = (await myLoginHistory(actor)).map((e) => e.event_type);
    expect(types).toEqual(expect.arrayContaining(["sifre_hatali", "sifre_dogru", "totp_dogru", "yeni_cihaz"]));
  });
});

describe("adım-yukarı doğrulama ve şifre değişikliği", () => {
  it("adım doğrulaması 5 dakika geçerlidir", async () => {
    const m = await newMember();
    const { actor } = await login(m, meta);
    expect((await stepUp(actor, "000000")).ok).toBe(false);
    await stepUpNow(actor, m.secret);
    advanceClockForTests(6 * 60_000);
    await expect(regenerateRecoveryCodes(actor)).rejects.toThrow(/yeniden girmeniz/);
  });

  it("şifre değişince diğer oturumlar kapanır, eski şifre çalışmaz", async () => {
    const m = await newMember();
    const other = await login(m, meta);
    const { actor, token } = await login(m, meta);
    await stepUpNow(actor, m.secret);
    await expect(changePassword(actor, { current: "yanlis", next: "Yeni-Guclu-Sifre-77", confirm: "Yeni-Guclu-Sifre-77" })).rejects.toThrow(/Mevcut şifre/);
    await expect(changePassword(actor, { current: m.password, next: "password1234", confirm: "password1234" })).rejects.toThrow(/yaygın/);
    await changePassword(actor, { current: m.password, next: "Yeni-Guclu-Sifre-77", confirm: "Yeni-Guclu-Sifre-77" });
    expect(await resolveSession(other.token, meta)).toBeNull();
    expect(await resolveSession(token, meta)).not.toBeNull();
    expect((await loginWithPassword({ email: m.email, password: STRONG_PASSWORD, meta })).ok).toBe(false);
    expect((await loginWithPassword({ email: m.email, password: "Yeni-Guclu-Sifre-77", meta })).ok).toBe(true);
  });
});

describe("askıya alınan hesap", () => {
  it("askıya alınınca açık oturum kapanır ve giriş yapılamaz; açılınca yeniden girebilir", async () => {
    const m = await newMember();
    const s = await login(m, meta);
    const a = await login(admin, meta);
    await stepUpNow(a.actor, admin.secret);
    await setUserAccess(a.actor, m.memberId, "askida", "Telefon kayboldu");
    expect(await resolveSession(s.token, meta)).toBeNull();
    const r = await loginWithPassword({ email: m.email, password: m.password, meta });
    expect(r.ok).toBe(false);
    await setUserAccess(a.actor, m.memberId, "aktif", "Telefon bulundu");
    expect((await loginWithPassword({ email: m.email, password: m.password, meta })).ok).toBe(true);
  });
});
