import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

/**
 * Yedek klasörünün yalnızca okunan bilgileri (ekranlar için). Yedek alma ve açma kodundan ayrı tutulur ki
 * web sunucusunun derlemesi arşivleme koduna bağlanmasın.
 *
 * Yedekler, en yeni önce.
 */
export async function listBackupFiles(backupDir: string): Promise<{ name: string; bytes: number; createdAt: Date }[]> {
  const names = await readdir(backupDir).catch(() => [] as string[]);
  const out = [];
  for (const n of names.filter((x) => /^KAF-yedek-\d{8}T\d{6}Z\.kafyedek$/.test(x)).sort().reverse()) {
    const s = await stat(path.join(backupDir, n));
    const t = n.slice(10, 26);
    out.push({ name: n, bytes: s.size, createdAt: new Date(`${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}T${t.slice(9, 11)}:${t.slice(11, 13)}:${t.slice(13, 15)}Z`) });
  }
  return out;
}

/** Son USB kopyasının bilgisi (masaüstü programı kopyalayınca yazar). */
export async function readUsbCopyInfo(backupDir: string): Promise<{ at: string; target: string } | null> {
  try {
    return JSON.parse(await readFile(path.join(backupDir, "usb-kopya.json"), "utf8")) as { at: string; target: string };
  } catch {
    return null;
  }
}

