import { expect, test } from "@playwright/test";
import { fixture, login, stepUp } from "./helpers";

const { admin, deputy } = fixture();
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a5d10000000049454e44ae426082", "hex");

function yesterdayIstanbul(): string {
  const d = new Date(Date.now() - 24 * 3600_000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

test.describe.configure({ mode: "serial" });

test("hesap açılır, para yatırma bildirilir, başka yetkili onaylar, katkı birime döner ve NAV'a yansır", async ({ page, browser }) => {
  await login(page, admin);

  // 1) Ana yönetici fon TL hesabını açar (kritik işlem: kod yeniden istenir).
  await page.getByRole("link", { name: "Hesaplar" }).click();
  await stepUp(page, admin.secret);
  await page.getByLabel("Hesap adı").fill("Fon TL hesabı");
  await page.getByLabel("Banka / kurum").fill("Deneme Bankası");
  await page.getByLabel("Varlık türü").selectOption("TRY");
  await page.getByRole("button", { name: "Hesabı aç" }).click();
  await expect(page.getByText("Hesap açıldı")).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("bakiye-1001")).toHaveText("0 TL");

  // 2) Alt sınır 5.000 TL: 1.500 TL reddedilir. Ana yönetici (üye olarak) dünkü tarihle 6.000 TL bildirir ve dekont yükler.
  await page.getByRole("link", { name: "Para yatırma" }).click();
  await expect(page.getByTestId("alt-sinir")).toContainText("5.000,00 TL");
  await page.getByLabel("Tutar (TL)").fill("1500,00");
  await page.getByLabel("Gönderim tarihi").fill(yesterdayIstanbul());
  await page.getByRole("button", { name: "Bildirim oluştur" }).click();
  await expect(page.locator("p.alert-error")).toContainText("en az 5.000,00 TL");
  await page.getByLabel("Tutar (TL)").fill("6000,00");
  await page.getByLabel("Gönderim tarihi").fill(yesterdayIstanbul());
  await page.getByLabel(/^Dekont/).setInputFiles({ name: "dekont.png", mimeType: "image/png", buffer: PNG });
  await page.getByRole("button", { name: "Bildirim oluştur" }).click();
  const ok = page.locator("p.alert-ok", { hasText: "Referans kodunuz" });
  await expect(ok).toBeVisible();
  const ref = (await ok.innerText()).match(/KAF-[0-9A-Z]{4}-[0-9A-Z]{4}/)![0];
  await page.reload();
  await expect(page.getByTestId("bildirimlerim")).toContainText(ref);
  await expect(page.getByTestId("bildirimlerim")).toContainText("Kontrol bekliyor");
  // Kendi bildirimi, kontrol listesinde onaylanabilir olarak görünmez.
  await expect(page.getByRole("button", { name: "Onayla" })).toHaveCount(0);

  // 3) Yardımcı yönetici (ödeme kontrolü yetkili) dekontu açar ve onaylar.
  const ctx = await browser.newContext();
  const p2 = await ctx.newPage();
  await login(p2, deputy);
  await p2.getByRole("link", { name: "Para yatırma" }).click();
  const row = p2.getByRole("row", { name: new RegExp(ref) });
  const receiptHref = await row.getByRole("link", { name: "Dekontu aç" }).getAttribute("href");
  const file = await p2.request.get(receiptHref!);
  expect(file.status()).toBe(200);
  expect(file.headers()["content-type"]).toBe("image/png");
  expect(Buffer.from(await file.body()).equals(PNG)).toBe(true);
  await stepUp(p2, deputy.secret);
  await p2.getByRole("row", { name: new RegExp(ref) }).getByRole("button", { name: "Onayla" }).click();
  // Onaylanan satır kontrol listesinden düşer; "Bütün katkılar" tablosunda birime dönüşmüş olarak görünür.
  await expect(p2.getByRole("row", { name: /Ana Yönetici .* 6\.000,00 Birime dönüştü 6 Yardımcı Yönetici/ })).toBeVisible();
  await expect(p2.getByText("Bekleyen bildirim yok.")).toBeVisible();
  // Yardımcı yöneticide alım-satım başlatma yetkisi yok (yalnızca ana yönetici).
  await p2.getByRole("link", { name: "Alım-satım" }).click();
  await expect(p2.getByRole("button", { name: "İşlemi kaydet" })).toHaveCount(0);
  await ctx.close();

  // 4) Oturumsuz dosya erişimi reddedilir.
  const anon = await browser.newContext();
  expect((await anon.request.get(`http://localhost:3100${receiptHref}`)).status()).toBe(401);
  await anon.close();

  // 5) NAV ve üye payı: ilk birim fiyatı 1.000 TL → 6 birim, değer 6.000,00 TL.
  await page.getByRole("link", { name: "Fon", exact: true }).click();
  await expect(page.getByTestId("guncel-nav")).toHaveText("6.000,00 TL");
  await expect(page.getByTestId("uye-paylari")).toContainText("Ana Yönetici");
  await expect(page.getByTestId("uye-paylari")).toContainText("6.000,00");
  await page.getByRole("link", { name: "Ana sayfa" }).click();
  await expect(page.getByTestId("birimim")).toHaveText("6");
  await expect(page.getByTestId("degerim")).toHaveText("6.000,00 TL");
  await page.getByRole("link", { name: "Para yatırma" }).click();
  await expect(page.getByTestId("bildirimlerim")).toContainText("Birime dönüştü");
});
