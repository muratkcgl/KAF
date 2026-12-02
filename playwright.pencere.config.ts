import { defineConfig } from "@playwright/test";

/**
 * Paketlenmiş masaüstü programının (Electron) penceresiyle uçtan uca test: yedek düğmeleri, USB kopyası, geri yükleme,
 * kapanışta yedek. KAF_ELECTRON_EXE, paketlenmiş programın yolu (ör. dist-desktop/win-unpacked/KAF.exe).
 */
export default defineConfig({
  testDir: "e2e-pencere",
  timeout: 240_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: { trace: "off", locale: "tr-TR", timezoneId: "Europe/Istanbul" },
});
