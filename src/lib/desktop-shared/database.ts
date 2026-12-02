import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { runMigrations } from "../server/migrations";

/**
 * Programın içindeki PostgreSQL'in yönetimi (masaüstü). Veritabanı yalnızca bu bilgisayardan (127.0.0.1) erişilir.
 * Roller sunucu kurulumundakiyle aynıdır: kaf_owner tabloların sahibi (göçler, yedek anahtarı okuma),
 * kaf_app uygulamanın bağlandığı rol (silme/boşaltma/şema değiştirme yetkisi yok).
 */

export interface DbSecrets {
  superPassword: string;
  ownerPassword: string;
  appPassword: string;
}

export function newDbSecrets(): DbSecrets {
  const p = () => randomBytes(24).toString("base64url");
  return { superPassword: p(), ownerPassword: p(), appPassword: p() };
}

export interface RunningDb {
  port: number;
  stop: () => Promise<void>;
  superUrl: (db?: string) => string;
  ownerUrl: string;
  appUrl: string;
}

interface PgBinaries { pg_ctl: string; initdb: string; postgres: string }

/** Programla gelen PostgreSQL dosyaları (işletim sistemine göre ayrı pakette). */
const PG_PACKAGES: Record<string, string> = {
  "win32-x64": "@embedded-postgres/windows-x64",
  "linux-x64": "@embedded-postgres/linux-x64",
  "darwin-arm64": "@embedded-postgres/darwin-arm64",
  "darwin-x64": "@embedded-postgres/darwin-x64",
};
async function pgBinaries(): Promise<PgBinaries> {
  const key = `${process.platform}-${process.arch}`;
  const pkg = PG_PACKAGES[key];
  if (!pkg) throw new Error(`Bu işletim sistemi desteklenmiyor (${key})`);
  return (await import(pkg)) as PgBinaries;
}

function run(file: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 180_000, env: { ...process.env, LC_MESSAGES: "C" } }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
      resolve({ code, out: `${stdout}${stderr}`.trim() });
    });
  });
}

/**
 * "pg_ctl start" için: veritabanı süreci pg_ctl'in çıktı kanallarını devralır ve açık kalır (Windows'ta);
 * çıktı beklenirse komut hiç bitmemiş görünür. Bu yüzden çıktı alınmaz, yalnızca pg_ctl'in kendi çıkışı beklenir
 * (ayrıntı veritabanı günlüğündedir).
 */
function runDetached(file: string, args: string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { windowsHide: true, stdio: "ignore", env: { ...process.env, LC_MESSAGES: "C" } });
    const t = setTimeout(() => { child.kill(); resolve(124); }, 180_000);
    child.on("error", () => { clearTimeout(t); resolve(1); });
    child.on("exit", (code) => { clearTimeout(t); resolve(code ?? 1); });
  });
}

function url(user: string, password: string, port: number, db: string): string {
  return `postgres://${user}:${encodeURIComponent(password)}@127.0.0.1:${port}/${db}`;
}

/** Boş veritabanı klasörü oluşturur (initdb). Yönetici şifresi geçici, yalnızca bu kullanıcının okuyabildiği bir dosyayla verilir. */
async function initDatabase(bin: PgBinaries, dir: string, superPassword: string, log?: (m: string) => void): Promise<void> {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "kaf-initdb-"));
  const pwfile = path.join(tmp, "pw");
  try {
    await writeFile(pwfile, `${superPassword}\n`, { mode: 0o600 });
    const r = await run(bin.initdb, [
      `--pgdata=${dir}`, "--auth=scram-sha-256", "--username=postgres", `--pwfile=${pwfile}`,
      "--encoding=UTF8", "--locale=C", "--lc-messages=C",
    ]);
    log?.(r.out);
    if (r.code !== 0) throw new Error(`Veritabanı oluşturulamadı: ${r.out}`);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/**
 * Veritabanını başlatır; klasör boşsa önce oluşturur (initdb). Başlatma ve durdurma pg_ctl ile yapılır:
 * durdurma "fast" kipte, yani temiz kapanıştır (Windows'ta da süreç zorla öldürülmez); kapanış yedeği bu yüzden tutarlıdır.
 * pg_ctl ve initdb, Windows'ta yönetici hesabıyla da kısıtlı yetkiyle çalıştırır. (embedded-postgres paketinin yalnızca
 * PostgreSQL dosyaları kullanılır; kendi kodu yüklenmez, çünkü kapanış sinyalinde süreci 5 saniyede sonlandırıyor.)
 */
export async function startDatabase(o: { dir: string; port: number; secrets: DbSecrets; init: boolean; log?: (m: string) => void }): Promise<RunningDb> {
  const bin = await pgBinaries();
  if (o.init) await initDatabase(bin, o.dir, o.secrets.superPassword, o.log);
  // Program bir önceki seferde beklenmedik kapandıysa veritabanı açık kalmış olabilir: önce temizce kapatılır.
  if ((await run(bin.pg_ctl, ["status", "-D", o.dir])).code === 0) {
    o.log?.("Önceki oturumdan açık kalan veritabanı kapatılıyor");
    await run(bin.pg_ctl, ["stop", "-D", o.dir, "-m", "fast", "-w", "-t", "120"]);
  }
  const logFile = path.join(path.dirname(o.dir), "veritabani-gunluk.txt");
  const opts = `-p ${o.port} -c listen_addresses=127.0.0.1 -c max_connections=30`;
  const started = await runDetached(bin.pg_ctl, ["start", "-D", o.dir, "-w", "-t", "120", "-l", logFile, "-o", opts]);
  if (started !== 0) {
    const tail = await readFile(logFile, "utf8").then((t) => t.split("\n").slice(-15).join("\n"), () => "");
    throw new Error(`Veritabanı başlatılamadı (pg_ctl ${started})\n${tail}`);
  }
  o.log?.("veritabanı başladı");
  let stopped = false;
  return {
    port: o.port,
    stop: async () => {
      if (stopped) return;
      const r = await run(bin.pg_ctl, ["stop", "-D", o.dir, "-m", "fast", "-w", "-t", "120"]);
      o.log?.(r.out);
      if (r.code !== 0 && (await run(bin.pg_ctl, ["status", "-D", o.dir])).code === 0) throw new Error(`Veritabanı durdurulamadı: ${r.out}`);
      stopped = true;
    },
    superUrl: (db = "postgres") => url("postgres", o.secrets.superPassword, o.port, db),
    ownerUrl: url("kaf_owner", o.secrets.ownerPassword, o.port, "kaf"),
    appUrl: url("kaf_app", o.secrets.appPassword, o.port, "kaf"),
  };
}

async function withClient<T>(connectionString: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** İlk kurulum: roller, veritabanı, göçler ve tek kullanıcı biçimi. Tekrar çalıştırılırsa yalnızca eksik göçleri uygular. */
export async function provisionDatabase(db: RunningDb, secrets: DbSecrets, migrationsDir: string): Promise<string[]> {
  await withClient(db.superUrl(), async (c) => {
    const q = (s: string) => c.query(s);
    const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
    if (!(await c.query("select 1 from pg_roles where rolname = 'kaf_owner'")).rowCount) await q(`create role kaf_owner login password ${lit(secrets.ownerPassword)}`);
    if (!(await c.query("select 1 from pg_roles where rolname = 'kaf_app'")).rowCount) await q(`create role kaf_app login password ${lit(secrets.appPassword)}`);
    if (!(await c.query("select 1 from pg_database where datname = 'kaf'")).rowCount) await q("create database kaf owner kaf_owner");
  });
  await withClient(db.superUrl("kaf"), async (c) => {
    await c.query("alter schema public owner to kaf_owner");
    await c.query("revoke create on schema public from public");
    await c.query("grant usage on schema public to kaf_app");
  });
  const applied = await runMigrations(db.ownerUrl, migrationsDir);
  await withClient(db.ownerUrl, async (c) => {
    await c.query("insert into kurulum_ayari (tek_kullanici) values (true) on conflict do nothing");
    const r = await c.query<{ v: boolean }>("select kaf_tek_kullanici() as v");
    if (!r.rows[0]?.v) throw new Error("Bu veritabanı çok kullanıcılı (sunucu) biçimde kurulmuş; masaüstü programıyla açılamaz");
  });
  return applied;
}

export async function readBackupKey(ownerUrl: string): Promise<{ key: Buffer; wrappedKey: Buffer; salt: Buffer } | null> {
  return withClient(ownerUrl, async (c) => {
    const r = await c.query<{ anahtar: Buffer; sarili_anahtar: Buffer; tuz: Buffer }>("select anahtar, sarili_anahtar, tuz from yedek_anahtari");
    const row = r.rows[0];
    return row ? { key: row.anahtar, wrappedKey: row.sarili_anahtar, salt: row.tuz } : null;
  });
}

export interface DbCheck {
  label: string;
  ok: boolean;
  detail?: string;
}

/** Açılan (ör. geri yüklenen) veritabanının bütünlük denetimleri. */
export async function verifyDatabase(ownerUrl: string): Promise<DbCheck[]> {
  return withClient(ownerUrl, async (c) => {
    const out: DbCheck[] = [];
    const bad = (await c.query<{ bad_seq: string; problem: string }>("select * from kaf_audit_verify()")).rows[0];
    out.push({ label: "Değişiklik geçmişi (denetim zinciri) bozulmamış", ok: !bad, detail: bad ? `${bad.bad_seq}: ${bad.problem}` : undefined });
    const unbalanced = (await c.query<{ n: string }>("select count(*)::text as n from (select entry_id from journal_lines group by entry_id having sum(tl_amount) <> 0) x")).rows[0]!.n;
    out.push({ label: "Defterdeki her kayıt dengede", ok: unbalanced === "0", detail: unbalanced === "0" ? undefined : `${unbalanced} dengesiz kayıt` });
    const negative = (await c.query<{ n: string }>(
      "select count(*)::text as n from (select member_id from unit_transactions group by member_id having sum(units_delta) < 0) x",
    )).rows[0]!.n;
    out.push({ label: "Hiçbir üyenin birimi eksiye düşmemiş", ok: negative === "0" });
    const single = (await c.query<{ v: boolean }>("select kaf_tek_kullanici() as v")).rows[0]!.v;
    out.push({ label: "Masaüstü (tek kullanıcı) kurulumu", ok: single });
    const key = (await c.query("select 1 from yedek_anahtari")).rowCount === 1;
    out.push({ label: "Yedek anahtarı mevcut", ok: key || !(await c.query("select 1 from member_roles where role = 'ana_yonetici'")).rowCount });
    return out;
  });
}
