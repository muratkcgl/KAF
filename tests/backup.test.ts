import { mkdtemp, readFile, writeFile, cp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, many, withDb } from "../src/lib/server/db";
import { filesDir } from "../src/lib/server/config";
import { generateBackupKeyPair } from "../src/lib/server/backup/envelope";
import { backupsToKeep } from "../src/lib/server/backup/retention";
import { listBackups, recordRestoreTest, restoreBackup, runBackup } from "../src/lib/server/backup/run";
import { memberPositions, valuate } from "../src/lib/server/finance/nav";
import { processPending } from "../src/lib/server/finance/pending";
import { pastWeekdays } from "./support/finance";
import { freshDatabase } from "./support/fixtures";
import { deposit, setupFund, stepUp, type Fund } from "./support/finance";

const OWNER = process.env.TEST_OWNER_DATABASE_URL!;
const SU = process.env.TEST_SUPERUSER_URL!;
const APP = process.env.DATABASE_URL!;
const PG_BIN = process.env.KAF_PG_BIN || undefined;
const TARGET = "kaf_restore_test";
const keys = generateBackupKeyPair();
let fund: Fund;
let backupDir: string;
let first: string;

function dbUrl(url: string, db: string) {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}

async function fundState(url: string) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    const db = c as unknown as pg.PoolClient;
    const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Istanbul" }).format(new Date());
    const v = await valuate(db, date, "sonra");
    const p = await memberPositions(db, v, "sonra");
    return { nav: v.nav.toFixed(), units: v.unitsOutstanding.toFixed(), members: p.map((x) => [x.fullName, x.units.toFixed(), x.displayValue.toFixed()]) };
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  await freshDatabase();
  fund = await setupFund(["A Kuzen", "B Kuzen"]);
  const d = pastWeekdays(2, 20);
  await deposit(fund, fund.members[0]!, "100000", d[0]!);
  await deposit(fund, fund.members[1]!, "50000", d[1]!);
  await stepUp(fund.admin);
  await processPending(fund.admin.actor);
  backupDir = await mkdtemp(path.join(os.tmpdir(), "kaf-yedek-test-"));
});
afterAll(async () => {
  const su = new pg.Client({ connectionString: SU });
  await su.connect();
  await su.query(`drop database if exists ${TARGET} with (force)`);
  await su.end();
  await closePool();
});

describe("Yedek saklama kuralı", () => {
  it("son 48 saatin hepsi, 30 günün günlükleri, 12 haftanın haftalıkları ve 5 yılın aylıkları tutulur", () => {
    const now = new Date("2026-12-01T12:00:00Z");
    const names: string[] = [];
    for (let h = 0; h < 24 * 400; h += 1) names.push(new Date(now.getTime() - h * 3600_000).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, ""));
    const keep = backupsToKeep(names, now);
    const kept = [...keep].sort();
    expect(keep.has(names[0]!)).toBe(true);
    expect(keep.has(names[47]!)).toBe(true);
    // 48 saatten eski olup günün son yedeği olmayan silinir.
    expect(keep.has(names[60]!)).toBe(false);
    // 300 günlük yedeklerden yalnızca ayın son yedeği kalır.
    const old = kept.filter((n) => n < "20260601");
    expect(new Set(old.map((n) => n.slice(0, 6))).size).toBe(old.length);
    expect(kept.length).toBeLessThan(48 + 30 + 12 + 14);
  });
});

describe("Senaryo 20: yedekten geri yükleme", () => {
  it("yedek şifreli alınır; kayıt tutulur; ikinci yedek yalnızca yeni dosyaları kopyalar", async () => {
    const r = await runBackup({ ownerUrl: OWNER, backupDir, filesDir: filesDir(), publicKeyPem: keys.publicKeyPem, pgBin: PG_BIN, at: new Date(Date.now() - 3600_000) });
    first = r.name;
    expect(r.fileCount).toBeGreaterThanOrEqual(2);
    expect(r.newFiles).toBe(r.fileCount);
    const enc = await readFile(path.join(backupDir, "runs", r.name, "db.dump.kaf"));
    expect(enc.subarray(0, 10).toString("latin1")).toBe("KAFYEDEK1\n");
    // Yedek düz metin içermez (üye adı şifreli dosyada geçmez).
    expect(enc.includes(Buffer.from("A Kuzen"))).toBe(false);
    const runs = await withDb((db) => many<{ status: string; file_count: number }>(db, "select status, file_count from backup_runs"));
    expect(runs).toEqual([{ status: "basarili", file_count: r.fileCount }]);
    const r2 = await runBackup({ ownerUrl: OWNER, backupDir, filesDir: filesDir(), publicKeyPem: keys.publicKeyPem, pgBin: PG_BIN });
    expect(r2.newFiles).toBe(0);
    expect(await listBackups(backupDir)).toEqual([first, r2.name].sort());
    await expect(withDb((db) => db.query("update backup_runs set status = 'basarisiz', error = 'x'"))).rejects.toThrow(/permission denied|değiştirilemez/);
  });

  it("yedek ayrı veritabanına geri yüklenir; bütün denetimler geçer; fon durumu birebir aynıdır", async () => {
    const filesTarget = await mkdtemp(path.join(os.tmpdir(), "kaf-geri-dosya-"));
    const r = await restoreBackup({
      backupDir, name: first, privateKeyPem: keys.privateKeyPem, superuserUrl: SU, ownerUrl: OWNER, targetDb: TARGET, filesTarget,
      encryptionKey: process.env.KAF_ENCRYPTION_KEY!, pgBin: PG_BIN,
    });
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.checks.length).toBeGreaterThanOrEqual(12);
    const original = await fundState(APP);
    const restored = await fundState(dbUrl(APP, TARGET));
    expect(restored).toEqual(original);
    expect(restored.nav).toBe("150000");
    // Uygulama rolü geri yüklenen veritabanında da silemez.
    const c = new pg.Client({ connectionString: dbUrl(APP, TARGET) });
    await c.connect();
    await expect(c.query("delete from journal_lines")).rejects.toThrow(/permission denied|yasak/);
    await c.end();
    await recordRestoreTest(OWNER, r, "test");
    const t = await withDb((db) => many<{ status: string; backup_name: string }>(db, "select status, backup_name from restore_tests"));
    expect(t).toEqual([{ status: "basarili", backup_name: first }]);
  });

  it("bozulmuş yedek veya yanlış anahtar fark edilir; canlı veritabanının üzerine geri yükleme yapılmaz", async () => {
    const opts = { superuserUrl: SU, ownerUrl: OWNER, encryptionKey: process.env.KAF_ENCRYPTION_KEY!, pgBin: PG_BIN, replace: true };
    const wrong = generateBackupKeyPair();
    const r1 = await restoreBackup({ ...opts, backupDir, name: first, privateKeyPem: wrong.privateKeyPem, targetDb: TARGET, filesTarget: await mkdtemp(path.join(os.tmpdir(), "kaf-g-")) });
    expect(r1.ok).toBe(false);
    const tampered = await mkdtemp(path.join(os.tmpdir(), "kaf-bozuk-"));
    await cp(backupDir, tampered, { recursive: true });
    const p = path.join(tampered, "runs", first, "db.dump.kaf");
    const buf = await readFile(p);
    buf[buf.length - 100] = buf[buf.length - 100]! ^ 0xff;
    await writeFile(p, buf);
    const r2 = await restoreBackup({ ...opts, backupDir: tampered, name: first, privateKeyPem: keys.privateKeyPem, targetDb: TARGET, filesTarget: await mkdtemp(path.join(os.tmpdir(), "kaf-g-")) });
    expect(r2.ok).toBe(false);
    expect(r2.checks.find((c) => !c.ok)!.name).toMatch(/özeti tutuyor/);
    await expect(restoreBackup({ ...opts, backupDir, name: first, privateKeyPem: keys.privateKeyPem, targetDb: "kaf_test", filesTarget: "/tmp/x" })).rejects.toThrow(/Güvenlik/);
  });
});
