import pg from "pg";
import { runMigrations } from "../../src/lib/server/migrations";

/** Test veritabanını sıfırdan kurar: sil, oluştur, rolleri ve göçleri uygula. Yalnızca test/e2e için. */
export async function resetTestDatabase(opts: { superuserUrl: string; ownerUrl: string; dbName: string }): Promise<void> {
  if (!/^kaf_(test|e2e)$/.test(opts.dbName)) throw new Error(`Güvenlik: yalnızca test veritabanı sıfırlanabilir (${opts.dbName})`);
  const su = new pg.Client({ connectionString: opts.superuserUrl });
  await su.connect();
  try {
    for (const [role, pw] of [
      ["kaf_owner", new URL(opts.ownerUrl).password || "owner_dev"],
      ["kaf_app", "app_dev"],
    ] as const) {
      const exists = await su.query("select 1 from pg_roles where rolname = $1", [role]);
      if (exists.rowCount === 0) await su.query(`create role ${role} login password '${pw.replace(/'/g, "''")}'`);
    }
    await su.query(`drop database if exists ${opts.dbName} with (force)`);
    await su.query(`create database ${opts.dbName} owner kaf_owner`);
  } finally {
    await su.end();
  }
  const suUrl = new URL(opts.superuserUrl);
  suUrl.pathname = `/${opts.dbName}`;
  const su2 = new pg.Client({ connectionString: suUrl.toString() });
  await su2.connect();
  try {
    await su2.query("alter schema public owner to kaf_owner");
    await su2.query("revoke create on schema public from public");
    await su2.query("grant usage on schema public to kaf_app");
  } finally {
    await su2.end();
  }
  await runMigrations(opts.ownerUrl);
}

/** Süper kullanıcıyla test veritabanına bağlanır (kurcalama senaryoları için). */
export function superuserClient(superuserUrl: string, dbName: string): pg.Client {
  const u = new URL(superuserUrl);
  u.pathname = `/${dbName}`;
  return new pg.Client({ connectionString: u.toString() });
}
