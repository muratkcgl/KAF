import { hash, verify } from "@node-rs/argon2";
import { readFileSync } from "node:fs";
import path from "node:path";
import { SECURITY } from "./config";

// OWASP önerisi: Argon2id, 19 MiB bellek, 2 tur. Bu ölçekte rahatça daha yükseğini kaldırırız.
const ARGON_OPTS = { memoryCost: 47104, timeCost: 2, parallelism: 1, outputLen: 32 } as const;

let common: Set<string> | null = null;
function commonPasswords(): Set<string> {
  if (!common) {
    const dir = path.join(process.cwd(), "src", "lib", "server", "data");
    common = new Set(
      ["common-passwords.txt", "common-passwords-tr.txt"]
        .flatMap((f) => readFileSync(path.join(dir, f), "utf8").split("\n"))
        .map((s) => s.trim().toLocaleLowerCase("tr-TR"))
        .filter(Boolean),
    );
  }
  return common;
}

/** Şifre kuralını denetler. Sorun varsa Türkçe açıklama döndürür, yoksa null. */
export function checkPasswordPolicy(password: string, ctx: { email?: string; fullName?: string } = {}): string | null {
  if (password.length < SECURITY.passwordMinLength) return `Şifre en az ${SECURITY.passwordMinLength} karakter olmalı.`;
  if (password.length > SECURITY.passwordMaxLength) return `Şifre en fazla ${SECURITY.passwordMaxLength} karakter olabilir.`;
  const lower = password.toLocaleLowerCase("tr-TR");
  if (new Set(lower).size < 5) return "Şifre çok az farklı karakter içeriyor.";
  if (/^\d+$/.test(lower)) return "Şifre yalnızca rakamlardan oluşamaz.";
  const list = commonPasswords();
  // "galatasaray1905", "password123!" gibi yaygın kök + ek kalıplarını da yakalar.
  const base = lower.replace(/[\d\W_]+$/u, "").replace(/^[\d\W_]+/u, "");
  if (list.has(lower) || (base.length >= 6 && list.has(base))) return "Bu şifre çok yaygın; tahmin edilmesi kolay.";
  const local = ctx.email?.split("@")[0]?.toLocaleLowerCase("tr-TR");
  if (local && local.length >= 4 && lower.includes(local)) return "Şifre e-posta adresinizi içermemeli.";
  for (const part of (ctx.fullName ?? "").toLocaleLowerCase("tr-TR").split(/\s+/)) {
    if (part.length >= 4 && lower.includes(part) && lower.length - part.length < 8) {
      return "Şifre büyük ölçüde adınızdan oluşmamalı.";
    }
  }
  return null;
}

export function hashPassword(password: string): Promise<string> {
  return hash(password, ARGON_OPTS);
}

export async function verifyPassword(hashed: string, password: string): Promise<boolean> {
  try {
    return await verify(hashed, password);
  } catch {
    return false;
  }
}

// Olmayan e-postayla giriş denemesinde de aynı süre harcansın (kullanıcı varlığı sızmasın).
let dummyHash: Promise<string> | null = null;
export async function burnPasswordCheck(password: string): Promise<void> {
  dummyHash ??= hashPassword("kaf-olmayan-kullanici-icin-sahte-sifre");
  await verifyPassword(await dummyHash, password);
}
