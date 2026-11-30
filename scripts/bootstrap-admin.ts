/**
 * İlk ana yöneticiyi oluşturur. Yalnızca sistemde hiç ana yönetici yokken çalışır.
 * Kullanım (sunucuda, uygulama ortam değişkenleriyle):
 *   npm run db:bootstrap-admin -- --email ad@ornek.com --name "Ad Soyad"
 * Şifre gizli olarak sorulur. Ardından terminalde QR kodu gösterilir; doğrulama uygulamasıyla
 * taranır ve 6 haneli kod girilir. Kod doğrulanmadan hesap oluşmaz.
 */
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import QRCode from "qrcode";
import { audit } from "../src/lib/server/audit";
import { closePool, maybeOne, withTx } from "../src/lib/server/db";
import { createMemberAccount } from "../src/lib/server/members/create";
import { checkPasswordPolicy, hashPassword } from "../src/lib/server/password";
import { checkTotp, newTotpSecret, totpUri } from "../src/lib/server/totp";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function askHidden(question: string): Promise<string> {
  if (!stdin.isTTY) throw new Error("Şifre için etkileşimli terminal gerekli");
  stdout.write(question);
  stdin.setRawMode(true);
  stdin.resume();
  let value = "";
  return new Promise((resolve, reject) => {
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          stdout.write("\n");
          return resolve(value);
        }
        if (ch === "\u0003") return reject(new Error("İptal edildi"));
        if (ch === "\u007f") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function main() {
  const email = arg("email")?.trim().toLowerCase();
  const name = arg("name")?.trim();
  if (!email || !name) throw new Error('Kullanım: --email ad@ornek.com --name "Ad Soyad"');

  const exists = await withTx((db) => maybeOne(db, "select 1 from member_roles where role = 'ana_yonetici' and valid_to is null"));
  if (exists) throw new Error("Sistemde zaten bir ana yönetici var. Bu betik yalnızca ilk kurulum içindir.");

  const password = await askHidden("Şifre: ");
  const policy = checkPasswordPolicy(password, { email, fullName: name });
  if (policy) throw new Error(policy);
  if ((await askHidden("Şifre (tekrar): ")) !== password) throw new Error("Şifreler aynı değil");

  const secret = newTotpSecret();
  const uri = totpUri(secret, email);
  console.log("\nDoğrulama uygulamanızla bu QR kodunu tarayın:\n");
  console.log(await QRCode.toString(uri, { type: "terminal", small: true }));
  console.log(`Taranamıyorsa elle girin: ${secret}\n`);
  const rl = createInterface({ input: stdin, output: stdout });
  const code = await rl.question("Uygulamadaki 6 haneli kod: ");
  rl.close();
  const step = await checkTotp(secret, code);
  if (step === null) throw new Error("Kod doğrulanamadı. Hesap oluşturulmadı; betiği yeniden çalıştırın.");

  const result = await withTx(async (db) => {
    const r = await createMemberAccount(db, {
      fullName: name,
      email,
      phone: null,
      passwordHash: await hashPassword(password),
      totpSecret: secret,
      totpStep: step,
      role: "ana_yonetici",
      createdBy: null,
      reason: "İlk kurulum: ana yönetici",
    });
    await audit(db, {
      actorUserId: null,
      actorIp: null,
      action: "sistem_kurulumu",
      entityType: "member",
      entityId: r.memberId,
      newValue: { email, full_name: name, role: "ana_yonetici" },
      reason: "İlk ana yöneticinin komut satırından oluşturulması",
    });
    return r;
  });
  console.log("\nAna yönetici oluşturuldu. Kurtarma kodlarınız (bir kez gösterilir, güvenli yere yazın):\n");
  for (const c of result.recoveryCodes) console.log("  " + c);
}

main()
  .catch((e) => {
    console.error("Hata:", e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(closePool);
