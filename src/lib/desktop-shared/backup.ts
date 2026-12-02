import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, open, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import * as tar from "tar";
import { unwrapKey } from "./keywrap";
import { listBackupFiles } from "./backup-info";

export { listBackupFiles, readUsbCopyInfo } from "./backup-info";

/**
 * Masaüstü yedeği. Program kapanırken (veritabanı durdurulduktan sonra) veri klasörü olduğu gibi arşivlenir; durdurulmuş
 * veritabanının kopyası birebir tutarlıdır. Arşiv yedek anahtarıyla AES-256-GCM ile şifrelenir; anahtarın yönetici
 * şifresiyle sarılmış hali başlıkta durur, yedek başka bilgisayarda şifreyle açılır.
 *
 * Dosya biçimi: "KAFMASAUSTU1\n" | başlık uzunluğu (4 bayt) | başlık JSON | şifreli tar.gz | GCM etiketi (16 bayt).
 * Önek ve başlık ek doğrulama verisidir (AAD): başlık değiştirilirse yedek açılmaz.
 */
const MAGIC = Buffer.from("KAFMASAUSTU1\n");
/** Arşive girenler (veri klasörüne göre). */
export const BACKUP_ENTRIES = ["veritabani", "dosyalar", "ayarlar.json"];
export const BACKUP_EXT = ".kafyedek";

export interface BackupHeader {
  v: 1;
  createdAt: string;
  appVersion: string;
  iv: string;
  wrappedKey: string;
  salt: string;
}

export function backupFileName(at: Date): string {
  return `KAF-yedek-${at.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}${BACKUP_EXT}`;
}

export async function createBackup(o: {
  dataDir: string;
  backupDir: string;
  key: Buffer;
  wrappedKey: Buffer;
  salt: Buffer;
  appVersion: string;
  at?: Date;
}): Promise<{ file: string; bytes: number; sha256: string }> {
  const at = o.at ?? new Date();
  await mkdir(o.backupDir, { recursive: true });
  const entries: string[] = [];
  for (const e of BACKUP_ENTRIES) {
    if (await stat(path.join(o.dataDir, e)).then(() => true, () => false)) entries.push(e);
  }
  if (!entries.includes("veritabani")) throw new Error("Veritabanı klasörü bulunamadı; yedek alınamadı");
  const iv = randomBytes(12);
  const header: BackupHeader = {
    v: 1, createdAt: at.toISOString(), appVersion: o.appVersion, iv: iv.toString("base64"),
    wrappedKey: o.wrappedKey.toString("base64"), salt: o.salt.toString("base64"),
  };
  const headerBuf = Buffer.from(JSON.stringify(header), "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(headerBuf.length);
  const prefix = Buffer.concat([MAGIC, len, headerBuf]);
  const cipher = createCipheriv("aes-256-gcm", o.key, iv);
  cipher.setAAD(prefix);

  const final = path.join(o.backupDir, backupFileName(at));
  const tmp = `${final}.yaziliyor`;
  const out = createWriteStream(tmp, { mode: 0o600 });
  out.write(prefix);
  const hash = createHash("sha256").update(prefix);
  let bytes = prefix.length;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      hash.update(chunk);
      bytes += chunk.length;
      cb(null, chunk);
    },
    flush(cb) {
      const tag = cipher.getAuthTag();
      hash.update(tag);
      bytes += tag.length;
      this.push(tag);
      cb();
    },
  });
  // Klasördeki geçici PostgreSQL dosyaları (postmaster.pid vb.) arşive girmez.
  const archive = tar.create({ gzip: true, cwd: o.dataDir, portable: true, filter: (p) => !/(^|\/)postmaster\.(pid|opts)$/.test(p) }, entries);
  try {
    await pipeline(archive, cipher, counter, out);
    await rename(tmp, final);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
  return { file: final, bytes, sha256: hash.digest("hex") };
}

export async function readBackupHeader(file: string): Promise<{ header: BackupHeader; prefix: Buffer }> {
  const fh = await open(file, "r");
  try {
    const first = Buffer.alloc(MAGIC.length + 4);
    await fh.read(first, 0, first.length, 0);
    if (!first.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("Bu dosya bir KAF yedeği değil");
    const n = first.readUInt32BE(MAGIC.length);
    if (n > 64 * 1024) throw new Error("Yedek başlığı bozuk");
    const h = Buffer.alloc(n);
    await fh.read(h, 0, n, first.length);
    const header = JSON.parse(h.toString("utf8")) as BackupHeader;
    if (header.v !== 1) throw new Error("Bu yedek, programın daha yeni bir sürümüyle alınmış");
    return { header, prefix: Buffer.concat([first, h]) };
  } finally {
    await fh.close();
  }
}

/**
 * Yedeği şifreyle açıp hedef klasöre çıkarır. Önce bütün dosya çözülüp GCM etiketi doğrulanır; ancak doğrulanırsa
 * arşiv açılır (bozuk veya değiştirilmiş yedek hiçbir dosya yazmaz). Yanlış şifrede "sifre" hatası verir.
 */
export async function extractBackup(file: string, password: string, targetDir: string): Promise<BackupHeader> {
  const { header, prefix } = await readBackupHeader(file);
  const key = await unwrapKey(Buffer.from(header.wrappedKey, "base64"), Buffer.from(header.salt, "base64"), password);
  if (!key) throw Object.assign(new Error("Şifre yanlış: bu yedek, yedeğin alındığı tarihteki yönetici şifresiyle açılır"), { code: "sifre" });
  const size = (await stat(file)).size;
  const bodyEnd = size - 16;
  if (bodyEnd < prefix.length) throw new Error("Yedek dosyası eksik veya bozuk");
  const tagBuf = Buffer.alloc(16);
  const fh = await open(file, "r");
  try {
    await fh.read(tagBuf, 0, 16, bodyEnd);
  } finally {
    await fh.close();
  }
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(header.iv, "base64"));
  decipher.setAAD(prefix);
  decipher.setAuthTag(tagBuf);
  await mkdir(targetDir, { recursive: true });
  const work = await mkdtemp(path.join(targetDir, ".acilis-"));
  const plain = path.join(work, "arsiv.tar.gz");
  try {
    try {
      await pipeline(createReadStream(file, { start: prefix.length, end: bodyEnd - 1 }), decipher, createWriteStream(plain, { mode: 0o600 }));
    } catch {
      throw new Error("Yedek dosyası bozuk veya değiştirilmiş; açılmadı");
    }
    await tar.extract({ file: plain, cwd: targetDir, strict: true, preservePaths: false });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  return header;
}

/**
 * Saklama: son 30 yedeğin hepsi ve her ayın son yedeği (süresiz). Yer kaplamasın diye diğerleri silinir.
 */
export async function pruneBackups(backupDir: string): Promise<string[]> {
  const names = (await listBackupFiles(backupDir)).map((b) => b.name);
  const keep = new Set(names.slice(0, 30));
  const lastOfMonth = new Map<string, string>();
  for (const n of names) {
    const month = n.slice("KAF-yedek-".length, "KAF-yedek-".length + 6);
    if (!lastOfMonth.has(month)) lastOfMonth.set(month, n);
  }
  for (const n of lastOfMonth.values()) keep.add(n);
  const removed: string[] = [];
  for (const n of names) {
    if (!keep.has(n)) {
      await unlink(path.join(backupDir, n));
      removed.push(n);
    }
  }
  return removed;
}

/** En son yedeği seçilen klasöre (USB bellek) kopyalar; kopyanın özeti kaynakla karşılaştırılır. */
export async function copyLatestBackup(backupDir: string, targetDir: string): Promise<{ file: string }> {
  const latest = (await listBackupFiles(backupDir))[0];
  if (!latest) throw new Error("Henüz yedek yok. Önce \"Şimdi yedek al\" ile yedek alın.");
  const src = path.join(backupDir, latest.name);
  const dst = path.join(targetDir, latest.name);
  await copyFile(src, dst);
  const [a, b] = await Promise.all([fileSha256(src), fileSha256(dst)]);
  if (a !== b) {
    await unlink(dst).catch(() => {});
    throw new Error("Kopya doğrulanamadı (USB bellek dolu veya arızalı olabilir). Başka bir USB bellek deneyin.");
  }
  await writeFile(path.join(backupDir, "usb-kopya.json"), JSON.stringify({ at: new Date().toISOString(), target: dst }));
  return { file: dst };
}

async function fileSha256(file: string): Promise<string> {
  const h = createHash("sha256");
  await pipeline(createReadStream(file), h);
  return h.digest("hex");
}
