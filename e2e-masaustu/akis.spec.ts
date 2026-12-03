import { expect, test } from "@playwright/test";
import { pdfText } from "../tests/support/pdf";

/**
 * Masaüstü programında bir ayın tamamı: ilk kurulum, giriş, hesap ve üyeler, para girişleri, kur girişi (kaynak notuyla),
 * banka bakiyesi tutmayınca ay kapanmaz, tutunca kapanır, üyenin PDF'i doğru rakamları ve kur kaynağını içerir.
 */
const PASSWORD = "Masaustu-E2E-Sifre-2026!";

// Geçen ayın hafta içi iki günü (bugünden bağımsız: test her ay çalışır).
function lastMonthWeekdays(): { d1: string; d2: string; monthEnd: string } {
  const now = new Date(new Date().toLocaleString("en-US", { timeZone: "Europe/Istanbul" }));
  const first = new Date(Date.UTC(now.getFullYear(), now.getMonth() - 1, 1));
  const end = new Date(Date.UTC(now.getFullYear(), now.getMonth(), 0));
  const days: string[] = [];
  for (let d = new Date(first); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) days.push(d.toISOString().slice(0, 10));
  }
  return { d1: days[2]!, d2: days[5]!, monthEnd: end.toISOString().slice(0, 10) };
}

test.describe.configure({ mode: "serial" });

test("belirteci olmayan istek (bilgisayardaki başka bir tarayıcı) programa giremez", async ({ baseURL }) => {
  // Playwright'ın istek nesnesi testteki belirteci kendiliğinden eklediği için düz fetch kullanılır.
  expect((await fetch(`${baseURL}/giris`)).status).toBe(403);
  expect((await fetch(`${baseURL}/masaustu/uye-pdf?rapor=x&uye=y`)).status).toBe(403);
  expect((await fetch(`${baseURL}/giris`, { headers: { "x-kaf-masaustu": "yanlis" } })).status).toBe(403);
});

test("bir ayın tamamı: kurulum → üyeler → para → kur → banka bakiyesi → ay kapanışı → üye PDF'i", async ({ page }) => {
  const { d1, d2, monthEnd } = lastMonthWeekdays();

  // İlk kurulum
  await page.goto("/giris");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("hoş geldiniz");
  await page.getByLabel("Adınız soyadınız").fill("Murat Yönetici");
  await page.getByLabel("Şifre (en az 12 karakter)").fill(PASSWORD);
  await page.getByLabel("Şifre (tekrar)").fill(PASSWORD);
  await page.getByRole("button", { name: "Kurulumu tamamla" }).click();
  await expect(page.getByLabel("Şifre", { exact: true })).toBeVisible();

  // Yanlış şifre, sonra doğru şifre
  await page.getByLabel("Şifre", { exact: true }).fill("yanlis-sifre-123");
  await page.getByRole("button", { name: "Giriş" }).click();
  await expect(page.locator(".alert-error")).toBeVisible();
  await page.getByLabel("Şifre", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Giriş" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Kuzen Atılım Fonu");

  // İnternetteki sürümün üye etkileşimi sayfaları masaüstünde yok
  await page.goto("/oylama");
  await expect(page).toHaveURL(/127\.0\.0\.1:3200\/$/);

  // Fonun TL hesabı
  await page.goto("/hesaplar");
  await page.getByLabel("Hesap adı").fill("Fon TL hesabı");
  await page.getByLabel("Banka / kurum").fill("Ziraat Bankası");
  await page.getByLabel("Varlık türü").selectOption("TRY");
  await page.getByRole("button", { name: "Hesabı aç" }).click();
  await expect(page.getByRole("heading", { name: /Fon TL hesabı/ })).toBeVisible();

  // Üyeler
  await page.goto("/masaustu/uyeler");
  for (const n of ["Ali Kuzen", "Ayşe Kuzen"]) {
    await page.getByLabel("Adı soyadı").fill(n);
    await page.getByRole("button", { name: "Üyeyi ekle" }).click();
    await expect(page.getByText(`${n} eklendi.`)).toBeVisible();
  }
  await page.getByLabel("Adı soyadı").fill("Ali Kuzen");
  await page.getByRole("button", { name: "Üyeyi ekle" }).click();
  await expect(page.locator(".alert-error")).toContainText(/zaten/);

  // Para girişleri (yöneticinin kendi parası da tek kişiyle girilir)
  await page.goto("/masaustu/para-girisi");
  const deposit = async (member: string, amount: string, date: string) => {
    await page.getByLabel("Üye").selectOption({ label: member });
    await page.getByLabel("Tutar (TL)").fill(amount);
    await page.getByLabel("Hesaba geçtiği gün").fill(date);
    await page.getByRole("button", { name: "Kaydet" }).click();
    await expect(page.locator(".alert-ok")).toContainText("Referans");
    await page.reload();
  };
  await deposit("Ali Kuzen", "10000", d1);
  await deposit("Ayşe Kuzen", "20000,50", d1);
  await deposit("Murat Yönetici", "5000", d2);
  await expect(page.getByRole("row", { name: /Ali Kuzen.*10\.000,00/ })).toBeVisible();
  await expect(page.getByRole("row", { name: /Ayşe Kuzen.*20\.000,50/ })).toBeVisible();
  await expect(page.getByRole("row", { name: /Murat Yönetici.*5\.000,00/ })).toBeVisible();

  // Kur girişi: kaynak notu zorunlu, ekran görüntüsü isteğe bağlı
  await page.goto("/masaustu/fiyat");
  await page.getByLabel("Varlık").selectOption("USD");
  await page.getByLabel("Fiyat (TL)").fill("42,1234");
  await page.getByLabel("Gün").fill(d2);
  await page.getByLabel(/Kaynak/).fill("Ziraat mobil, 17:25");
  await page.getByRole("button", { name: "Fiyatı kaydet" }).click();
  await expect(page.locator(".alert-ok")).toContainText("Fiyat kaydedildi");

  // Ay sonu: yanlış bakiye ayı kapatmaz
  await page.goto("/masaustu/ay-sonu");
  await expect(page.getByText("35.000,50 TL").first()).toBeVisible();
  await page.getByLabel("Bankadaki bakiye (TL)").fill("35000,49");
  await page.getByRole("button", { name: "Banka bakiyesini kaydet" }).click();
  await expect(page.locator(".alert-error")).toContainText("Bakiye tutmuyor");
  await page.getByRole("button", { name: /ayını kapat/ }).click();
  await expect(page.locator(".alert-error")).toBeVisible();
  await page.reload();
  await expect(page.getByText("TUTMUYOR")).toBeVisible();

  await page.getByLabel("Bankadaki bakiye (TL)").fill("35000,50");
  await page.getByRole("button", { name: "Banka bakiyesini kaydet" }).click();
  await expect(page.locator(".alert-ok")).toContainText("Bakiye tutuyor");
  await page.reload();
  await page.getByRole("button", { name: /ayını kapat/ }).click();
  await expect(page.locator(".alert-ok")).toContainText("kapandı");
  await expect(page.getByText("Kapatılacak ay yok")).toBeVisible();

  // Üyenin PDF'i
  const row = page.getByRole("row", { name: /Ayşe Kuzen/ });
  await expect(row).toContainText("20.000,50");
  const href = await row.getByRole("link", { name: "PDF indir" }).getAttribute("href");
  const res = await page.request.get(href!);
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toContain("application/pdf");
  const text = (await pdfText(Buffer.from(await res.body()))).replace(/\s+/g, " ");
  expect(text).toContain("Ayşe Kuzen");
  expect(text).toContain("20.000,50");
  expect(text).toContain("35.000,50");
  expect(text).toContain("Ziraat mobil, 17:25");
  expect(text).not.toContain("Ali Kuzen");
  expect(monthEnd).toBeTruthy();

  // Ana sayfa grafikleri yalnızca kayıtlardan: üç resmi gün sonu değeri, tek varlık (TL), üç üye, bir aylık giriş.
  await page.goto("/");
  await expect(page.getByTestId("ana-nav")).toHaveText("35.000,50 TL");
  await expect(page.getByTestId("grafik-birim").locator("svg")).toBeVisible();
  await expect(page.getByTestId("grafik-dagilim")).toContainText("Türk lirası");
  await expect(page.getByTestId("grafik-dagilim")).toContainText("35.000,50 TL");
  await expect(page.getByTestId("grafik-dagilim")).toContainText("%100,00");
  await expect(page.getByTestId("grafik-paylar").locator("li")).toHaveCount(3);
  await expect(page.getByTestId("grafik-paylar").locator("li").first()).toContainText("Ayşe Kuzen");
  await expect(page.getByTestId("grafik-paylar")).toContainText("20.000,50 TL");
  await page.getByText("Tablo olarak göster").last().click();
  await expect(page.getByRole("row", { name: /35\.000,50.*0,00/ })).toBeVisible();
  await page.getByRole("tab", { name: "Fon büyüklüğü" }).click();
  await expect(page.getByTestId("grafik-nav").locator("svg")).toBeVisible();

  // Para çekme: bugün girilir, bugünün gün sonu değeriyle hesaplanmayı bekler; iptal edilebilir.
  await page.goto("/masaustu/cekim");
  await page.getByLabel("Üye").selectOption({ label: "Ali Kuzen" });
  await page.getByLabel("Tutar (TL, kısmi çekimde)").fill("1000");
  await page.getByRole("button", { name: "Çekimi kaydet" }).click();
  await expect(page.locator(".alert-ok")).toContainText("Ali Kuzen: 1.000,00 TL kaydedildi");
  await page.reload();
  const pending = page.getByRole("row", { name: /Ali Kuzen.*1\.000,00 TL/ }).first();
  await expect(pending).toBeVisible();
  await expect(page.getByRole("heading", { name: /Gün sonunu bekleyen çekimler \(1\)/ })).toBeVisible();
  await page.getByText("İptal et").click();
  await page.getByLabel("Gerekçe").fill("Üye vazgeçti");
  await page.getByRole("button", { name: "Çekimi iptal et" }).click();
  // Bekleyenler bölümü kalkar; çekim listede gerekçesiyle görünür.
  await expect(page.getByRole("heading", { name: /Gün sonunu bekleyen/ })).toHaveCount(0);
  await expect(page.getByText(/Reddedildi \(Üye vazgeçti\)/)).toBeVisible();

  // Limitler: masaüstünde de değiştirilebilir; yeni limit 24 saat sonra geçerli.
  await page.goto("/limitler");
  await expect(page.getByTestId("limitler")).toContainText("5.000,00");
  await page.getByLabel("İşlem türü").selectOption("odeme");
  await page.getByLabel("Yeni limit (TL)").fill("50000");
  await page.getByLabel("Gerekçe").fill("Fon büyüdü");
  await page.getByRole("button", { name: /Değişikliği kaydet/ }).click();
  await expect(page.locator(".alert-ok")).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("limitler")).toContainText(/50\.000,00 TL, .* itibarıyla/);

  // Bugün tarihli para girişi gün bitene kadar birime çevrilmez; ana sayfa bunu açıkça söyler, fon değeri değişmez.
  await page.goto("/masaustu/para-girisi");
  await page.getByLabel("Üye").selectOption({ label: "Ayşe Kuzen" });
  await page.getByLabel("Tutar (TL)").fill("6000");
  await page.getByRole("button", { name: "Kaydet" }).click();
  await expect(page.locator(".alert-ok")).toContainText("Birime çevrilmeyi bekliyor");
  await page.goto("/");
  await expect(page.getByTestId("ana-nav")).toHaveText("35.000,50 TL");
  await expect(page.getByTestId("bekleyen-giris")).toContainText("6.000,00 TL para girişi (1 kayıt)");
  await expect(page.getByTestId("bekleyen-uyari")).toContainText("gece 00:00");
});
