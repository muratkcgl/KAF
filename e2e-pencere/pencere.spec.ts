import { mkdtemp, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";

const EXE = process.env.KAF_ELECTRON_EXE;
const PASSWORD = "Pencere-Testi-Sifre-2026!";

async function mainWindow(app: ElectronApplication): Promise<Page> {
  for (let i = 0; i < 600; i++) {
    const w = app.windows().find((p) => p.url().startsWith("http://127.0.0.1:"));
    if (w) return w;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("Program penceresi açılmadı");
}

async function launch(dataDir: string): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({
    executablePath: EXE!,
    args: process.platform === "linux" ? ["--no-sandbox"] : [],
    env: { ...process.env, KAF_DATA_DIR: dataDir } as Record<string, string>,
    timeout: 120_000,
  });
  const page = await mainWindow(app);
  await page.waitForLoadState();
  return { app, page };
}

async function login(page: Page) {
  await page.getByLabel("Şifre", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Giriş" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Kuzen Atılım Fonu");
}

async function go(page: Page, p: string) {
  await page.goto(new URL(p, page.url()).href);
}

async function addMember(page: Page, name: string) {
  await go(page, "/masaustu/uyeler");
  await page.getByLabel("Adı soyadı").fill(name);
  await page.getByRole("button", { name: "Üyeyi ekle" }).click();
  await expect(page.getByText(`${name} eklendi.`)).toBeVisible();
}

test.skip(!EXE, "KAF_ELECTRON_EXE tanımlı değil");

test("program penceresi: kurulum, yedek, USB kopyası, geri yükleme, kapanışta yedek", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "kaf-pencere-"));
  const usb = await mkdtemp(path.join(os.tmpdir(), "kaf-usb-"));
  const backups = path.join(dataDir, "yedekler");
  let { app, page } = await launch(dataDir);

  // Pencere güvenliği: sayfada Node.js yok, dışarıya istek gidemez, yalnızca yedek köprüsü var.
  expect(await page.evaluate(() => typeof (globalThis as { require?: unknown }).require)).toBe("undefined");
  expect(await page.evaluate(() => Object.keys((globalThis as unknown as { kaf: object }).kaf).sort())).toEqual(["backupNow", "copyLatestBackup", "restoreBackup"]);
  expect(await page.evaluate(() => fetch("https://example.com/").then(() => "gitti", () => "engellendi"))).toBe("engellendi");

  // Kurulum ve giriş
  await page.getByLabel("Adınız soyadınız").fill("Murat Yönetici");
  await page.getByLabel("Şifre (en az 12 karakter)").fill(PASSWORD);
  await page.getByLabel("Şifre (tekrar)").fill(PASSWORD);
  await page.getByRole("button", { name: "Kurulumu tamamla" }).click();
  await login(page);
  await addMember(page, "Ali Kuzen");

  // Şimdi yedek al
  await go(page, "/masaustu/yedek");
  await page.getByRole("button", { name: "Şimdi yedek al" }).click();
  await expect(page.getByRole("status")).toContainText("Yedek alındı", { timeout: 120_000 });
  const first = (await readdir(backups)).filter((n) => n.endsWith(".kafyedek"));
  expect(first).toHaveLength(1);

  // USB belleğe kopyala (klasör seçme penceresi testte USB klasörünü döndürür)
  await app.evaluate(({ dialog }, dir) => { dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [dir] })) as typeof dialog.showOpenDialog; }, usb);
  await page.getByRole("button", { name: "Son yedeği USB belleğe kopyala" }).click();
  await expect(page.getByRole("status")).toContainText("kopyalandı ve doğrulandı");
  expect(await readdir(usb)).toEqual(first);

  // Yedekten sonra eklenen üye, geri yüklemede gitmeli
  await addMember(page, "Sonradan Eklenen");

  // Yanlış şifreyle geri yükleme hiçbir şeye dokunmaz
  await go(page, "/masaustu/yedek");
  await app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [file] })) as typeof dialog.showOpenDialog;
    dialog.showMessageBox = (async () => ({ response: 0, checkboxChecked: false })) as typeof dialog.showMessageBox;
  }, path.join(usb, first[0]!));
  await page.getByLabel("Yedeğin şifresi").fill("Yanlis-Sifre-123456");
  await page.getByRole("button", { name: "Yedek dosyasını seç ve geri yükle" }).click();
  await expect(page.getByRole("status")).toContainText("Şifre yanlış", { timeout: 180_000 });

  // Doğru şifreyle geri yükleme: pencere yeniden yüklenir (yedekteki oturum hâlâ geçerliyse doğrudan ana sayfa açılır)
  await page.getByLabel("Yedeğin şifresi").fill(PASSWORD);
  await page.getByRole("button", { name: "Yedek dosyasını seç ve geri yükle" }).click();
  await expect(page).toHaveURL(/127\.0\.0\.1:\d+\/(giris)?$/, { timeout: 180_000 });
  if (page.url().endsWith("/giris")) await login(page);
  await go(page, "/masaustu/uyeler");
  await expect(page.getByText("Ali Kuzen")).toBeVisible();
  await expect(page.getByText("Sonradan Eklenen")).toHaveCount(0);
  const kept = (await readdir(dataDir)).filter((n) => n.startsWith("onceki-veri-"));
  expect(kept).toHaveLength(1);

  // Kapanışta yedek alınır
  const before = (await readdir(backups)).filter((n) => n.endsWith(".kafyedek")).length;
  await new Promise((r) => setTimeout(r, 1100)); // yedek adları saniye çözünürlüğünde
  await app.close();
  const after = (await readdir(backups)).filter((n) => n.endsWith(".kafyedek"));
  expect(after.length).toBe(before + 1);
  expect((await stat(path.join(backups, after.sort().at(-1)!))).size).toBeGreaterThan(1000);

  // Yeniden açılış: veriler yerinde
  ({ app, page } = await launch(dataDir));
  await login(page);
  await go(page, "/masaustu/uyeler");
  await expect(page.getByText("Ali Kuzen")).toBeVisible();
  await app.close();
});
