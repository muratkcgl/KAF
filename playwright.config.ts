import { defineConfig, devices } from "@playwright/test";

const PORT = 3100;
const E2E_DB_URL = process.env.E2E_APP_DATABASE_URL ?? "postgres://kaf_app:app_dev@localhost:5432/kaf_e2e";

export default defineConfig({
  testDir: "e2e",
  timeout: 180_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  globalSetup: "./e2e/global-setup.ts",
  use: { baseURL: `http://localhost:${PORT}`, trace: "off", locale: "tr-TR", timezoneId: "Europe/Istanbul" },
  projects: [
    { name: "masaustu", use: { ...devices["Desktop Chrome"] }, testIgnore: /mobil\.spec\.ts/ },
    { name: "telefon", use: { ...devices["Pixel 7"] }, testMatch: /mobil\.spec\.ts/ },
  ],
  webServer: {
    command: `npx next start -p ${PORT}`,
    url: `http://localhost:${PORT}/giris`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      DATABASE_URL: E2E_DB_URL,
      KAF_ENV: "gelistirme",
      KAF_BASE_URL: `http://localhost:${PORT}`,
      KAF_ENCRYPTION_KEY: "a2FmLWUyZS1hbmFodGFyaS15YWxuaXpjYS10ZXN0ISE=",
      KAF_TRUSTED_PROXY_HOPS: "0",
      NEXT_TELEMETRY_DISABLED: "1",
    },
  },
});
