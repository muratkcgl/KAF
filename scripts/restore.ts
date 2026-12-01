/**
 * Yedeği AYRI bir veritabanına geri yükler ve doğrular (aylık geri yükleme testi ve felaket sonrası kurulum).
 * Canlı veritabanının üzerine yazmaz: hedef adı kaf_restore_... veya kaf_geri_... olmalıdır.
 *
 * Kullanım:
 *   npx tsx scripts/restore.ts --yedek <ad|son> --hedef kaf_restore_aylik [--degistir] [--kaydet]
 * Ortam: KAF_BACKUP_DIR, KAF_BACKUP_PRIVATE_KEY_FILE, KAF_RESTORE_SUPERUSER_URL, DATABASE_OWNER_URL (veritabanı adı
 * hedefle değiştirilir), KAF_RESTORE_FILES_DIR, KAF_ENCRYPTION_KEY, isteğe bağlı KAF_PG_BIN.
 * --kaydet: sonucu KAF_RESTORE_REPORT_URL veritabanının restore_tests tablosuna yazar (yoksa yalnızca ekrana).
 * Gerçek felakette: denetimler geçtikten sonra uygulamanın DATABASE_URL'si geri yüklenen veritabanına çevrilir.
 */
import { readFile } from "node:fs/promises";
import { listBackups, recordRestoreTest, restoreBackup } from "../src/lib/server/backup/run";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function need(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`${name} tanımlı değil.`);
    process.exit(1);
  }
  return v;
}

const backupDir = need("KAF_BACKUP_DIR");
let name = arg("yedek") ?? "son";
if (name === "son") {
  const all = await listBackups(backupDir);
  if (!all.length) {
    console.error("Yedek bulunamadı.");
    process.exit(1);
  }
  name = all[all.length - 1]!;
}
const r = await restoreBackup({
  backupDir, name, privateKeyPem: await readFile(need("KAF_BACKUP_PRIVATE_KEY_FILE"), "utf8"), superuserUrl: need("KAF_RESTORE_SUPERUSER_URL"),
  ownerUrl: need("DATABASE_OWNER_URL"), targetDb: arg("hedef") ?? "kaf_restore_aylik", filesTarget: need("KAF_RESTORE_FILES_DIR"),
  encryptionKey: need("KAF_ENCRYPTION_KEY"), pgBin: process.env.KAF_PG_BIN || undefined, replace: process.argv.includes("--degistir"),
});
for (const c of r.checks) console.log(`${c.ok ? "GEÇTİ" : "KALDI"}  ${c.name}${c.detail ? ` (${c.detail})` : ""}`);
console.log(r.ok ? `Geri yükleme testi başarılı: ${name}` : `Geri yükleme testi BAŞARISIZ: ${name}`);
if (process.argv.includes("--kaydet") && process.env.KAF_RESTORE_REPORT_URL) {
  await recordRestoreTest(process.env.KAF_RESTORE_REPORT_URL, r, process.env.KAF_RESTORE_ENVIRONMENT ?? "ayri-test-ortami");
}
process.exit(r.ok ? 0 : 1);
