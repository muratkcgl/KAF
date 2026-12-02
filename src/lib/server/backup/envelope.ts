import { createCipheriv, createDecipheriv, createHash, generateKeyPairSync, privateDecrypt, publicEncrypt, randomBytes, constants } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";

/**
 * Yedek şifreleme (zarf yöntemi). Her yedek dosyası rastgele bir AES-256-GCM anahtarıyla şifrelenir; bu anahtar yalnızca
 * yedek açık anahtarıyla (RSA-OAEP, SHA-256) sarılarak dosyanın başına yazılır. Sunucuda yalnızca açık anahtar durur:
 * sunucu ele geçirilse bile yedekler çözülemez. Gizli anahtar sunucudan ayrı, iki güvenli yerde saklanır (tasarım belgesi).
 *
 * Dosya biçimi: "KAFYEDEK1\n" | 4 bayt başlık uzunluğu | başlık (JSON) | şifreli veri | 16 bayt GCM doğrulama etiketi.
 */
const MAGIC = Buffer.from("KAFYEDEK1\n", "latin1");
const TAG = 16;

export function generateBackupKeyPair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 4096 });
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

/** Açık anahtarın kısa parmak izi (hangi anahtarla şifrelendiğini görmek için). */
export function keyFingerprint(publicKeyPem: string): string {
  return createHash("sha256").update(publicKeyPem.trim()).digest("hex").slice(0, 16);
}

/** Dosyayı şifreler; şifreli dosyanın SHA-256 özetini ve boyutunu döndürür. */
export async function encryptFile(src: string, dst: string, publicKeyPem: string): Promise<{ sha256: string; bytes: number }> {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const header = Buffer.from(JSON.stringify({
    alg: "AES-256-GCM", wrap: "RSA-OAEP-SHA256", key_fp: keyFingerprint(publicKeyPem), iv: iv.toString("base64"),
    wrapped_key: publicEncrypt({ key: publicKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, key).toString("base64"),
  }));
  const len = Buffer.alloc(4);
  len.writeUInt32BE(header.length);
  const prefix = Buffer.concat([MAGIC, len, header]);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(prefix);
  const hash = createHash("sha256");
  let bytes = 0;
  const out = createWriteStream(dst, { flags: "wx", mode: 0o600 });
  const tee = new Transform({
    transform(chunk: Buffer, _enc, cb) { hash.update(chunk); bytes += chunk.length; cb(null, chunk); },
  });
  tee.write(prefix);
  const body = new Transform({
    transform(chunk: Buffer, _enc, cb) { cb(null, cipher.update(chunk)); },
    flush(cb) { const fin = cipher.final(); cb(null, Buffer.concat([fin, cipher.getAuthTag()])); },
  });
  await pipeline(createReadStream(src), body, tee, out);
  return { sha256: hash.digest("hex"), bytes };
}

/** Şifreli dosyayı gizli anahtarla çözer. Doğrulama etiketi tutmazsa (bozulmuş veya değiştirilmiş yedek) hata verir. */
export async function decryptFile(src: string, dst: string, privateKeyPem: string): Promise<void> {
  const size = (await stat(src)).size;
  const fh = await open(src, "r");
  let prefixLen: number;
  let header: { iv: string; wrapped_key: string };
  const tag = Buffer.alloc(TAG);
  try {
    const head = Buffer.alloc(MAGIC.length + 4);
    await fh.read(head, 0, head.length, 0);
    if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("Yedek dosyası tanınmadı (KAF yedeği değil)");
    const hlen = head.readUInt32BE(MAGIC.length);
    if (hlen > 65536) throw new Error("Yedek başlığı bozuk");
    const hbuf = Buffer.alloc(hlen);
    await fh.read(hbuf, 0, hlen, head.length);
    header = JSON.parse(hbuf.toString("utf8"));
    prefixLen = head.length + hlen;
    if (size < prefixLen + TAG) throw new Error("Yedek dosyası eksik");
    await fh.read(tag, 0, TAG, size - TAG);
  } finally {
    await fh.close();
  }
  const prefixFh = await open(src, "r");
  const prefix = Buffer.alloc(prefixLen);
  await prefixFh.read(prefix, 0, prefixLen, 0);
  await prefixFh.close();
  const key = privateDecrypt({ key: privateKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(header.wrapped_key, "base64"));
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(header.iv, "base64"));
  decipher.setAAD(prefix);
  decipher.setAuthTag(tag);
  if (size - TAG === prefixLen) {
    // Boş içerik.
    decipher.final();
    await (await open(dst, "wx", 0o600)).close();
    return;
  }
  await pipeline(createReadStream(src, { start: prefixLen, end: size - TAG - 1 }), decipher, createWriteStream(dst, { flags: "wx", mode: 0o600 }));
}

export async function sha256File(p: string): Promise<string> {
  const h = createHash("sha256");
  await pipeline(createReadStream(p), new Transform({ transform(c: Buffer, _e, cb) { h.update(c); cb(); } }));
  return h.digest("hex");
}
