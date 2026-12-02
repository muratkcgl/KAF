import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { MIGRATIONS_DIR } from "../migrations";
import { decryptFile, encryptFile, keyFingerprint, sha256File } from "./envelope";
import { backupName, backupsToKeep } from "./retention";
import { decryptBytes } from "../crypto";

/**
 * Yedekleme ve geri yükleme (tasarım belgesi, Bölüm 5 "Yedekleme"; senaryo 20).
 *
 * Yedek dizini:
 *   runs/<ad>/manifest.json   – içerik listesi: göçler, tablo satır sayıları, defter özeti, denetim zinciri başı, dosyalar
 *   runs/<ad>/db.dump.kaf     – pg_dump (özel biçim), yedek açık anahtarıyla şifreli
 *   files/<depolama anahtarı> – yüklenen dosyalar; zaten uygulama anahtarıyla şifreli oldukları için olduğu gibi,
 *                               bir kez kopyalanır (sonraki yedekler yalnızca yeni dosyaları ekler)
 * Veritabanı görüntüsü ve sayımlar aynı anlık görüntüden (dışa aktarılmış snapshot) alınır; yedek tutarlıdır.
 */

export interface BackupOptions {
  ownerUrl: string;
  backupDir: string;
  filesDir: string;
  publicKeyPem: string;
  pgBin?: string;
  at?: Date;
}

export interface Manifest {
  format: 1;
  name: string;
  created_at: string;
  key_fingerprint: string;
  database: { file: string; sha256: string; bytes: number };
  migrations: { name: string; checksum: string }[];
  counts: Record<string, number>;
  ledger_sha256: string;
  units_total: string;
  audit_head: { seq: string; hash: string } | null;
  trigger_count: string;
  files: { key: string; sha256_stored: string; bytes: number }[];
}

export interface BackupResult {
  name: string;
  manifestSha256: string;
  dbBytes: number;
  fileCount: number;
  newFiles: number;
  pruned: string[];
}

function bin(pgBin: string | undefined, tool: string): string {
  return pgBin ? path.join(pgBin, tool) : tool;
}

/** Parolayı komut satırına koymadan (ps çıktısında görünmesin) bağlantı bilgisi. */
function pgEnv(url: string): { args: string[]; env: NodeJS.ProcessEnv } {
  const u = new URL(url);
  const pw = decodeURIComponent(u.password);
  u.password = "";
  return { args: [`--dbname=${u.toString()}`], env: { ...process.env, PGPASSWORD: pw } };
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (c: Buffer) => { err += c.toString(); });
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} başarısız (${code}): ${err.trim().slice(0, 2000)}`))));
  });
}

async function snapshotFacts(c: pg.Client): Promise<Pick<Manifest, "migrations" | "counts" | "ledger_sha256" | "units_total" | "audit_head" | "trigger_count"> & { files: { storage_key: string; size_bytes: number }[] }> {
  const migrations = (await c.query<{ name: string; checksum: string }>("select name, checksum from schema_migrations order by name")).rows;
  const tables = (await c.query<{ t: string }>("select tablename as t from pg_tables where schemaname = 'public' order by tablename")).rows.map((r) => r.t);
  const counts: Record<string, number> = {};
  for (const t of tables) counts[t] = Number((await c.query<{ n: string }>(`select count(*)::text as n from "${t.replace(/"/g, '""')}"`)).rows[0]!.n);
  const ledger = (await c.query<{ code: string; q: string; tl: string }>(
    "select a.code, coalesce(sum(l.quantity), 0)::text as q, coalesce(sum(l.tl_amount), 0)::text as tl from ledger_accounts a left join journal_lines l on l.account_id = a.id group by a.code order by a.code",
  )).rows;
  const units = (await c.query<{ u: string }>("select coalesce(sum(units_delta), 0)::text as u from unit_transactions")).rows[0]!.u;
  const head = (await c.query<{ seq: string; hash: Buffer }>("select seq::text, row_hash as hash from audit_log order by seq desc limit 1")).rows[0];
  const files = (await c.query<{ storage_key: string; size_bytes: number }>("select storage_key, size_bytes from files order by storage_key")).rows;
  const triggers = (await c.query<{ n: string }>("select count(*)::text as n from pg_trigger t join pg_class r on r.oid = t.tgrelid join pg_namespace s on s.oid = r.relnamespace where s.nspname = 'public' and not t.tgisinternal")).rows[0]!.n;
  return {
    trigger_count: triggers,
    migrations, counts,
    ledger_sha256: createHash("sha256").update(ledger.map((r) => `${r.code}|${r.q}|${r.tl}`).join("\n")).digest("hex"),
    units_total: units,
    audit_head: head ? { seq: head.seq, hash: head.hash.toString("hex") } : null,
    files,
  };
}

export async function runBackup(o: BackupOptions): Promise<BackupResult> {
  const at = o.at ?? new Date();
  const name = backupName(at);
  const runsDir = path.join(o.backupDir, "runs");
  const poolDir = path.join(o.backupDir, "files");
  await mkdir(runsDir, { recursive: true, mode: 0o700 });
  await mkdir(poolDir, { recursive: true, mode: 0o700 });
  const c = new pg.Client({ connectionString: o.ownerUrl });
  await c.connect();
  const tmp = await mkdtemp(path.join(os.tmpdir(), "kaf-yedek-"));
  const work = path.join(runsDir, `.${name}.yariyor`);
  let runId: string | null = null;
  try {
    runId = (await c.query<{ id: string }>("insert into backup_runs (name, started_at) values ($1, $2) returning id", [name, at])).rows[0]!.id;
    const snap = new pg.Client({ connectionString: o.ownerUrl });
    await snap.connect();
    try {
      await snap.query("begin isolation level repeatable read read only");
      const snapshotId = (await snap.query<{ s: string }>("select pg_export_snapshot() as s")).rows[0]!.s;
      const facts = await snapshotFacts(snap);
      const dump = path.join(tmp, "db.dump");
      const { args, env } = pgEnv(o.ownerUrl);
      await run(bin(o.pgBin, "pg_dump"), [...args, "--format=custom", "--compress=6", `--snapshot=${snapshotId}`, `--file=${dump}`], env);
      await snap.query("commit");
      await mkdir(work, { mode: 0o700 });
      const enc = await encryptFile(dump, path.join(work, "db.dump.kaf"), o.publicKeyPem);
      let newFiles = 0;
      const files: Manifest["files"] = [];
      for (const f of facts.files) {
        if (!/^[0-9a-f]{48}$/.test(f.storage_key)) throw new Error(`Geçersiz depolama anahtarı: ${f.storage_key}`);
        const src = path.join(o.filesDir, f.storage_key);
        const dst = path.join(poolDir, f.storage_key);
        if (!existsSync(dst)) {
          await copyFile(src, `${dst}.yariyor`);
          await rename(`${dst}.yariyor`, dst);
          newFiles += 1;
        }
        const s = await stat(dst);
        files.push({ key: f.storage_key, sha256_stored: await sha256File(dst), bytes: s.size });
      }
      const manifest: Manifest = {
        format: 1, name, created_at: at.toISOString(), key_fingerprint: keyFingerprint(o.publicKeyPem),
        database: { file: "db.dump.kaf", sha256: enc.sha256, bytes: enc.bytes },
        migrations: facts.migrations, counts: facts.counts, ledger_sha256: facts.ledger_sha256, units_total: facts.units_total, audit_head: facts.audit_head,
        trigger_count: facts.trigger_count, files,
      };
      const manifestText = JSON.stringify(manifest, null, 2);
      await writeFile(path.join(work, "manifest.json"), manifestText, { mode: 0o600 });
      await rename(work, path.join(runsDir, name));
      const manifestSha = createHash("sha256").update(manifestText).digest();
      await c.query(
        `update backup_runs set status = 'basarili', finished_at = $2, db_bytes = $3, file_count = $4, new_file_count = $5, manifest_sha256 = $6, audit_head_seq = $7, audit_head_hash = $8 where id = $1`,
        [runId, new Date(), enc.bytes, files.length, newFiles, manifestSha, facts.audit_head?.seq ?? null, facts.audit_head ? Buffer.from(facts.audit_head.hash, "hex") : null],
      );
      const pruned = await pruneBackups(o.backupDir, at);
      return { name, manifestSha256: manifestSha.toString("hex"), dbBytes: enc.bytes, fileCount: files.length, newFiles, pruned };
    } finally {
      await snap.end().catch(() => {});
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await rm(work, { recursive: true, force: true }).catch(() => {});
    if (runId) {
      await c.query("update backup_runs set status = 'basarisiz', finished_at = $2, error = $3 where id = $1", [runId, new Date(), msg.slice(0, 4000)]).catch(() => {});
      await notifyAdmins(c, "Yedek alınamadı", `${name} yedeği başarısız: ${msg.slice(0, 500)}`).catch(() => {});
    }
    throw e;
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
    await c.end().catch(() => {});
  }
}

/** Yöneticilere uygulama içi bildirim ve e-posta (yedek veya geri yükleme hatası). */
export async function notifyAdmins(c: pg.Client, title: string, body: string): Promise<void> {
  const admins = (await c.query<{ id: string; email: string }>(
    `select u.id, u.email from member_roles r join members m on m.id = r.member_id join users u on u.id = m.user_id
      where r.valid_to is null and r.role in ('ana_yonetici', 'yardimci_yonetici') and u.status = 'aktif'`,
  )).rows;
  for (const a of admins) {
    await c.query("insert into notifications (user_id, kind, title, body, created_at) values ($1, 'yedek', $2, $3, now())", [a.id, title, body]);
    await c.query("insert into email_outbox (to_email, subject, body_text, created_at) values ($1, $2, $3, now())", [a.email, `KAF: ${title}`, body]);
  }
}

/** Saklama kuralı dışındaki yedekleri ve artık hiçbir yedeğin kullanmadığı dosyaları siler. */
export async function pruneBackups(backupDir: string, now: Date): Promise<string[]> {
  const runsDir = path.join(backupDir, "runs");
  const names = (await readdir(runsDir)).filter((n) => /^\d{8}T\d{6}Z$/.test(n));
  const keep = backupsToKeep(names, now);
  const pruned = names.filter((n) => !keep.has(n));
  for (const n of pruned) await rm(path.join(runsDir, n), { recursive: true, force: true });
  const used = new Set<string>();
  for (const n of keep) {
    const m = JSON.parse(await readFile(path.join(runsDir, n, "manifest.json"), "utf8")) as Manifest;
    for (const f of m.files) used.add(f.key);
  }
  for (const f of await readdir(path.join(backupDir, "files"))) {
    if (/^[0-9a-f]{48}$/.test(f) && !used.has(f)) await rm(path.join(backupDir, "files", f), { force: true });
  }
  return pruned;
}

export async function listBackups(backupDir: string): Promise<string[]> {
  const runsDir = path.join(backupDir, "runs");
  if (!existsSync(runsDir)) return [];
  return (await readdir(runsDir)).filter((n) => /^\d{8}T\d{6}Z$/.test(n)).sort();
}

// ---------------------------------------------------------------- Geri yükleme

export interface RestoreOptions {
  backupDir: string;
  name: string;
  privateKeyPem: string;
  /** Hedef veritabanını oluşturmak için süper kullanıcı bağlantısı (herhangi bir veritabanına). */
  superuserUrl: string;
  /** Hedef veritabanına tablo sahibi rolüyle bağlanmak için (veritabanı adı targetDb ile değiştirilir). */
  ownerUrl: string;
  targetDb: string;
  /** Dosyaların geri yükleneceği dizin (boş olmalı). */
  filesTarget: string;
  /** Uygulama şifreleme anahtarı (base64); dosyaların çözülebildiği denetlenir. */
  encryptionKey: string;
  pgBin?: string;
  /** Hedef veritabanı varsa silinip yeniden kurulsun mu (aylık otomatik test için). */
  replace?: boolean;
}

export interface RestoreCheck { name: string; ok: boolean; detail?: string }

export interface RestoreResult {
  name: string;
  ok: boolean;
  checks: RestoreCheck[];
  startedAt: Date;
  finishedAt: Date;
}

function withDb(url: string, db: string): string {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}

/**
 * Yedeği ayrı bir veritabanına açar ve doğrular: şifreli dosyanın özeti, göçler, her tablonun satır sayısı, defter özeti,
 * dolaşımdaki birim, denetim zinciri (hem bütünlük hem yedekteki baş değer), veritabanı korumalarının çalışması,
 * mutabakat denetimleri ve her dosyanın uygulama anahtarıyla çözülüp kayıtlı özetiyle tutması.
 */
export async function restoreBackup(o: RestoreOptions): Promise<RestoreResult> {
  const startedAt = new Date();
  if (!/^kaf_(restore|geri)_[a-z0-9_]{1,40}$|^kaf_test_geri$/.test(o.targetDb)) {
    throw new Error("Güvenlik: geri yükleme yalnızca kaf_restore_... veya kaf_geri_... adlı ayrı bir veritabanına yapılır (canlı veritabanının üzerine yazılmaz).");
  }
  const dir = path.join(o.backupDir, "runs", o.name);
  const manifestText = await readFile(path.join(dir, "manifest.json"), "utf8");
  const m = JSON.parse(manifestText) as Manifest;
  const checks: RestoreCheck[] = [];
  const add = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, detail });
  const tmp = await mkdtemp(path.join(os.tmpdir(), "kaf-geri-"));
  try {
    const encPath = path.join(dir, m.database.file);
    const encSha = await sha256File(encPath);
    add("Şifreli veritabanı yedeğinin özeti tutuyor", encSha === m.database.sha256);
    if (encSha !== m.database.sha256) throw new Error("Yedek dosyası bozulmuş veya değiştirilmiş (özet tutmuyor)");
    const dump = path.join(tmp, "db.dump");
    await decryptFile(encPath, dump, o.privateKeyPem);
    add("Yedek gizli anahtarla çözüldü (anahtar geçerli)", true);

    const su = new pg.Client({ connectionString: o.superuserUrl });
    await su.connect();
    try {
      const exists = (await su.query("select 1 from pg_database where datname = $1", [o.targetDb])).rowCount;
      if (exists && !o.replace) throw new Error(`Hedef veritabanı (${o.targetDb}) zaten var.`);
      await su.query(`drop database if exists ${o.targetDb} with (force)`);
      await su.query(`create database ${o.targetDb} owner kaf_owner`);
    } finally {
      await su.end();
    }
    const su2 = new pg.Client({ connectionString: withDb(o.superuserUrl, o.targetDb) });
    await su2.connect();
    try {
      await su2.query("alter schema public owner to kaf_owner");
      await su2.query("revoke create on schema public from public");
      await su2.query("grant usage on schema public to kaf_app");
    } finally {
      await su2.end();
    }
    const ownerTarget = withDb(o.ownerUrl, o.targetDb);
    const { args, env } = pgEnv(ownerTarget);
    await run(bin(o.pgBin, "pg_restore"), [...args, "--no-owner", "--exit-on-error", "--single-transaction", dump], env);
    add("Veritabanı ayrı ortama geri yüklendi", true);

    const c = new pg.Client({ connectionString: ownerTarget });
    await c.connect();
    try {
      const facts = await snapshotFacts(c);
      const repo = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
      const migOk = JSON.stringify(facts.migrations) === JSON.stringify(m.migrations);
      const repoMissing = m.migrations.filter((x) => !repo.includes(x.name)).map((x) => x.name);
      add("Göçler yedekteki ile aynı", migOk && repoMissing.length === 0, repoMissing.length ? `Kodda olmayan göç: ${repoMissing.join(", ")}` : undefined);
      for (const x of m.migrations) {
        if (!repo.includes(x.name)) continue;
        const sum = createHash("sha256").update(await readFile(path.join(MIGRATIONS_DIR, x.name), "utf8")).digest("hex");
        if (sum !== x.checksum) add(`Göç dosyası değişmemiş: ${x.name}`, false, "Koddaki göç dosyası yedektekinden farklı");
      }
      const countDiff = Object.keys({ ...m.counts, ...facts.counts }).filter((t) => m.counts[t] !== facts.counts[t]);
      add("Her tablonun satır sayısı yedektekiyle aynı", countDiff.length === 0, countDiff.length ? countDiff.map((t) => `${t}: ${m.counts[t]} → ${facts.counts[t]}`).join("; ") : `${Object.keys(m.counts).length} tablo`);
      add("Defter bakiyeleri yedektekiyle aynı", facts.ledger_sha256 === m.ledger_sha256);
      add("Dolaşımdaki birim yedektekiyle aynı", facts.units_total === m.units_total, facts.units_total);
      const chain = (await c.query<{ bad_seq: string; problem: string }>("select * from kaf_audit_verify()")).rows[0];
      add("Denetim kaydı zinciri bozulmamış", !chain, chain ? `#${chain.bad_seq}: ${chain.problem}` : undefined);
      add("Denetim zincirinin başı yedekte yazılanla aynı", JSON.stringify(facts.audit_head) === JSON.stringify(m.audit_head), m.audit_head ? `#${m.audit_head.seq}` : "kayıt yok");
      const unbalanced = (await c.query<{ n: string }>("select count(*)::text as n from (select entry_id from journal_lines group by entry_id having sum(tl_amount) <> 0) x")).rows[0]!.n;
      add("Defterdeki her kayıt dengede", unbalanced === "0", unbalanced === "0" ? undefined : `${unbalanced} dengesiz kayıt`);
      const unitCheck = (await c.query<{ ok: boolean }>(
        `select coalesce((select sum(units_delta) from unit_transactions), 0) = coalesce((select sum(u) from (select sum(units_delta) as u from unit_transactions group by member_id) x), 0) as ok`,
      )).rows[0]!.ok;
      add("Üye birimlerinin toplamı = dolaşımdaki birim", unitCheck);
      const lastNav = (await c.query<{ ok: boolean; d: string | null }>(
        "select (nav = total_assets - total_liabilities) as ok, nav_date::text as d from nav_snapshots order by nav_date desc limit 1",
      )).rows[0];
      add("Son resmi NAV kaydı tutarlı", lastNav ? lastNav.ok : true, lastNav?.d ?? "NAV kaydı yok");
      // Korumalar geri yüklenen veritabanında da çalışıyor olmalı (tetikleyiciler yedekle birlikte gelir).
      // TRUNCATE tetikleyicisi satır sayısından bağımsız çalışır: koruma yoksa işlem geri alınır, varsa hata verir.
      await c.query("begin");
      const truncate = await c.query("truncate journal_lines, audit_log").then(() => null, (e: Error) => e.message);
      await c.query("rollback");
      const triggers = (await c.query<{ n: string }>("select count(*)::text as n from pg_trigger t join pg_class r on r.oid = t.tgrelid join pg_namespace s on s.oid = r.relnamespace where s.nspname = 'public' and not t.tgisinternal")).rows[0]!.n;
      add("Değiştirilemezlik korumaları etkin", truncate !== null && /KAF:/.test(truncate) && triggers === m.trigger_count, `${triggers} tetikleyici`);
    } finally {
      await c.end();
    }

    // Dosyalar: yedek havuzundan hedefe kopyala, özetleri denetle ve uygulama anahtarıyla çöz.
    await mkdir(o.filesTarget, { recursive: true, mode: 0o700 });
    if ((await readdir(o.filesTarget)).length > 0 && !o.replace) throw new Error("Dosya hedef dizini boş değil.");
    const key = Buffer.from(o.encryptionKey, "base64");
    const owner = new pg.Client({ connectionString: ownerTarget });
    await owner.connect();
    const bad: string[] = [];
    try {
      const rows = new Map((await owner.query<{ storage_key: string; sha256: Buffer }>("select storage_key, sha256 from files")).rows.map((r) => [r.storage_key, r.sha256]));
      for (const f of m.files) {
        const src = path.join(o.backupDir, "files", f.key);
        if (!existsSync(src)) { bad.push(`${f.key.slice(0, 8)}: yedekte yok`); continue; }
        if ((await sha256File(src)) !== f.sha256_stored) { bad.push(`${f.key.slice(0, 8)}: özet tutmuyor`); continue; }
        const dst = path.join(o.filesTarget, f.key);
        await copyFile(src, dst);
        try {
          const plain = decryptBytes(await readFile(dst), key);
          const expected = rows.get(f.key);
          if (!expected || !createHash("sha256").update(plain).digest().equals(expected)) bad.push(`${f.key.slice(0, 8)}: içerik özeti kayıtla tutmuyor`);
        } catch {
          bad.push(`${f.key.slice(0, 8)}: uygulama anahtarıyla çözülemedi`);
        }
      }
      add("Bütün dosyalar geri yüklendi, çözüldü ve kayıtlı özetleriyle tutuyor", bad.length === 0 && rows.size === m.files.length, bad.length ? bad.slice(0, 10).join("; ") : `${m.files.length} dosya`);
    } finally {
      await owner.end();
    }
    return { name: m.name, ok: checks.every((x) => x.ok), checks, startedAt, finishedAt: new Date() };
  } catch (e) {
    add("Geri yükleme tamamlandı", false, e instanceof Error ? e.message : String(e));
    return { name: m.name, ok: false, checks, startedAt, finishedAt: new Date() };
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/** Geri yükleme testinin sonucunu kaydeder (restore_tests). */
export async function recordRestoreTest(url: string, r: RestoreResult, environment: string): Promise<void> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    const failed = r.checks.filter((x) => !x.ok);
    await c.query(
      "insert into restore_tests (backup_name, started_at, finished_at, status, environment, checks, error) values ($1, $2, $3, $4, $5, $6, $7)",
      [r.name, r.startedAt, r.finishedAt, r.ok ? "basarili" : "basarisiz", environment, JSON.stringify(r.checks), r.ok ? null : failed.map((x) => `${x.name}${x.detail ? `: ${x.detail}` : ""}`).join("; ").slice(0, 4000)],
    );
    if (!r.ok) await notifyAdmins(c, "Geri yükleme testi başarısız", `${r.name} yedeğinin geri yükleme testi başarısız: ${failed.map((x) => x.name).join("; ")}`);
  } finally {
    await c.end();
  }
}
