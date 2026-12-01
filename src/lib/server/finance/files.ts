import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { filesDir } from "../config";
import { decryptBytes, encryptBytes } from "../crypto";
import { one, type Db } from "../db";
import { KafError } from "../errors";
import { clamavTarget, scanBuffer } from "../virus";

export type FilePurpose = "dekont" | "fiyat_belgesi" | "sahiplik_belgesi" | "islem_belgesi" | "ekstre" | "gider_belgesi" | "odeme_belgesi" | "yatirim_belgesi" | "duzeltme_belgesi" | "aylik_rapor";
export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** Ekstre dosyası: Excel (zip imzası) veya ikili veri içermeyen düz metin CSV. */
export function sniffStatementMime(buf: Buffer): "text/csv" | typeof XLSX_MIME | null {
  if (buf.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) return XLSX_MIME;
  const sample = buf.subarray(0, 65536);
  if (sample.includes(0)) return null;
  return "text/csv";
}
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

/** Dosya türü uzantıya veya tarayıcının bildirdiğine göre değil, içeriğin ilk baytlarına göre belirlenir. */
export function sniffMime(buf: Buffer): "application/pdf" | "image/jpeg" | "image/png" | null {
  if (buf.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  return null;
}

/**
 * Dosyayı doğrular, virüs taramasından geçirir (ClamAV ayarlıysa; canlı ve deneme ortamında zorunlu), şifreleyip web kökü
 * dışındaki dizine rastgele adla yazar ve kaydını oluşturur. Tarama yapılamazsa veya zararlı bulunursa dosya kabul edilmez.
 */
export async function storeFile(
  db: Db,
  userId: string,
  input: { data: Buffer; originalName: string; purpose: FilePurpose },
): Promise<string> {
  if (input.data.length === 0) throw new KafError("dosya", "Dosya boş.");
  if (input.data.length > MAX_FILE_BYTES) throw new KafError("dosya", "Dosya en fazla 10 MB olabilir.");
  const mime = input.purpose === "ekstre" ? sniffStatementMime(input.data) : sniffMime(input.data);
  if (!mime) throw new KafError("dosya", input.purpose === "ekstre" ? "Ekstre CSV veya Excel (.xlsx) olmalı." : "Yalnızca PDF, JPG veya PNG yükleyebilirsiniz.");
  let scan: "taranmadi" | "temiz" = "taranmadi";
  const target = clamavTarget();
  if (target) {
    let r;
    try {
      r = await scanBuffer(input.data, target);
    } catch {
      throw new KafError("virus_taramasi", "Virüs taraması şu an yapılamıyor; dosya yüklenmedi. Biraz sonra yeniden deneyin.");
    }
    if (!r.clean) throw new KafError("zararli_dosya", "Dosyada zararlı yazılım bulundu; dosya yüklenmedi.");
    scan = "temiz";
  }
  const key = randomBytes(24).toString("hex");
  const dir = filesDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(path.join(dir, key), encryptBytes(input.data), { mode: 0o600, flag: "wx" });
  const name = input.originalName.replace(/[^\p{L}\p{N} ._-]/gu, "_").slice(0, 200) || "dosya";
  const f = await one<{ id: string }>(
    db,
    `insert into files (storage_key, sha256, mime_type, size_bytes, original_name, purpose, uploaded_by, scan_status)
     values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
    [key, createHash("sha256").update(input.data).digest(), mime, input.data.length, name, input.purpose, userId, scan],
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
