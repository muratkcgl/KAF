import os from "node:os";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

/**
 * Masaüstü programının uçtan uca testi: programın kendisi (gömülü PostgreSQL + yerel sunucu) boş bir veri klasörüyle
 * açılır; tarayıcı, programın penceresi gibi her isteğe gizli belirteci ekler.
 */
const PORT = 3200;
export const DESKTOP_TOKEN = "e2e-masaustu-belirteci";
const DATA = process.env.KAF_E2E_DESKTOP_DATA ?? path.join(os.tmpdir(), `kaf-e2e-masaustu-${process.pid}`);

export default defineConfig({
  testDir: "e2e-masaustu",
  timeout: 180_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    ...devices["Desktop Chrome"],
    baseURL: `http://127.0.0.1:${PORT}`,
    extraHTTPHeaders: { "x-kaf-masaustu": DESKTOP_TOKEN },
    trace: "off",
    locale: "tr-TR",
    timezoneId: "Europe/Istanbul",
  },
  webServer: {
    // Doğrudan node: kapanış sinyali programa ulaşır, veritabanı temizce durur.
    command: "node --import tsx scripts/desktop-run.ts",
    url: `http://127.0.0.1:${PORT}/giris`,
    // Belirteçsiz istek 403 alır; Playwright 403'ü "açıldı" sayar.
    reuseExistingServer: false,
    timeout: 180_000,
    gracefulShutdown: { signal: "SIGTERM", timeout: 60_000 },
    env: { KAF_DESKTOP_DATA: DATA, KAF_DESKTOP_PORT: String(PORT), KAF_DESKTOP_TOKEN: DESKTOP_TOKEN, NEXT_TELEMETRY_DISABLED: "1" },
  },
});
