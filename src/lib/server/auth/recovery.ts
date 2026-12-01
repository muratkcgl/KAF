import { randomInt, randomUUID } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";
import { now } from "../clock";
import { SECURITY } from "../config";
import { many, type Db } from "../db";

// Karışabilecek karakterler (0/O, 1/I/L) çıkarılmış alfabe: 31 karakter, kod başına ~49 bit.
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const OPTS = { memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;

function newCode(): string {
  let s = "";
  for (let i = 0; i < 10; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}

export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^0-9A-Z]/g, "");
}

/** Eski kodları geçersiz kılar, yeni 10 kod üretir. Kodlar yalnızca bir kez, burada görünür. */
export async function issueRecoveryCodes(db: Db, userId: string): Promise<string[]> {
  const at = now();
  await db.query(
    "update recovery_codes set invalidated_at = $2 where user_id = $1 and used_at is null and invalidated_at is null",
    [userId, at],
  );
  const batch = randomUUID();
  const codes = Array.from({ length: SECURITY.recoveryCodeCount }, newCode);
  for (const code of codes) {
    await db.query("insert into recovery_codes (user_id, batch_id, code_hash, created_at) values ($1, $2, $3, $4)", [
      userId,
      batch,
      await hash(normalizeRecoveryCode(code), OPTS),
      at,
    ]);
  }
  return codes;
}

/** Geçerli bir kod eşleşirse onu kullanılmış işaretler ve kalan kod sayısını döndürür; yoksa null. */
export async function consumeRecoveryCode(db: Db, userId: string, code: string): Promise<number | null> {
  const normalized = normalizeRecoveryCode(code);
  if (normalized.length !== 10) return null;
  const rows = await many<{ id: string; code_hash: string }>(
    db,
    "select id, code_hash from recovery_codes where user_id = $1 and used_at is null and invalidated_at is null for update",
    [userId],
  );
  for (const row of rows) {
    if (await verify(row.code_hash, normalized).catch(() => false)) {
      await db.query("update recovery_codes set used_at = $2 where id = $1 and used_at is null", [row.id, now()]);
      return rows.length - 1;
    }
  }
  return null;
}
