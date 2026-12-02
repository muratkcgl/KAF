import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { afterAll, describe, expect, it } from "vitest";
import { closePool, one, withDb } from "../src/lib/server/db";
import { resolveSession } from "../src/lib/server/auth/session";
import { addMember, changeOperatorPassword, desktopLogin, setupOperator } from "../src/lib/server/desktop/service";
import { listBackupFiles } from "../src/lib/desktop-shared/backup";
import { layout, openData, restoreBackup, stopAndBackup, type OpenedData } from "../src/lib/desktop-shared/lifecycle";
import { MIGRATIONS_DIR } from "../src/lib/server/migrations";
import { META } from "./support/fixtures";
import { resetConfigForTests } from "../src/lib/server/config";

/**
 * Masaüstü programının gerçek yaşam döngüsü: programın içindeki PostgreSQL ile ilk kurulum, kapanışta şifreli yedek,
 * yedekten geri yükleme. PostgreSQL yönetici (root) hesabıyla çalışmadığı için root altında atlanır (CI normal kullanıcıdır).
 */
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
const PASSWORD = "Kuzen-Fonu-Masaustu-2026!";
const NEW_PASSWORD = "Yeni-Sifre-Masaustu-2027!";

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

let base: string;
let opened: OpenedData | null = null;

async function open(): Promise<OpenedData> {
  opened = await openData(base, { port: await freePort(), migrationsDir: MIGRATIONS_DIR });
  process.env.DATABASE_URL = opened.db.appUrl;
  process.env.KAF_ENCRYPTION_KEY = opened.settings.encryptionKey;
  process.env.KAF_FILES_DIR = layout(base).files;
  resetConfigForTests();
  return opened;
}
async function close(backup: boolean) {
  await closePool();
  if (!opened) return null;
  const db = opened.db;
  opened = null;
  if (backup) return (await stopAndBackup(base, db, "test")).file;
  await db.stop();
  return null;
}
async function memberNames(): Promise<string[]> {
  return withDb(async (db) => (await db.query<{ n: string }>("select u.full_name as n from members m join users u on u.id = m.user_id order by 1")).rows.map((r) => r.n));
}

afterAll(async () => {
  await close(false);
});

describe.skipIf(isRoot)("Masaüstü yaşam döngüsü (senaryo 20, masaüstü)", { timeout: 180_000 }, () => {
  let backupFile: string;

  it("ilk açılışta veritabanı kurulur; kurulum yapılır; kapanışta şifreli yedek alınır", async () => {
    base = await mkdtemp(path.join(os.tmpdir(), "kaf-masaustu-"));
    const o = await open();
    expect(o.firstRun).toBe(true);
    await setupOperator({ fullName: "Murat Yönetici", password: PASSWORD, passwordConfirm: PASSWORD });
    const login = await desktopLogin(PASSWORD, META);
    if (!login.ok) throw new Error(login.message);
    const actor = (await resolveSession(login.sessionToken, META))!;
    await addMember(actor, { fullName: "Ali Kuzen" });
    const file = await close(true);
    expect(file).toBeTruthy();
    backupFile = file!;
    const raw = await readFile(backupFile);
    expect(raw.subarray(0, 13).toString()).toBe("KAFMASAUSTU1\n");
    // Şifreli: içerikte üye adı veya veritabanı dosya adları açık metin olarak geçmez.
    expect(raw.includes(Buffer.from("Ali Kuzen"))).toBe(false);
    expect(raw.includes(Buffer.from("PG_VERSION"))).toBe(false);
    expect((await listBackupFiles(layout(base).backups)).map((b) => path.join(layout(base).backups, b.name))).toEqual([backupFile]);
  });

  it("yeniden açılışta veriler yerinde; şifre değişince yeni yedek yeni şifreyle açılır", async () => {
    const o = await open();
    expect(o.firstRun).toBe(false);
    expect(await memberNames()).toEqual(["Ali Kuzen", "Murat Yönetici"]);
    const login = await desktopLogin(PASSWORD, META);
    if (!login.ok) throw new Error(login.message);
    const actor = (await resolveSession(login.sessionToken, META))!;
    await addMember(actor, { fullName: "Sonradan Eklenen" });
    await changeOperatorPassword(actor, { current: PASSWORD, next: NEW_PASSWORD, confirm: NEW_PASSWORD });
    await close(false);
  });

  it("yanlış şifre veya bozuk yedek hiçbir şeye dokunmaz; doğru şifreyle geri yüklenir ve denetimler geçer", async () => {
    const port = await freePort();
    const wrong = await restoreBackup(base, backupFile, NEW_PASSWORD, { port, migrationsDir: MIGRATIONS_DIR });
    expect(wrong.ok).toBe(false);
    expect(wrong.message).toMatch(/Şifre yanlış/);

    const tampered = path.join(base, "bozuk.kafyedek");
    const raw = Buffer.from(await readFile(backupFile));
    raw[raw.length - 100]! ^= 0xff;
    await writeFile(tampered, raw);
    const bad = await restoreBackup(base, tampered, PASSWORD, { port, migrationsDir: MIGRATIONS_DIR });
    expect(bad.ok).toBe(false);
    expect(bad.message).toMatch(/bozuk/);

    const good = await restoreBackup(base, backupFile, PASSWORD, { port, migrationsDir: MIGRATIONS_DIR });
    expect(good.message).toBe("Yedek geri yüklendi.");
    expect(good.ok).toBe(true);
    expect(good.checks.length).toBeGreaterThanOrEqual(5);
    expect(good.checks.every((c) => c.ok)).toBe(true);
    // Mevcut veriler silinmedi, kenara alındı.
    expect((await readdir(good.previousDir!)).sort()).toEqual(["ayarlar.json", "dosyalar", "veritabani"]);

    await open();
    expect(await memberNames()).toEqual(["Ali Kuzen", "Murat Yönetici"]);
    // Geri yüklenen veride şifre, yedeğin alındığı andaki şifredir.
    expect((await desktopLogin(PASSWORD, META)).ok).toBe(true);
    const chain = await withDb((db) => one<{ n: number }>(db, "select count(*)::int as n from kaf_audit_verify()"));
    expect(chain.n).toBe(0);
    await close(false);
  });

  it("program beklenmedik kapanıp veritabanı açık kalırsa, sonraki açılışta temizce kapatılıp yeniden açılır", async () => {
    await open();
    await closePool();
    opened = null; // durdurulmadı: çöken program gibi
    const o = await open();
    expect(o.firstRun).toBe(false);
    expect(await memberNames()).toEqual(["Ali Kuzen", "Murat Yönetici"]);
    const file = await close(true);
    expect(file).toBeTruthy();
  });
});
