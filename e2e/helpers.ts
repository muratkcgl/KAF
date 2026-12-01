import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import { generate } from "otplib";

export interface Creds { email: string; password: string; secret: string; name?: string }

export function fixture(): { admin: Creds; deputy: Creds } {
  return JSON.parse(readFileSync(path.join(process.cwd(), "e2e", ".fixture.json"), "utf8"));
}

// Kullanılan dilimler dosyada tutulur: test işçisi yeniden başlasa da aynı kod tekrar denenmez.
const STEPS_FILE = path.join(process.cwd(), "e2e", ".steps.json");
function readSteps(): Record<string, number> {
  return existsSync(STEPS_FILE) ? JSON.parse(readFileSync(STEPS_FILE, "utf8")) : {};
}

/**
 * Aynı kod ikinci kez kabul edilmediği için (tekrar saldırısı koruması), bu anahtar için daha önce
 * kullanılmamış bir 30 saniyelik dilim gelene kadar bekler.
 */
export async function freshCode(secret: string): Promise<string> {
  for (;;) {
    const step = Math.floor(Date.now() / 30_000);
    const steps = readSteps();
    if ((steps[secret] ?? -1) < step) {
      writeFileSync(STEPS_FILE, JSON.stringify({ ...steps, [secret]: step }));
      return generate({ secret, epoch: Math.floor(Date.now() / 1000) });
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

export async function login(page: Page, c: Creds) {
  await page.goto("/giris");
  await page.getByLabel("E-posta").fill(c.email);
  await page.getByLabel("Şifre").fill(c.password);
  await page.getByRole("button", { name: "Devam" }).click();
  await expect(page).toHaveURL(/\/giris\/dogrulama$/);
  await page.getByLabel("Doğrulama uygulamasındaki 6 haneli kod").fill(await freshCode(c.secret));
  await page.getByRole("button", { name: "Giriş yap" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Merhaba");
}

export async function stepUp(page: Page, secret: string) {
  const box = page.locator("#adim-dogrulama");
  if (await box.getByTestId("adim-dogrulandi").isVisible()) return;
  await box.getByLabel("Doğrulama kodu").fill(await freshCode(secret));
  await box.getByRole("button", { name: "Doğrula" }).click();
  await expect(box.getByText(/Doğrulandı|kritik işlemler açık/)).toBeVisible();
}
