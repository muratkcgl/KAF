/**
 * Masaüstü programını pencere olmadan çalıştırır (geliştirme ve uçtan uca testler için).
 *   KAF_DESKTOP_DATA=<klasör> [KAF_DESKTOP_PORT=3200] [KAF_DESKTOP_TOKEN=...] tsx scripts/desktop-run.ts
 * Önce "npm run build". Ctrl+C ile kapanırken yedek alır.
 */
import { DesktopRuntime } from "../src/lib/desktop-shared/runtime";

const dataDir = process.env.KAF_DESKTOP_DATA;
if (!dataDir) {
  console.error("KAF_DESKTOP_DATA tanımlı değil");
  process.exit(1);
}
const rt = new DesktopRuntime({
  dataDir,
  appDir: process.cwd(),
  appVersion: "gelistirme",
  nodeExec: process.execPath,
  log: (m) => { if (process.env.KAF_DESKTOP_VERBOSE) console.log(m); },
  webPort: process.env.KAF_DESKTOP_PORT ? Number(process.env.KAF_DESKTOP_PORT) : undefined,
  token: process.env.KAF_DESKTOP_TOKEN || undefined,
});
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  const r = await rt.shutdown();
  console.log(r.backup ? `Yedek alındı: ${r.backup}` : "Kapandı (yedek yok: program henüz kurulmadı).");
  process.exit(0);
}
process.on("SIGINT", close);
process.on("SIGTERM", close);
rt.onWebExit = (code) => {
  console.error(`Web sunucusu beklenmedik şekilde kapandı (${code})`);
  void close();
};
rt.start().then(
  () => console.log(`KAF masaüstü hazır: ${rt.baseUrl}`),
  (e) => {
    console.error("Açılamadı:", e);
    process.exit(1);
  },
);
