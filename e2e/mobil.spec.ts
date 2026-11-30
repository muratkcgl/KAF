import { expect, test } from "@playwright/test";
import { fixture, login } from "./helpers";

test("telefon ekranında giriş ve ana sayfa kullanılabilir", async ({ page }) => {
  const { admin } = fixture();
  await login(page, admin);
  await expect(page.getByRole("heading", { name: "Üyeliğim" })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  expect(overflow).toBe(false);
  await page.screenshot({ path: "test-results/mobil-ana-sayfa.png", fullPage: true });
});
