/**
 * Yedek anahtar çifti üretir. Açık anahtar sunucuya konur (KAF_BACKUP_PUBLIC_KEY_FILE); gizli anahtar sunucuya
 * KONMAZ: iki ayrı güvenli yerde (ör. şifreli USB bellek ve parola yöneticisi) saklanır. Gizli anahtar kaybolursa
 * yedekler açılamaz.
 * Kullanım: npx tsx scripts/backup-keygen.ts <cikti-dizini>
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { generateBackupKeyPair, keyFingerprint } from "../src/lib/server/backup/envelope";

const dir = process.argv[2];
if (!dir) {
  console.error("Kullanım: npx tsx scripts/backup-keygen.ts <cikti-dizini>");
  process.exit(1);
}
const k = generateBackupKeyPair();
await writeFile(path.join(dir, "kaf-yedek-acik.pem"), k.publicKeyPem, { flag: "wx", mode: 0o644 });
await writeFile(path.join(dir, "kaf-yedek-gizli.pem"), k.privateKeyPem, { flag: "wx", mode: 0o600 });
console.log(`Anahtar çifti yazıldı (parmak izi ${keyFingerprint(k.publicKeyPem)}).`);
console.log("kaf-yedek-acik.pem → sunucuya. kaf-yedek-gizli.pem → sunucudan uzakta, iki ayrı güvenli yere.");
