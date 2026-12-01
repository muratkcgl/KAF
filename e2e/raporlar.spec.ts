import { expect, test } from "@playwright/test";
import { fixture, login, stepUp } from "./helpers";
import { numbersIn, pdfText } from "../tests/support/pdf";

// Aşama 5 arayüz akışı: rapor ekranı, PDF ve Excel çıktısı, üye paneli ve aylık kapanış ekranı.
// Kabul ölçütü: PDF'teki rakamlar ekrandakiyle otomatik karşılaştırılır (iki yönde).
// Kapanışın ayrıntılı kuralları (onay, ret, yeniden sunma, sessiz onay, kilit) birim testlerinde (tests/reports) denenir.

const { admin } = fixture();

function todayIstanbul(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

test("rapor ekranındaki rakamlar PDF ile birebir aynı; Excel iner; üye paneli ve kapanış ekranı çalışır", async ({ page }) => {
  test.setTimeout(240_000);
  await login(page, admin);
  const today = todayIstanbul();

  await page.getByRole("link", { name: "Raporlar" }).click();
  await page.getByLabel("Rapor türü").selectOption("ozel");
  await page.getByLabel("Başlangıç (diğer raporlar)").fill(`${today.slice(0, 4)}-01-01`);
  await page.getByLabel("Bitiş").fill(today);
  await page.getByRole("button", { name: "Raporu göster" }).click();
  await expect(page.getByTestId("rapor-baslik")).toHaveText("KAF – Özel tarih aralığı raporu");
  await expect(page.getByTestId("rapor")).toContainText("Denklem kuruşu kuruşuna tutuyor.");

  const screenCells = (await page.locator("td[data-sayi]").allInnerTexts()).map((t) => t.trim()).filter((t) => /\d/.test(t));
  expect(screenCells.length).toBeGreaterThan(20);
  const screenText = await page.getByTestId("rapor").innerText();

  const pdfHref = await page.getByTestId("pdf-indir").getAttribute("href");
  const pdf = await page.request.get(pdfHref!);
  expect(pdf.status()).toBe(200);
  expect(pdf.headers()["content-type"]).toBe("application/pdf");
  const text = await pdfText(Buffer.from(await pdf.body()));
  for (const c of screenCells) expect(text, `ekrandaki ${c} PDF'te yok`).toContain(c);
  for (const n of numbersIn(text)) expect(screenText, `PDF'teki ${n} ekranda yok`).toContain(n);

  const xlsx = await page.request.get((await page.getByTestId("excel-indir").getAttribute("href"))!);
  expect(xlsx.status()).toBe(200);
  expect((await xlsx.body()).subarray(0, 2).toString("latin1")).toBe("PK");

  // Üye paneli: herkes herkesin panelini görür.
  await page.getByRole("link", { name: "Üye paneli" }).click();
  await expect(page.getByTestId("panel-ozet")).toContainText("Toplam yatırılan para");
  await expect(page.getByRole("heading", { name: "Katkı bazında performans" })).toBeVisible();

  // Aylık kapanış: bitmemiş ayın raporu sunucuda reddedilir.
  await page.getByRole("link", { name: "Aylık kapanış" }).click();
  await stepUp(page, admin.secret);
  await page.getByLabel("Ay").fill(today.slice(0, 7));
  await page.getByRole("button", { name: "Raporu üyelere sun" }).click();
  await expect(page.getByText(/ayı henüz bitmedi/)).toBeVisible();
});
