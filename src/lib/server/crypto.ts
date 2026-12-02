import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { config } from "./config";

/** URL'de kullanılabilen, tahmin edilemez belirteç (256 bit). */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

function key(): Buffer {
  return Buffer.from(config().KAF_ENCRYPTION_KEY, "base64");
}

/** AES-256-GCM. Biçim: "v1:" + base64(iv[12] | tag[16] | şifreli metin). */
export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return "v1:" + Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64");
}

export function decryptSecret(enc: string): string {
  if (!enc.startsWith("v1:")) throw new Error("Bilinmeyen şifreleme biçimi");
  const raw = Buffer.from(enc.slice(3), "base64");
  const decipher = createDecipheriv("aes-256-gcm", key(), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}

/** Dosya içeriği için AES-256-GCM. Biçim: "KAF1" | iv[12] | tag[16] | şifreli içerik. */
export function encryptBytes(plain: Buffer): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([Buffer.from("KAF1"), iv, cipher.getAuthTag(), ct]);
}

/** k verilmezse uygulamanın anahtarı kullanılır (geri yükleme testi anahtarı ayrıca verir). */
export function decryptBytes(enc: Buffer, k?: Buffer): Buffer {
  if (enc.subarray(0, 4).toString("latin1") !== "KAF1") throw new Error("Bilinmeyen dosya şifreleme biçimi");
  const decipher = createDecipheriv("aes-256-gcm", k ?? key(), enc.subarray(4, 16));
  decipher.setAuthTag(enc.subarray(16, 32));
  return Buffer.concat([decipher.update(enc.subarray(32)), decipher.final()]);
}
