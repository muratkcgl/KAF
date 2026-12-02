import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCb } from "node:crypto";

/**
 * Yedek anahtarının yönetici şifresiyle sarılması (masaüstü programı ve sunucu ortak kullanır; veritabanına bağlı değildir).
 * Şifreden anahtar: scrypt (N=2^15, r=8, p=1), sarma: AES-256-GCM. Biçim: iv(12) | şifreli anahtar(32) | etiket(16).
 */
const N = 2 ** 15;
const R = 8;
const P = 1;

function kek(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scryptCb(password.normalize("NFC"), salt, 32, { N, r: R, p: P, maxmem: 128 * N * R * 2 }, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

export async function wrapKey(key: Buffer, password: string): Promise<{ wrapped: Buffer; salt: Buffer }> {
  if (key.length !== 32) throw new Error("Yedek anahtarı 32 bayt olmalı");
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", await kek(password, salt), iv);
  const ct = Buffer.concat([c.update(key), c.final()]);
  return { wrapped: Buffer.concat([iv, ct, c.getAuthTag()]), salt };
}

/** Yanlış şifrede null döner. */
export async function unwrapKey(wrapped: Buffer, salt: Buffer, password: string): Promise<Buffer | null> {
  if (wrapped.length !== 12 + 32 + 16) return null;
  try {
    const d = createDecipheriv("aes-256-gcm", await kek(password, salt), wrapped.subarray(0, 12));
    d.setAuthTag(wrapped.subarray(44));
    return Buffer.concat([d.update(wrapped.subarray(12, 44)), d.final()]);
  } catch {
    return null;
  }
}
