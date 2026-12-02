/**
 * Tek seferlik yedek alır (arka plan işçisi bunu saatte bir çalıştırır).
 * Gerekenler: DATABASE_OWNER_URL, KAF_FILES_DIR, KAF_BACKUP_DIR, KAF_BACKUP_PUBLIC_KEY_FILE, isteğe bağlı KAF_PG_BIN.
 */
import { readFile } from "node:fs/promises";
import { runBackup } from "../src/lib/server/backup/run";

function need(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`${name} tanımlı değil.`);
    process.exit(1);
  }
  return v;
}

try {
  const r = await runBackup({
    ownerUrl: need("DATABASE_OWNER_URL"), filesDir: need("KAF_FILES_DIR"), backupDir: need("KAF_BACKUP_DIR"),
    publicKeyPem: await readFile(need("KAF_BACKUP_PUBLIC_KEY_FILE"), "utf8"), pgBin: process.env.KAF_PG_BIN || undefined,
  });
  console.log(`Yedek alındı: ${r.name} (veritabanı ${r.dbBytes} bayt, ${r.fileCount} dosya, ${r.newFiles} yeni). Silinen eski yedek: ${r.pruned.length}.`);
} catch (e) {
  console.error("Yedek başarısız:", e instanceof Error ? e.message : e);
  process.exit(1);
}
