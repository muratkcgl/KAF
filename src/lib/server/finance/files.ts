import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { filesDir } from "../config";
import { decryptBytes, encryptBytes } from "../crypto";
import { one, type Db } from "../db";
import { KafError } from "../errors";

export type FilePurpose = "dekont" | "fiyat_belgesi" | "sahiplik_belgesi" | "islem_belgesi";
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

/** Dosya türü uzantıya veya tarayıcının bildirdiğine göre değil, içeriğin ilk baytlarına göre belirlenir. */
export function sniffMime(buf: Buffer): "application/pdf" | "image/jpeg" | "image/png" | null {
  if (buf.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  return null;
}

/**
 * Dosyayı doğrular, şifreleyip web kökü dışındaki dizine rastgele adla yazar ve kaydını oluşturur.
 * Virüs taraması (ClamAV) canlı sunucu kurulumunda (Aşama 6) eklenecek; o zamana kadar "taranmadi".
 */
export async function storeFile(
  db: Db,
  userId: string,
  input: { data: Buffer; originalName: string; purpose: FilePurpose },
): Promise<string> {
  if (input.data.length === 0) throw new KafError("dosya", "Dosya boş.");
  if (input.data.length > MAX_FILE_BYTES) throw new KafError("dosya", "Dosya en fazla 10 MB olabilir.");
  const mime = sniffMime(input.data);
  if (!mime) throw new KafError("dosya", "Yalnızca PDF, JPG veya PNG yükleyebilirsiniz.");
  const key = randomBytes(24).toString("hex");
  const dir = filesDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(path.join(dir, key), encryptBytes(input.data), { mode: 0o600, flag: "wx" });
  const name = input.originalName.replace(/[^\p{L}\p{N} ._-]/gu, "_").slice(0, 200) || "dosya";
  const f = await one<{ id: string }>(
    db,
    `insert into files (storage_key, sha256, mime_type, size_bytes, original_name, purpose, uploaded_by)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [key, createHash("sha256").update(input.data).digest(), mime, input.data.length, name, input.purpose, userId],
  );
  return f.id;
}

export async function loadFileContent(storageKey: string): Promise<Buffer> {
  if (!/^[0-9a-f]{48}$/.test(storageKey)) throw new Error("Geçersiz depolama anahtarı");
  return decryptBytes(await readFile(path.join(filesDir(), storageKey)));
}

/** FormData'dan gelen dosyayı okur; dosya seçilmemişse null. */
export async function fileFromForm(v: FormDataEntryValue | null): Promise<{ data: Buffer; originalName: string } | null> {
  if (!v || typeof v === "string" || v.size === 0) return null;
  if (v.size > MAX_FILE_BYTES) throw new KafError("dosya", "Dosya en fazla 10 MB olabilir.");
  return { data: Buffer.from(await v.arrayBuffer()), originalName: v.name };
}
