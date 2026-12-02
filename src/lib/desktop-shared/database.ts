import { randomBytes } from "node:crypto";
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

type EmbeddedCtor = new (o: Record<string, unknown>) => { initialise(): Promise<void>; start(): Promise<void>; stop(): Promise<void> };

async function embedded(): Promise<EmbeddedCtor> {
  const m = (await import("embedded-postgres")) as unknown as { default: EmbeddedCtor };
  return m.default;
}

function url(user: string, password: string, port: number, db: string): string {
  return `postgres://${user}:${encodeURIComponent(password)}@127.0.0.1:${port}/${db}`;
}

/** Veritabanını başlatır; klasör boşsa önce oluşturur (initdb). */
export async function startDatabase(o: { dir: string; port: number; secrets: DbSecrets; init: boolean; log?: (m: string) => void }): Promise<RunningDb> {
  const Embedded = await embedded();
  const pgInst = new Embedded({
    databaseDir: o.dir,
    port: o.port,
    user: "postgres",
    password: o.secrets.superPassword,
    authMethod: "scram-sha-256",
    persistent: true,
    initdbFlags: ["--encoding=UTF8", "--locale=C"],
    postgresFlags: ["-c", "listen_addresses=127.0.0.1", "-c", "max_connections=30"],
    onLog: (m: string) => o.log?.(String(m)),
    onError: (m: unknown) => o.log?.(`HATA ${String(m)}`),
  });
  if (o.init) await pgInst.initialise();
  await pgInst.start();
  return {
    port: o.port,
    stop: () => pgInst.stop(),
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
