// Masaüstü programının Electron kodunu tek dosyalara derler (desktop/dist). Önce "npm run build" (Next.js).
import { build } from "esbuild";

const common = { bundle: true, platform: "node", format: "cjs", target: "node22", logLevel: "info", sourcemap: false };
await build({
  ...common,
  entryPoints: ["desktop/main.ts"],
  outfile: "desktop/dist/main.cjs",
  // Bunlar node_modules'tan yüklenir (gömülü PostgreSQL ve dosyaları, veritabanı istemcisi, arşiv).
  external: ["electron", "embedded-postgres", "@embedded-postgres/*", "pg", "pg-native", "tar"],
});
await build({ ...common, entryPoints: ["desktop/preload.ts"], outfile: "desktop/dist/preload.cjs", external: ["electron"] });
