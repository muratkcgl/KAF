import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { createBackup, extractBackup, pruneBackups, type BackupHeader } from "./backup";
import { newDbSecrets, provisionDatabase, readBackupKey, startDatabase, verifyDatabase, type DbCheck, type DbSecrets, type RunningDb } from "./database";
import { runMigrations } from "../server/migrations";

/**
 * Masaüstü veri klasörünün düzeni ve yaşam döngüsü (açılış, kapanışta yedek, yedekten geri yükleme).
 *   <veri>/veritabani     PostgreSQL veri klasörü
 *   <veri>/dosyalar       yüklenen belgeler (şifreli)
 *   <veri>/ayarlar.json   veritabanı şifreleri ve dosya şifreleme anahtarı (yedeğe girer)
 *   <veri>/yedekler       otomatik yedekler (yedeğe girmez)
 */
export interface Settings {
  v: 1;
  db: DbSecrets;
  /** Yüklenen dosyaları şifreleyen anahtar (KAF_ENCRYPTION_KEY). */
  encryptionKey: string;
  createdAt: string;
}

export function layout(base: string) {
  return {
    base,
    db: path.join(base, "veritabani"),
    files: path.join(base, "dosyalar"),
    settings: path.join(base, "ayarlar.json"),
    backups: path.join(base, "yedekler"),
  };
}

const exists = (p: string) => stat(p).then(() => true, () => false);

export async function loadSettings(base: string): Promise<Settings | null> {
  const p = layout(base).settings;
  if (!(await exists(p))) return null;
  return JSON.parse(await readFile(p, "utf8")) as Settings;
}

async function createSettings(base: string): Promise<Settings> {
  const s: Settings = { v: 1, db: newDbSecrets(), encryptionKey: randomBytes(32).toString("base64"), createdAt: new Date().toISOString() };
  await mkdir(base, { recursive: true });
  await writeFile(layout(base).settings, JSON.stringify(s, null, 2), { mode: 0o600, flag: "wx" });
  return s;
}

export interface OpenedData {
  db: RunningDb;
  settings: Settings;
  firstRun: boolean;
}

/** Veri klasörünü açar: ilk açılışta oluşturur, her açılışta eksik göçleri uygular. */
export async function openData(base: string, o: { port: number; migrationsDir: string; log?: (m: string) => void }): Promise<OpenedData> {
  const L = layout(base);
  await mkdir(L.files, { recursive: true, mode: 0o700 });
  let settings = await loadSettings(base);
  const hasDb = await exists(path.join(L.db, "PG_VERSION"));
  if (hasDb && !settings) throw new Error("Veri klasöründe ayarlar.json eksik; veritabanı açılamıyor. Yedekten geri yükleyin.");
  const firstRun = !hasDb;
  if (firstRun) {
    if (await exists(L.db)) await rm(L.db, { recursive: true, force: true }); // yarım kalmış ilk kurulum
    settings ??= await createSettings(base);
  }
  const db = await startDatabase({ dir: L.db, port: o.port, secrets: settings!.db, init: firstRun, log: o.log });
  try {
    await provisionDatabase(db, settings!.db, o.migrationsDir);
  } catch (e) {
    await db.stop().catch(() => {});
    throw e;
  }
  return { db, settings: settings!, firstRun };
}

/**
 * Kapanış yedeği: anahtarı okur, veritabanını durdurur, veri klasörünü şifreli arşivler, eski yedekleri seyreltir.
 * Program henüz kurulmadıysa (yönetici yok, anahtar yok) yalnızca veritabanını durdurur.
 */
export async function stopAndBackup(base: string, db: RunningDb, appVersion: string): Promise<{ file: string | null }> {
  const key = await readBackupKey(db.ownerUrl).catch(() => null);
  await db.stop();
  if (!key) return { file: null };
  const L = layout(base);
  const r = await createBackup({ dataDir: base, backupDir: L.backups, key: key.key, wrappedKey: key.wrappedKey, salt: key.salt, appVersion });
  await pruneBackups(L.backups);
  return { file: r.file };
}

export interface RestoreResult {
  ok: boolean;
  header: BackupHeader | null;
  checks: DbCheck[];
  message: string;
  previousDir?: string;
}

/**
 * Yedekten geri yükleme. Yedek önce ayrı bir klasöre açılır, orada geçici bir veritabanıyla başlatılıp denetlenir.
 * Denetimler geçerse mevcut veriler silinmez, "onceki-veri-<zaman>" klasörüne taşınır; açılan yedek yerine konur.
 * Mevcut veritabanı bu sırada çalışmıyor olmalıdır.
 */
export async function restoreBackup(base: string, file: string, password: string, o: { port: number; migrationsDir: string; log?: (m: string) => void }): Promise<RestoreResult> {
  const L = layout(base);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const work = path.join(base, `geri-yukleme-${stamp}`);
  let header: BackupHeader | null = null;
  try {
    header = await extractBackup(file, password, work);
    const s = await loadSettings(work);
    if (!s || !(await exists(path.join(work, "veritabani", "PG_VERSION")))) throw new Error("Yedeğin içi eksik (veritabanı veya ayarlar yok)");
    const tmp = await startDatabase({ dir: path.join(work, "veritabani"), port: o.port, secrets: s.db, init: false, log: o.log });
    let checks: DbCheck[];
    try {
      await runMigrations(tmp.ownerUrl, o.migrationsDir);
      checks = await verifyDatabase(tmp.ownerUrl);
    } finally {
      await tmp.stop();
    }
    if (!checks.every((c) => c.ok)) {
      await rm(work, { recursive: true, force: true });
      return { ok: false, header, checks, message: "Yedek açıldı ama denetimlerden geçmedi; mevcut verilere dokunulmadı." };
    }
    const previousDir = path.join(base, `onceki-veri-${stamp}`);
    await mkdir(previousDir);
    for (const name of ["veritabani", "dosyalar", "ayarlar.json"]) {
      if (await exists(path.join(base, name))) await rename(path.join(base, name), path.join(previousDir, name));
      if (await exists(path.join(work, name))) await rename(path.join(work, name), path.join(base, name));
    }
    await rm(work, { recursive: true, force: true });
    return { ok: true, header, checks, message: "Yedek geri yüklendi.", previousDir };
  } catch (e) {
    await rm(work, { recursive: true, force: true }).catch(() => {});
    return { ok: false, header, checks: [], message: e instanceof Error ? e.message : String(e) };
  }
}
