import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";

export const MIGRATIONS_DIR = path.join(process.cwd(), "db", "migrations");

export async function runMigrations(ownerUrl: string, dir = MIGRATIONS_DIR): Promise<string[]> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query(`create table if not exists schema_migrations (
      name text primary key, checksum text not null, applied_at timestamptz not null default now())`);
    await client.query("select pg_advisory_lock(7270000)");
    const done = new Map<string, string>(
      (await client.query<{ name: string; checksum: string }>("select name, checksum from schema_migrations")).rows.map(
        (r) => [r.name, r.checksum],
      ),
    );
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    for (const file of done.keys()) {
      if (!files.includes(file)) throw new Error(`Uygulanmış göç dosyası bulunamadı: ${file}`);
    }
    for (const file of files) {
      const sql = readFileSync(path.join(dir, file), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      const prev = done.get(file);
      if (prev) {
        if (prev !== checksum) throw new Error(`Uygulanmış göç değiştirilmiş: ${file}. Yeni bir göç dosyası ekleyin.`);
        continue;
      }
      await client.query("begin");
      try {
        await client.query(sql);
        await client.query("insert into schema_migrations (name, checksum) values ($1, $2)", [file, checksum]);
        await client.query("commit");
        applied.push(file);
      } catch (err) {
        await client.query("rollback");
        throw new Error(`${file}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    await client.query("select pg_advisory_unlock(7270000)").catch(() => {});
    await client.end();
  }
  return applied;
}
