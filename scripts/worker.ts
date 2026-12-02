/**
 * Arka plan işçisi (canlı ve deneme sunucusunda ayrı bir kapsayıcıda sürekli çalışır):
 * - her saat başı + 5. dakikada yedek alır (KAF_BACKUP_DIR ayarlıysa),
 * - her gün 03:30'da (İstanbul) yedek dizinini uzak konuma kopyalar (KAF_BACKUP_OFFSITE_CMD ayarlıysa; ör. restic),
 * - 30 saniyede bir e-posta (KAF_SMTP_URL) ve push (KAF_VAPID_*) kuyruklarını gönderir.
 * Aylık geri yükleme testi, gizli yedek anahtarı canlı sunucuda bulunmadığı için ayrı test ortamında çalışır (scripts/restore.ts).
 * Her hata yöneticilere bildirilir; işçi durmaz.
 */
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { notifyAdmins, runBackup } from "../src/lib/server/backup/run";
import { mailSettings, pushSettings, sendPendingEmails, sendPendingPushes, smtpMailer, webPusher } from "../src/lib/server/delivery";

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);

function istanbulParts(d: Date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Istanbul", hour: "2-digit", minute: "2-digit", day: "2-digit", hour12: false }).formatToParts(d).map((x) => [x.type, x.value]));
  return { day: p.day!, hour: Number(p.hour), minute: Number(p.minute) };
}

async function alert(title: string, body: string) {
  const url = process.env.DATABASE_OWNER_URL;
  if (!url) return;
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await notifyAdmins(c, title, body);
  } finally {
    await c.end();
  }
}

async function backup() {
  const dir = process.env.KAF_BACKUP_DIR;
  if (!dir) return;
  try {
    const r = await runBackup({
      ownerUrl: process.env.DATABASE_OWNER_URL!, backupDir: dir, filesDir: process.env.KAF_FILES_DIR!,
      publicKeyPem: await readFile(process.env.KAF_BACKUP_PUBLIC_KEY_FILE!, "utf8"), pgBin: process.env.KAF_PG_BIN || undefined,
    });
    log(`yedek alındı ${r.name} (${r.fileCount} dosya, ${r.newFiles} yeni, ${r.pruned.length} eski silindi)`);
  } catch (e) {
    log(`yedek BAŞARISIZ: ${e instanceof Error ? e.message : e}`);
  }
}

function offsite(): Promise<void> {
  const cmd = process.env.KAF_BACKUP_OFFSITE_CMD;
  if (!cmd) return Promise.resolve();
  return new Promise((resolve) => {
    const p = spawn("sh", ["-c", cmd], { stdio: ["ignore", "inherit", "pipe"] });
    let err = "";
    p.stderr.on("data", (c: Buffer) => { err += c.toString(); });
    p.on("close", (code) => {
      if (code === 0) log("uzak yedek kopyası tamam");
      else {
        log(`uzak yedek kopyası BAŞARISIZ (${code}): ${err.slice(0, 500)}`);
        alert("Uzak yedek kopyası alınamadı", `Günlük uzak kopya başarısız (çıkış kodu ${code}). ${err.slice(0, 300)}`).catch(() => {});
      }
      resolve();
    });
  });
}

async function deliver() {
  const mail = mailSettings();
  const push = pushSettings();
  try {
    if (mail) {
      const r = await sendPendingEmails(smtpMailer(mail), mail.from);
      if (r.sent || r.failed) log(`e-posta: ${r.sent} gönderildi, ${r.failed} hata`);
    }
    if (push) {
      const r = await sendPendingPushes(webPusher(push));
      if (r.sent || r.failed || r.revoked) log(`push: ${r.sent} gönderildi, ${r.failed} hata, ${r.revoked} abonelik sona erdi`);
    }
  } catch (e) {
    log(`bildirim gönderimi hatası: ${e instanceof Error ? e.message : e}`);
  }
}

let lastBackupHour = -1;
let lastOffsiteDay = "";
let busy = false;

async function tick() {
  if (busy) return;
  busy = true;
  try {
    const now = new Date();
    const t = istanbulParts(now);
    if (t.minute >= 5 && t.hour !== lastBackupHour) {
      lastBackupHour = t.hour;
      await backup();
    }
    if (t.hour === 3 && t.minute >= 30 && t.day !== lastOffsiteDay) {
      lastOffsiteDay = t.day;
      await offsite();
    }
    await deliver();
  } finally {
    busy = false;
  }
}

log(`işçi başladı (yedek: ${process.env.KAF_BACKUP_DIR ? "açık" : "kapalı"}, uzak kopya: ${process.env.KAF_BACKUP_OFFSITE_CMD ? "açık" : "kapalı"}, e-posta: ${mailSettings() ? "açık" : "kapalı"}, push: ${pushSettings() ? "açık" : "kapalı"})`);
await tick();
setInterval(() => { tick().catch((e) => log(`hata: ${e}`)); }, 30_000);
