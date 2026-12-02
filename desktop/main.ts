/**
 * KAF masaüstü programı (Electron ana süreci).
 *
 * Açılışta: gömülü veritabanını ve programın yerel sunucusunu (yalnızca 127.0.0.1) başlatır, pencereyi açar.
 * Pencere her isteğe açılışta üretilen gizli belirteci ekler; bilgisayardaki başka bir tarayıcı veya program
 * sunucuya giremez. Kapanışta veritabanını temizce durdurur ve şifreli yedek alır.
 *
 * Veriler: %APPDATA%\KAF Veri (program kaldırılsa da silinmez).
 */
import { app, BrowserWindow, dialog, ipcMain, Menu, session, type IpcMainInvokeEvent } from "electron";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";
import { DesktopRuntime } from "../src/lib/desktop-shared/runtime";

const DATA_DIR = process.env.KAF_DATA_DIR || path.join(app.getPath("appData"), "KAF Veri");
const LOG_DIR = path.join(DATA_DIR, "gunluk");
const LOG_FILE = path.join(LOG_DIR, "program.txt");
const SMOKE = process.env.KAF_SMOKE_TEST === "1";

function log(m: string) {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    if ((statSync(LOG_FILE, { throwIfNoEntry: false })?.size ?? 0) > 5 * 1024 * 1024) renameSync(LOG_FILE, `${LOG_FILE}.1`);
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${m}\n`);
  } catch {
    // günlük yazılamasa da program çalışır
  }
  if (SMOKE) console.log(m);
}

let runtime: DesktopRuntime | null = null;
let win: BrowserWindow | null = null;
let busy = false;
let shuttingDown = false;
let shutdownDone = false;

function infoWindow(text: string): BrowserWindow {
  const w = new BrowserWindow({
    width: 440, height: 200, frame: false, resizable: false, center: true, show: !SMOKE,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  const html = `<!doctype html><meta charset="utf-8"><body style="margin:0;font:18px system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;background:#0f3d3e;color:#fff;text-align:center"><div><div style="font-size:30px;font-weight:700;margin-bottom:10px">KAF</div>${text}</div></body>`;
  void w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  return w;
}

function baseOk(url: string): boolean {
  return !!runtime && (url === runtime.baseUrl || url.startsWith(`${runtime.baseUrl}/`));
}

/** Pencere yalnızca programın kendi sunucusuyla konuşur; belirteç yalnızca oraya eklenir. */
async function lockDownSession() {
  const s = session.defaultSession;
  // Her açılışta şifre sorulur: önceki açılıştan kalan oturum çerezi silinir.
  await s.clearStorageData({ storages: ["cookies"] });
  s.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !(baseOk(d.url) || d.url.startsWith("data:") || d.url.startsWith("devtools:")) }));
  s.webRequest.onBeforeSendHeaders((d, cb) => {
    if (runtime && baseOk(d.url)) d.requestHeaders["x-kaf-masaustu"] = runtime.token;
    cb({ requestHeaders: d.requestHeaders });
  });
  s.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  s.on("will-download", (_e, item) => {
    item.setSaveDialogOptions({ title: "PDF'i kaydet", defaultPath: path.join(app.getPath("downloads"), item.getFilename()) });
  });
}

function createMainWindow() {
  win = new BrowserWindow({
    width: 1280, height: 860, minWidth: 900, minHeight: 600, show: false, title: "KAF – Kuzen Atılım Fonu",
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e, url) => { if (!baseOk(url)) e.preventDefault(); });
  win.webContents.on("render-process-gone", (_e, d) => {
    log(`pencere süreci kapandı: ${d.reason}`);
    if (d.reason !== "clean-exit" && !shuttingDown) win?.reload();
  });
  // Windows program açıkken kapatılırsa kapanış yedeğine zaman kalmayabilir; veritabanı bir sonraki açılışta kendini toparlar.
  win.on("session-end", () => log("Windows oturumu kapanıyor"));
  win.once("ready-to-show", () => { win?.maximize(); win?.show(); });
  // Program, ana pencere kapanınca kapanır (açılış ve kapanış bilgi pencereleri bunu tetiklemez).
  win.on("closed", () => { win = null; app.quit(); });
  void win.loadURL(`${runtime!.baseUrl}/giris`);
}

type Reply = { ok: boolean; message: string; checks?: { label: string; ok: boolean; detail?: string }[] };

function handle(channel: string, fn: (e: IpcMainInvokeEvent, ...args: unknown[]) => Promise<Reply>) {
  ipcMain.handle(channel, async (e, ...args) => {
    if (!baseOk(e.senderFrame?.url ?? "")) return { ok: false, message: "İzin verilmedi." };
    if (busy || !runtime) return { ok: false, message: "Başka bir işlem sürüyor; bitince tekrar deneyin." };
    busy = true;
    try {
      return await fn(e, ...args);
    } catch (err) {
      log(`${channel} hatası: ${err instanceof Error ? err.stack : String(err)}`);
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    } finally {
      busy = false;
    }
  });
}

function registerIpc() {
  handle("kaf:copyLatestBackup", async () => {
    const r = await dialog.showOpenDialog(win!, { title: "USB belleği seçin", buttonLabel: "Buraya kopyala", properties: ["openDirectory"] });
    if (r.canceled || !r.filePaths[0]) return { ok: false, message: "Vazgeçildi." };
    const file = await runtime!.copyLatestTo(r.filePaths[0]);
    log(`USB kopyası: ${file}`);
    return { ok: true, message: `Son yedek kopyalandı ve doğrulandı: ${file}. USB belleği güvenli bir yerde saklayın.` };
  });

  handle("kaf:backupNow", async () => {
    const r = await runtime!.backupNow();
    log(`elle yedek: ${r.backup ?? "yok"}`);
    return r.backup
      ? { ok: true, message: `Yedek alındı: ${path.basename(r.backup)}` }
      : { ok: false, message: "Yedek alınmadı: program henüz kurulmamış (yönetici yok)." };
  });

  handle("kaf:restoreBackup", async (_e, password) => {
    if (typeof password !== "string" || password.length === 0 || password.length > 1000) return { ok: false, message: "Şifre geçersiz." };
    const pick = await dialog.showOpenDialog(win!, {
      title: "Geri yüklenecek yedeği seçin", properties: ["openFile"], filters: [{ name: "KAF yedeği", extensions: ["kafyedek"] }],
    });
    if (pick.canceled || !pick.filePaths[0]) return { ok: false, message: "Vazgeçildi." };
    const confirm = await dialog.showMessageBox(win!, {
      type: "warning", buttons: ["Geri yükle", "Vazgeç"], defaultId: 1, cancelId: 1, title: "Yedekten geri yükle",
      message: "Seçilen yedek geri yüklensin mi?",
      detail: `${path.basename(pick.filePaths[0])}\n\nÖnce şu anki verilerin yedeği alınır. Yedek denetimlerden geçerse şu anki veriler silinmeden kenara alınır ve yedekteki veriler kullanılmaya başlanır.`,
    });
    if (confirm.response !== 0) return { ok: false, message: "Vazgeçildi." };
    const r = await runtime!.restore(pick.filePaths[0], password);
    log(`geri yükleme: ${r.ok} ${r.message} ${r.previousDir ?? ""}`);
    if (r.ok) {
      await dialog.showMessageBox(win!, {
        type: "info", title: "Geri yüklendi", message: r.message,
        detail: `${r.checks.map((c) => `${c.ok ? "✓" : "✗"} ${c.label}`).join("\n")}\n\nÖnceki veriler şu klasörde duruyor:\n${r.previousDir}\n\nYedeğin alındığı tarihteki şifreyle giriş yapın.`,
      });
      void win?.loadURL(`${runtime!.baseUrl}/giris`);
    }
    return { ok: r.ok, message: r.message, checks: r.checks };
  });
}

async function shutdown(): Promise<void> {
  if (!runtime) return;
  const r = await runtime.shutdown();
  log(r.backup ? `kapanış yedeği: ${r.backup}` : "kapandı (yedek yok)");
}

async function smokeTest(): Promise<void> {
  // Kurulum dosyasının otomatik denetimi: program açılır, sunucu belirteçle cevap verir, belirteçsiz reddeder, kapanır.
  const rt = runtime!;
  log(`duman testi başlıyor: ${rt.baseUrl}`);
  const withToken = await fetch(`${rt.baseUrl}/giris`, { headers: { "x-kaf-masaustu": rt.token } });
  const body = await withToken.text();
  const without = await fetch(`${rt.baseUrl}/giris`);
  log(`duman testi: belirteçle ${withToken.status}, belirteçsiz ${without.status}`);
  if (withToken.status !== 200 || !body.includes("KAF") || without.status !== 403) throw new Error("duman testi başarısız");
}

async function boot() {
  Menu.setApplicationMenu(null);
  log(`açılış: sürüm ${app.getVersion()}, veri ${DATA_DIR}`);
  const splash = infoWindow("Program açılıyor…");
  runtime = new DesktopRuntime({
    dataDir: DATA_DIR,
    appDir: app.getAppPath(),
    appVersion: app.getVersion(),
    nodeExec: process.execPath,
    nodeEnv: { ELECTRON_RUN_AS_NODE: "1" },
    log,
  });
  runtime.onWebExit = (code) => {
    log(`sunucu beklenmedik kapandı: ${code}`);
    if (shuttingDown) return;
    dialog.showErrorBox("KAF", `Programın sunucusu beklenmedik şekilde kapandı. Program kapanacak; verileriniz güvende.\n\nAyrıntı: ${LOG_FILE}`);
    app.quit();
  };
  try {
    await runtime.start();
  } catch (e) {
    log(`açılamadı: ${e instanceof Error ? e.stack : String(e)}`);
    splash.destroy();
    if (!SMOKE) dialog.showErrorBox("KAF açılamadı", `${e instanceof Error ? e.message : String(e)}\n\nAyrıntı: ${LOG_FILE}`);
    await runtime.shutdown().catch(() => {});
    runtime = null;
    app.exit(1);
    return;
  }
  await lockDownSession();
  if (SMOKE) {
    splash.destroy();
    let code = 0;
    try {
      await smokeTest();
    } catch (e) {
      log(`duman testi hatası: ${e instanceof Error ? `${e.stack} ${String((e as { cause?: unknown }).cause ?? "")}` : String(e)}`);
      code = 1;
    }
    shuttingDown = true;
    await shutdown().catch((e) => { log(String(e)); code = 1; });
    shutdownDone = true;
    app.exit(code);
    return;
  }
  registerIpc();
  createMainWindow();
  splash.destroy();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
  // Pencereler kapandığında kendiliğinden kapanma yok: kapanışı ana pencere başlatır (yukarıda).
  app.on("window-all-closed", () => {});
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => app.quit());
  app.on("before-quit", (e) => {
    if (shutdownDone) return;
    e.preventDefault();
    if (shuttingDown) return;
    shuttingDown = true;
    const w = infoWindow("Yedek alınıyor, program kapanıyor…<br><small>Lütfen bilgisayarı kapatmadan bekleyin.</small>");
    shutdown()
      .catch((err) => {
        log(`kapanış hatası: ${err instanceof Error ? err.stack : String(err)}`);
        dialog.showErrorBox("KAF", `Kapanışta yedek alınamadı: ${err instanceof Error ? err.message : String(err)}\nVerileriniz yerinde; bir dahaki kapanışta yeniden denenir.`);
      })
      .finally(() => {
        shutdownDone = true;
        w.destroy();
        app.quit();
      });
  });
  app.whenReady().then(boot, (e) => { log(String(e)); app.exit(1); });
}
