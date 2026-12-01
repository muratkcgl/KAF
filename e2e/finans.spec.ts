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

function todayIstanbul(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
const tr = (iso: string) => iso.split("-").reverse().join(".");

test("gider çift onayla deftere yazılır ve NAV'ı düşürür; banka ekstresi yüklenince katkı ve gider otomatik eşleşir", async ({ page, browser }) => {
  await login(page, admin);

  // 1) Ana yönetici 100 TL banka masrafı girer; onaylanana kadar NAV değişmez.
  await page.getByRole("link", { name: "Giderler" }).click();
  await stepUp(page, admin.secret);
  const form = page.locator("section", { has: page.getByRole("heading", { name: "Yeni gider" }) });
  await form.getByLabel("Tür").selectOption("5101");
  await form.getByLabel("Tutar (TL)").fill("100");
  await form.getByLabel("Açıklama").fill("Hesap işletim ücreti");
  await form.getByRole("button", { name: "Gideri kaydet" }).click();
  await expect(page.getByText("Gider kaydedildi")).toBeVisible();
  await page.reload();
  // Giren kişi kendi giderini onaylayamaz.
  await expect(page.getByTestId("giderler").getByRole("button", { name: "Onayla" })).toHaveCount(0);

  // 2) Yardımcı yönetici (işlem doğrulama) onaylar.
  const ctx = await browser.newContext();
  const p2 = await ctx.newPage();
  await login(p2, deputy);
  await p2.getByRole("link", { name: "Giderler" }).click();
  await stepUp(p2, deputy.secret);
  await p2.getByTestId("giderler").getByRole("button", { name: "Onayla" }).click();
  await expect(p2.getByTestId("giderler")).toContainText("Onaylandı, deftere yazıldı");
  await ctx.close();

  await page.getByRole("link", { name: "Fon", exact: true }).click();
  await expect(page.getByTestId("guncel-nav")).toHaveText("5.900,00 TL");

  // 3) Ekstre: dünkü 6.000 TL (referanslı) ve bugünkü 100 TL masraf. İkisi de otomatik eşleşir.
  await page.getByRole("link", { name: "Para yatırma" }).click();
  const ref = (await page.getByTestId("bildirimlerim").innerText()).match(/KAF-[0-9A-Z]{4}-[0-9A-Z]{4}/)![0];
  const csv = ["İşlem Tarihi;Açıklama;Tutar;Bakiye", `${tr(yesterdayIstanbul())};FAST ${ref} ANA YONETICI;6.000,00;6.000,00`, `${tr(todayIstanbul())};HESAP ISLETIM UCRETI;-100,00;5.900,00`].join("\n");
  await page.getByRole("link", { name: "Ekstre" }).click();
  await page.getByLabel("Dosya (CSV veya .xlsx)").setInputFiles({ name: "ekstre.csv", mimeType: "text/csv", buffer: Buffer.from(csv, "utf8") });
  await page.getByRole("button", { name: "Yükle ve eşleştir" }).click();
  await expect(page.getByText("2 satır okundu (0 tanesi önceki ekstrelerde vardı). 2 eşleşti, 0 tanımsız giriş, 0 incelemeye düştü.")).toBeVisible();
  await page.reload();
  await expect(page.getByText("İncelenecek hareket yok.")).toBeVisible();
  await page.getByTestId("ekstreler").getByRole("link", { name: "Satırlar" }).click();
  await expect(page.getByTestId("ekstre-satirlari")).toContainText("Katkı (otomatik)");
  await expect(page.getByTestId("ekstre-satirlari")).toContainText("Gider (otomatik)");

  // 4) Limitler sayfası: kuruluş limitleri (ödeme 5.000, gider 1.000, alım-satım 10.000 TL).
  await page.getByRole("link", { name: "Limitler" }).click();
  await expect(page.getByTestId("limitler")).toContainText("Üyeye ödeme5.000,00");
  await expect(page.getByTestId("limitler")).toContainText("Gider1.000,00");
  await expect(page.getByTestId("limitler")).toContainText("Altın/döviz alım-satımı10.000,00");

  // 5) Çekim ve fiziki altın sayfaları açılır; üye talep formunu görür.
  await page.getByRole("link", { name: "Para çekme" }).click();
  await expect(page.getByRole("button", { name: "Talep gönder" })).toBeVisible();
  await expect(page.getByTestId("odenecek")).toHaveText("0,00 TL");
  await page.getByRole("link", { name: "Fiziki altın" }).click();
  await expect(page.getByText("Henüz tür tanımlanmadı.")).toBeVisible();
});
