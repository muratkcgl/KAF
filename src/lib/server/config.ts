import { z } from "zod";

const schema = z.object({
  DATABASE_URL: z.string().min(1, "DATABASE_URL gerekli (kaf_app rolüyle bağlantı)"),
  KAF_ENV: z.enum(["gelistirme", "test", "deneme", "canli", "masaustu"]),
  // 32 baytlık anahtar, base64. TOTP gizli anahtarlarını şifrelemek için.
  KAF_ENCRYPTION_KEY: z.string().refine((v) => Buffer.from(v, "base64").length === 32, {
    message: "KAF_ENCRYPTION_KEY base64 kodlu 32 bayt olmalı",
  }),
  KAF_BASE_URL: z.string().url(),
  // Uygulamanın önündeki güvenilir ters vekil (Caddy) sayısı. 0: X-Forwarded-For dikkate alınmaz.
  KAF_TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).max(3).default(0),
  // Yüklenen dosyaların (şifreli) saklandığı dizin. Web kökünün dışında olmalı.
  KAF_FILES_DIR: z.string().min(1).optional(),
});

export type Config = z.infer<typeof schema>;

let cached: Config | null = null;

export function config(): Config {
  if (cached) return cached;
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Yapılandırma hatası: ${msg}`);
  }
  if (parsed.data.KAF_ENV === "masaustu") {
    if (!parsed.data.KAF_FILES_DIR) throw new Error("Masaüstü programında KAF_FILES_DIR tanımlanmalı");
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(parsed.data.KAF_BASE_URL)) throw new Error("Masaüstü programı yalnızca bu bilgisayardan (127.0.0.1) açılır");
  }
  if (["canli", "deneme"].includes(parsed.data.KAF_ENV)) {
    if (!parsed.data.KAF_BASE_URL.startsWith("https://")) throw new Error("Canlı ve deneme ortamında KAF_BASE_URL https:// ile başlamalı");
    if (!parsed.data.KAF_FILES_DIR) throw new Error("Canlı ve deneme ortamında KAF_FILES_DIR tanımlanmalı");
    if (!process.env.KAF_CLAMAV_HOST) throw new Error("Canlı ve deneme ortamında yüklenen dosyalar virüs taramasından geçmeli: KAF_CLAMAV_HOST tanımlanmalı");
    if (parsed.data.KAF_TRUSTED_PROXY_HOPS < 1) {
      throw new Error("Canlı ve deneme ortamında uygulama ters vekil (Caddy) arkasında çalışmalı: KAF_TRUSTED_PROXY_HOPS=1");
    }
  }
  cached = parsed.data;
  return cached;
}

export function filesDir(): string {
  return config().KAF_FILES_DIR ?? `${process.cwd()}/var/files-${config().KAF_ENV}`;
}

export function isProduction(): boolean {
  return config().KAF_ENV === "canli";
}

/** Masaüstü programı (tek bilgisayar, tek kullanıcı). Kurallar veritabanındaki kurulum ayarından okunur; bu yalnızca arayüz içindir. */
export function isDesktopApp(): boolean {
  return process.env.KAF_ENV === "masaustu";
}

/** Güvenlik ayarları (KAF Kuralları v1, Bölüm 5). */
export const SECURITY = {
  passwordMinLength: 12,
  passwordMaxLength: 128,
  /** Şifre doğrulandıktan sonra TOTP için verilen süre. */
  pendingSessionMinutes: 5,
  /** Hareketsizlikte oturum sonu. */
  idleTimeoutMinutes: 30,
  /** Oturumun en uzun ömrü. */
  absoluteSessionHours: 12,
  /** Kritik işlemler için TOTP yeniden doğrulamasının geçerlilik süresi. */
  stepUpMinutes: 5,
  /** Hesap bazında: bu kadar hatalı denemede geçici kilit. */
  accountFailureThreshold: 5,
  /** IP bazında: aynı ağdan birden çok aile üyesi girebileceği için daha yüksek. */
  ipFailureThreshold: 20,
  /** İlk kilit süresi; her yeni kilitte iki katına çıkar (24 saat içinde). */
  baseLockMinutes: 15,
  maxLockMinutes: 24 * 60,
  recoveryCodeCount: 10,
  invitationDays: 7,
  enrollmentMinutes: 30,
  /** Aynı IP'den saatte en fazla başvuru. */
  applicationsPerIpPerHour: 5,
} as const;

/** Yalnızca testler: ortam değişkenleri değişince yapılandırmayı yeniden okur. */
export function resetConfigForTests(): void {
  cached = null;
}
