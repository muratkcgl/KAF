import { expect, test } from "@playwright/test";
import { fixture, freshCode, login, stepUp, type Creds } from "./helpers";

const { admin } = fixture();
const member: Creds = { email: "ayse.kuzen@ornek.test", password: "Mavi-Deniz-Uzun-Yol-77", secret: "", name: "Ayşe Kuzen" };

test.describe.configure({ mode: "serial" });

test("oturum olmadan hiçbir sayfa açılmaz; deneme başlığı görünür", async ({ page }) => {
  for (const p of ["/", "/uyeler", "/guvenlik", "/yonetim/davetler", "/yonetim/basvurular", "/yonetim/denetim"]) {
    await page.goto(p);
    await expect(page, `${p} giriş sayfasına yönlenmeli`).toHaveURL(/\/giris$/);
  }
  await expect(page.getByTestId("deneme-bandi")).toBeVisible();
});

test("yalnızca şifreyle giriş yapılamaz; yanlış kod reddedilir", async ({ page }) => {
  await page.goto("/giris");
  await page.getByLabel("E-posta").fill(admin.email);
  await page.getByLabel("Şifre").fill("yanlis-sifre-0000");
  await page.getByRole("button", { name: "Devam" }).click();
  await expect(page.locator("p.alert-error")).toHaveText("E-posta veya şifre hatalı.");

  await page.getByLabel("Şifre").fill(admin.password);
  await page.getByRole("button", { name: "Devam" }).click();
  await expect(page).toHaveURL(/\/giris\/dogrulama$/);
  // Şifre doğru ama kod girilmeden ana sayfa açılmaz.
  await page.goto("/");
  await expect(page).toHaveURL(/\/giris$/);
  await page.goto("/giris/dogrulama");
  await page.getByLabel("Doğrulama uygulamasındaki 6 haneli kod").fill("000000");
  await page.getByRole("button", { name: "Giriş yap" }).click();
  await expect(page.locator("p.alert-error")).toContainText("Doğrulama kodu hatalı");
  await page.goto("/");
  await expect(page).toHaveURL(/\/giris$/);
});

test("ana yönetici davet oluşturur, davetli hesabını TOTP ile kurar ve giriş yapar", async ({ page, browser }) => {
  await login(page, admin);
  await page.getByRole("link", { name: "Davetler" }).click();
  // Kod yeniden girilmeden davet oluşturulamaz (sunucu reddeder).
  await page.getByLabel("Ad soyad").fill(member.name!);
  await page.getByLabel("E-posta").fill(member.email);
  await page.getByRole("button", { name: "Davet oluştur" }).click();
  await expect(page.locator("p.alert-error")).toContainText("doğrulama kodunuzu yeniden girmeniz");

  await stepUp(page, admin.secret);
  await page.getByLabel("Ad soyad").fill(member.name!);
  await page.getByLabel("E-posta").fill(member.email);
  await page.getByRole("button", { name: "Davet oluştur" }).click();
  const url = await page.getByLabel("Bağlantı").inputValue();
  expect(url).toMatch(/\/davet\/[A-Za-z0-9_-]{40,}$/);

  const ctx = await browser.newContext();
  const p2 = await ctx.newPage();
  await p2.goto(url);
  await expect(p2.getByRole("img", { name: /QR kodu/ })).toBeVisible();
  await p2.getByText("QR kodunu tarayamıyorum").click();
  member.secret = (await p2.getByTestId("totp-anahtari").innerText()).trim();
  await p2.getByLabel(/^Şifre \(en az/).fill(member.password);
  await p2.getByLabel("Şifre (tekrar)").fill(member.password);
  await p2.getByLabel("Uygulamadaki 6 haneli kod").fill(await freshCode(member.secret));
  await p2.getByRole("button", { name: "Hesabımı oluştur" }).click();
  await expect(p2.getByTestId("kurtarma-kodlari").locator("li")).toHaveCount(10);
  // Aynı davet bağlantısı ikinci kez kullanılamaz.
  await p2.goto(url);
  await expect(p2.getByRole("heading", { name: "Davet geçersiz" })).toBeVisible();

  await login(p2, member);
  await expect(p2.getByRole("heading", { level: 1 })).toHaveText(`Merhaba, ${member.name}`);
  await expect(p2.getByTestId("aktif-uye-sayisi")).toHaveText("3"); // ana yönetici, yardımcı yönetici (kurulum) ve yeni üye
  await ctx.close();

  // Davet kabul edildi olarak görünür ve denetim kaydına düşmüştür.
  await page.reload();
  await expect(page.getByText(/Kabul edildi/)).toBeVisible();
  await page.getByRole("link", { name: "Denetim kaydı" }).click();
  await expect(page.getByTestId("zincir-durumu")).toContainText("Zincir doğrulandı");
  await expect(page.getByRole("cell", { name: /Davet oluşturuldu/ })).toBeVisible();
  await expect(page.getByRole("cell", { name: /Davet kabul edildi/ })).toBeVisible();
});

test("normal üye yönetim sayfalarını açamaz ve menüde görmez", async ({ page }) => {
  await login(page, member);
  await expect(page.getByRole("link", { name: "Davetler" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Denetim kaydı" })).toHaveCount(0);
  for (const p of ["/yonetim/davetler", "/yonetim/basvurular", "/yonetim/denetim"]) {
    await page.goto(p);
    await expect(page).toHaveURL(/\/yetkisiz$/);
  }
  await page.goto("/uyeler");
  await expect(page.getByRole("cell", { name: admin.email })).toHaveCount(0); // e-postalar gizli
  await expect(page.getByRole("link", { name: "Ana Yönetici" })).toHaveCount(0); // ayrıntı bağlantısı yok
});

test("ana yönetici üyeyi yardımcı yönetici yapar ve görev yetkisi verir", async ({ page }) => {
  await login(page, admin);
  await page.goto("/uyeler");
  await page.getByRole("link", { name: member.name! }).click();
  await stepUp(page, admin.secret);
  await page.getByLabel("Yeni rol").selectOption("yardimci_yonetici");
  await page.locator("section", { hasText: "Rol" }).first().getByLabel("Gerekçe").fill("Ödeme kontrollerine yardım");
  await page.getByRole("button", { name: "Rolü değiştir" }).click();
  await expect(page.getByText("Rol değiştirildi.")).toBeVisible();
  await page.reload();
  const grant = page.locator("section", { hasText: "Görev yetkisi ver" });
  await grant.getByLabel("Yetki").selectOption("odeme_kontrolu");
  await grant.getByLabel("Gerekçe").fill("Aralık ayı ödemeleri");
  await grant.getByRole("button", { name: "Yetki ver" }).click();
  await expect(page.getByText("Yetki verildi.")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("cell", { name: /Ödeme kontrolü/ })).toBeVisible();
  await expect(page.getByText("Geçerli", { exact: true })).toBeVisible();
});

test("güvenlik sayfası: oturumlar, cihazlar, giriş geçmişi; çıkış", async ({ page }) => {
  await login(page, member);
  await page.getByRole("link", { name: "Güvenlik" }).click();
  await expect(page.getByText("bu oturum")).toBeVisible();
  await expect(page.getByRole("cell", { name: "Giriş yapıldı" }).first()).toBeVisible();
  await expect(page.getByRole("cell", { name: "Hatalı şifre" })).toHaveCount(0);
  await page.getByRole("button", { name: "Çıkış" }).click();
  await expect(page).toHaveURL(/\/giris$/);
  await page.goto("/");
  await expect(page).toHaveURL(/\/giris$/);
});

test("güvenlik başlıkları ve PWA dosyaları", async ({ request }) => {
  const r = await request.get("/giris");
  const h = r.headers();
  expect(h["content-security-policy"]).toContain("frame-ancestors 'none'");
  expect(h["content-security-policy"]).toMatch(/script-src 'self' 'nonce-/);
  expect(h["x-frame-options"]).toBe("DENY");
  expect(h["x-content-type-options"]).toBe("nosniff");
  expect(h["cache-control"]).toContain("no-store");
  expect(h["x-powered-by"]).toBeUndefined();
  const m = await request.get("/manifest.webmanifest");
  expect(m.ok()).toBe(true);
  expect((await m.json()).display).toBe("standalone");
  expect((await request.get("/sw.js")).ok()).toBe(true);
  expect((await request.get("/icons/icon-512.png")).ok()).toBe(true);
});
