import type { Metadata, Viewport } from "next";
import Link from "next/link";
import "./globals.css";
import { config } from "@/lib/server/config";
import { currentActor, currentAuthority } from "@/lib/web/auth";
import { hasCapability } from "@/lib/server/authz/roles";
import { logoutAction } from "./actions/auth";
import { ServiceWorkerRegister } from "@/components/ServiceWorkerRegister";

export const metadata: Metadata = {
  title: { default: "KAF – Kuzen Atılım Fonu", template: "%s · KAF" },
  description: "KAF üyeleri için ortak birikim ve yatırım takip uygulaması",
  robots: { index: false, follow: false },
  appleWebApp: { capable: true, title: "KAF", statusBarStyle: "default" },
  icons: { icon: "/icons/icon-192.png", apple: "/icons/apple-touch-icon.png" },
};

// Bütün sayfalar istek anında, oturum doğrulanarak üretilir; hiçbir sayfa önceden üretilip önbelleğe alınmaz.
export const dynamic = "force-dynamic";

export const viewport: Viewport = { themeColor: "#1f4e79", width: "device-width", initialScale: 1 };

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const env = config().KAF_ENV;
  const actor = await currentActor();
  const authority = actor ? await currentAuthority() : null;
  if (env === "masaustu") return <DesktopShell loggedIn={!!actor}>{children}</DesktopShell>;
  return (
    <html lang="tr">
      <body>
        {env !== "canli" && (
          <div className="deneme-bandi" data-testid="deneme-bandi">
            DENEME ORTAMI – gerçek para ve gerçek veri girmeyin ({env})
          </div>
        )}
        <header className="ust">
          <div className="ic">
            <Link href="/" className="logo">KAF</Link>
            {actor && (
              <nav aria-label="Ana menü">
                <Link href="/">Ana sayfa</Link>
                <Link href="/fon">Fon</Link>
                <Link href="/panel">Üye paneli</Link>
                <Link href="/raporlar">Raporlar</Link>
                <Link href="/kapanis">Aylık kapanış</Link>
                <Link href="/para-yatirma">Para yatırma</Link>
                <Link href="/cekim">Para çekme</Link>
                <Link href="/alim-satim">Alım-satım</Link>
                <Link href="/giderler">Giderler</Link>
                <Link href="/yatirimlar">Yatırımlar</Link>
                <Link href="/oylama">Oylama</Link>
                <Link href="/duzeltmeler">Düzeltmeler</Link>
                <Link href="/ekstre">Ekstre</Link>
                <Link href="/fiziki-altin">Fiziki altın</Link>
                <Link href="/limitler">Limitler</Link>
                <Link href="/fiyatlar">Fiyatlar</Link>
                <Link href="/hesaplar">Hesaplar</Link>
                <Link href="/uyeler">Üyeler</Link>
                <Link href="/devir">Geçici devir</Link>
                {hasCapability(authority, "uye_yonetimi") && <Link href="/yonetim/davetler">Davetler</Link>}
                {hasCapability(authority, "uye_yonetimi") && <Link href="/yonetim/basvurular">Başvurular</Link>}
                {hasCapability(authority, "denetim_kaydi") && <Link href="/yonetim/denetim">Denetim kaydı</Link>}
                <Link href="/guvenlik">Güvenlik</Link>
                <form action={logoutAction}>
                  <button type="submit">Çıkış</button>
                </form>
              </nav>
            )}
          </div>
        </header>
        {children}
        <ServiceWorkerRegister />
      </body>
    </html>
  );
}

/** Masaüstü programının menüsü: yalnızca tek kullanıcının işleri. */
function DesktopShell({ loggedIn, children }: { loggedIn: boolean; children: React.ReactNode }) {
  return (
    <html lang="tr">
      <body>
        <header className="ust">
          <div className="ic">
            <Link href="/" className="logo">KAF</Link>
            {loggedIn && (
              <nav aria-label="Ana menü">
                <Link href="/">Ana sayfa</Link>
                <Link href="/masaustu/uyeler">Üyeler</Link>
                <Link href="/masaustu/para-girisi">Para girişi</Link>
                <Link href="/masaustu/cekim">Para çekme</Link>
                <Link href="/masaustu/fiyat">Kur ve altın fiyatı</Link>
                <Link href="/masaustu/alim-satim">Alım-satım</Link>
                <Link href="/giderler">Gider ve gelir</Link>
                <Link href="/masaustu/ay-sonu">Ay sonu</Link>
                <Link href="/raporlar">Raporlar</Link>
                <Link href="/hesaplar">Hesaplar</Link>
                <Link href="/limitler">Limitler</Link>
                <Link href="/masaustu/yedek">Yedek</Link>
                <Link href="/yonetim/denetim">Değişiklik geçmişi</Link>
                <Link href="/masaustu/sifre">Şifre</Link>
                <form action={logoutAction}>
                  <button type="submit">Kilitle</button>
                </form>
              </nav>
            )}
          </div>
        </header>
        {children}
      </body>
    </html>
  );
}
