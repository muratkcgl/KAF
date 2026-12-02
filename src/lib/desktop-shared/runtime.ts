import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import net from "node:net";
import path from "node:path";
import { layout, openData, restoreBackup, stopAndBackup, type OpenedData, type RestoreResult } from "./lifecycle";
import { copyLatestBackup } from "./backup";

/**
 * Masaüstü programının çalışma zamanı (Electron'dan bağımsız; uçtan uca testler de bunu kullanır):
 * gömülü veritabanını açar, Next.js sunucusunu yalnızca 127.0.0.1'de ayrı bir süreçte başlatır, kapanışta yedek alır.
 */
export interface RuntimeOptions {
  /** Veri klasörü (Windows'ta %APPDATA%\KAF Veri). */
  dataDir: string;
  /** Uygulama dosyalarının klasörü (.next, node_modules, db, assets). */
  appDir: string;
  appVersion: string;
  /** Next.js'i çalıştıracak Node (Electron'da process.execPath + ELECTRON_RUN_AS_NODE). */
  nodeExec: string;
  nodeEnv?: Record<string, string>;
  log: (m: string) => void;
  /** Sabit port ve belirteç (yalnızca testler); verilmezse boş port ve rastgele belirteç. */
  webPort?: number;
  token?: string;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

export class DesktopRuntime {
  readonly token: string;
  private data: OpenedData | null = null;
  private web: ChildProcess | null = null;
  private webPort = 0;
  private stopping = false;
  onWebExit: ((code: number | null) => void) | null = null;

  constructor(private readonly o: RuntimeOptions) {
    this.token = o.token ?? randomBytes(32).toString("hex");
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.webPort}`;
  }

  get backupDir(): string {
    return layout(this.o.dataDir).backups;
  }

  private get migrationsDir(): string {
    return path.join(this.o.appDir, "db", "migrations");
  }

  async start(): Promise<void> {
    this.data = await openData(this.o.dataDir, { port: await freePort(), migrationsDir: this.migrationsDir, log: (m) => this.o.log(`[pg] ${m}`) });
    this.webPort ||= this.o.webPort ?? (await freePort());
    await this.startWeb();
  }

  private async startWeb(): Promise<void> {
    if (!this.data) throw new Error("Veritabanı açık değil");
    const L = layout(this.o.dataDir);
    const env: NodeJS.ProcessEnv = {
      ...(this.o.nodeEnv ?? {}),
      // Windows'un çalışması için gereken temel değişkenler; başka hiçbir ortam değişkeni sunucuya geçmez.
      ...Object.fromEntries(["PATH", "Path", "SystemRoot", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOME"].filter((k) => process.env[k]).map((k) => [k, process.env[k]!])),
      NODE_ENV: "production",
      NEXT_TELEMETRY_DISABLED: "1",
      KAF_ENV: "masaustu",
      DATABASE_URL: this.data.db.appUrl,
      KAF_ENCRYPTION_KEY: this.data.settings.encryptionKey,
      KAF_BASE_URL: this.baseUrl,
      KAF_TRUSTED_PROXY_HOPS: "0",
      KAF_FILES_DIR: L.files,
      KAF_BACKUP_DIR: L.backups,
      KAF_DESKTOP_TOKEN: this.token,
    };
    const nextBin = path.join(this.o.appDir, "node_modules", "next", "dist", "bin", "next");
    const child = spawn(this.o.nodeExec, [nextBin, "start", "-H", "127.0.0.1", "-p", String(this.webPort)], {
      cwd: this.o.appDir, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    this.web = child;
    child.stdout?.on("data", (c: Buffer) => this.o.log(`[web] ${c.toString().trimEnd()}`));
    child.stderr?.on("data", (c: Buffer) => this.o.log(`[web!] ${c.toString().trimEnd()}`));
    child.on("exit", (code) => {
      if (this.web === child) this.web = null;
      if (!this.stopping) this.onWebExit?.(code);
    });
    await this.waitForWeb();
  }

  private async waitForWeb(): Promise<void> {
    const until = Date.now() + 90_000;
    while (Date.now() < until) {
      if (!this.web) throw new Error("Program sunucusu açılamadı (ayrıntı günlük dosyasında)");
      try {
        const r = await fetch(`${this.baseUrl}/giris`, { headers: { "x-kaf-masaustu": this.token }, redirect: "manual" });
        if (r.status < 500) return;
      } catch {
        // henüz açılmadı
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error("Program sunucusu 90 saniyede açılmadı");
  }

  private async stopWeb(): Promise<void> {
    const child = this.web;
    if (!child) return;
    this.stopping = true;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 10_000);
      child.once("exit", () => { clearTimeout(t); resolve(); });
      child.kill();
    });
    this.web = null;
    this.stopping = false;
  }

  /** Kapanış: web sunucusunu ve veritabanını durdurur, şifreli yedek alır. */
  async shutdown(): Promise<{ backup: string | null }> {
    await this.stopWeb();
    if (!this.data) return { backup: null };
    const db = this.data.db;
    this.data = null;
    const r = await stopAndBackup(this.o.dataDir, db, this.o.appVersion);
    return { backup: r.file };
  }

  /** Program açıkken yedek: kısa süre durur, yedek alır, yeniden açılır. */
  async backupNow(): Promise<{ backup: string | null }> {
    const r = await this.shutdown();
    await this.start();
    return r;
  }

  async copyLatestTo(targetDir: string): Promise<string> {
    return (await copyLatestBackup(this.backupDir, targetDir)).file;
  }

  /** Yedekten geri yükleme: önce mevcut durumun yedeği alınır, sonra yedek denetlenip yerine konur. */
  async restore(file: string, password: string): Promise<RestoreResult> {
    await this.shutdown();
    try {
      return await restoreBackup(this.o.dataDir, file, password, { port: await freePort(), migrationsDir: this.migrationsDir, log: (m) => this.o.log(`[geri] ${m}`) });
    } finally {
      await this.start();
    }
  }
}
