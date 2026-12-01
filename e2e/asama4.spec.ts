import { expect, test, type Page } from "@playwright/test";
import { fixture, login, stepUp } from "./helpers";

// Aşama 4 arayüz akışı: oylama, yatırım teklifi ve tarihsel düzeltme. Bu dosya, fonda yalnızca ana yönetici ve yardımcı
// yönetici varken çalışır (dosyalar ada göre sırayla çalışır); ikisi de oy verince "herkes oy verdi" koşulu sağlanır.
// Hesaplamaların ayrıntılı doğruluğu birim testlerinde (tests/governance, tests/investments) denenir.

const { admin, deputy } = fixture();

test.describe.configure({ mode: "serial" });

function yesterdayIstanbul(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Date.now() - 24 * 3600_000));
}

async function voteYes(page: Page, title: string) {
  await page.goto("/oylama");
  const card = page.locator("article", { hasText: title });
  await card.getByRole("button", { name: "Evet" }).click();
  // Oy verilince düğmeler kalkar (sayfa yenilenir); sonuç kartın metninden okunur.
  await expect(page.locator("article", { hasText: title })).toContainText("Oyunuz: Evet");
}

test("üye oylaması, yatırım teklifi ve tarihsel düzeltme arayüzden çalışır", async ({ page, browser }) => {
  test.setTimeout(420_000);
  await login(page, admin);
  const ctx = await browser.newContext();
  const p2 = await ctx.newPage();
  await login(p2, deputy);

  // 1) Ana yönetici genel bir teklif açar; iki üye de evet der → kabul (oylar, veren ve zamanıyla görünür).
  await page.getByRole("link", { name: "Oylama" }).click();
  await stepUp(page, admin.secret);
  await page.getByLabel("Tür").selectOption("diger");
  await page.getByLabel("Başlık").fill("Aylık raporlar e-postayla gönderilsin");
  await page.getByLabel("Açıklama").fill("Her ay sonunda rapor bütün üyelere e-postayla gitsin.");
  await page.getByRole("button", { name: "Oylamaya sun" }).click();
  await expect(page.getByText("Oylama açıldı")).toBeVisible();
  await voteYes(page, "Aylık raporlar e-postayla gönderilsin");
  await expect(page.locator("article", { hasText: "Aylık raporlar e-postayla gönderilsin" })).toContainText("Oylamada");

  await p2.goto("/oylama");
  await stepUp(p2, deputy.secret);
  // Açıkken diğer üyenin oyu gizlidir.
  const card2 = p2.locator("article", { hasText: "Aylık raporlar e-postayla gönderilsin" });
  await card2.getByText("Oy listesi").click();
  await expect(card2.getByText("Oy verdi (gizli)")).toBeVisible();
  await voteYes(p2, "Aylık raporlar e-postayla gönderilsin");
  await page.goto("/oylama");
  const done = page.locator("article", { hasText: "Aylık raporlar e-postayla gönderilsin" });
  await expect(done).toContainText("Kabul edildi");
  await expect(done).toContainText("2 evet, 0 hayır");

  // 2) Yatırım teklifi: oylama kabul edilmeden alınamaz; kabulden sonra "alım bekliyor".
  await page.getByRole("link", { name: "Yatırımlar" }).click();
  await stepUp(page, admin.secret);
  await page.getByLabel("Yatırım adı").fill("Köydeki arsa");
  await page.locator('select[name="type"]').selectOption("arsa");
  await page.getByLabel("Ortaklık yöntemi").selectOption("ortak");
  await page.getByLabel("Tahmini maliyet (TL)").fill("50000");
  await page.getByLabel(/^Açıklama/).fill("Ada 12 parsel 4, 1.200 m², ortak fondan alınacak");
  await page.getByRole("button", { name: "Oylamaya sun" }).click();
  await expect(page.getByText("Yatırım teklifi üye oylamasına sunuldu")).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("yatirimlar")).toContainText("Üye oylamasında");
  await voteYes(page, "Yeni yatırım: Köydeki arsa");
  await voteYes(p2, "Yeni yatırım: Köydeki arsa");
  await page.goto("/yatirimlar");
  await expect(page.getByTestId("yatirimlar")).toContainText("Onaylandı, alım bekliyor");
  await page.getByRole("link", { name: "Köydeki arsa" }).click();
  await expect(page.getByTestId("yatirim-durumu")).toHaveText("Onaylandı, alım bekliyor");
  await expect(page.getByRole("button", { name: "Alımı gir" })).toBeVisible();

  // 3) Tarihsel düzeltme: oylamayla kabul edilince onay gününe yazılır.
  await page.getByRole("link", { name: "Düzeltmeler" }).click();
  await stepUp(page, admin.secret);
  await page.getByLabel("Düzeltilen tarih").fill(yesterdayIstanbul());
  await page.getByLabel("Başlık").fill("Faiz geliri yanlış hesaba yazıldı");
  await page.getByLabel(/^Gerekçe/).fill("Dünkü 50 TL banka masrafı iadesi faiz geliri olarak kaydedilmiş; gider iadesidir.");
  await page.getByLabel("Hesap 1").selectOption("4001");
  await page.getByLabel("TL tutarı").nth(0).fill("50");
  await page.getByLabel("Hesap 2").selectOption("5101");
  await page.getByLabel("TL tutarı").nth(1).fill("-50");
  await page.getByRole("button", { name: "Oylamaya sun" }).click();
  await expect(page.getByText("Düzeltme talebi üye oylamasına sunuldu")).toBeVisible();
  await voteYes(page, "Tarihsel düzeltme: Faiz geliri yanlış hesaba yazıldı");
  await voteYes(p2, "Tarihsel düzeltme: Faiz geliri yanlış hesaba yazıldı");
  await page.goto("/duzeltmeler");
  await expect(page.getByTestId("duzeltmeler")).toContainText("Uygulandı");

  // 4) Geçici devir ekranı: ana yönetici yardımcı yöneticiye devredebilir.
  await page.getByRole("link", { name: "Geçici devir" }).click();
  await expect(page.getByTestId("devir-durumu")).toHaveText("Şu an geçici devir yok.");
  await ctx.close();
});
