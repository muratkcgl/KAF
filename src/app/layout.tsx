import type { Metadata, Viewport } from "next";
import Link from "next/link";
import "./globals.css";
import { config } from "@/lib/server/config";
import { currentActor, currentAuthority } from "@/lib/web/auth";
import { hasCapability } from "@/lib/server/authz/roles";
import { logoutAction } from "./actions/auth";
import { ServiceWorkerRegister } from "@/components/ServiceWorkerRegister";
import { DesktopNav } from "@/components/desktop/DesktopNav";
import { Icon } from "@/components/desktop/Icon";

export const metadata: Metadata = {
  title: { default: "KAF – Kuzen Atılım Fonu", template: "%s · KAF" },
  description: "KAF üyeleri için ortak birikim ve yatırım takip uygulaması",
  robots: { index: false, follow: false },
  appleWebApp: { capable: true, title: "KAF", statusBarStyle: "default" },
  icons: { icon: "/icons/icon-192.png", apple: "/icons/apple-touch-icon.png" },
};

// Bütün sayfalar istek anında, oturum doğrulanarak üretilir; hiçbir sayfa önceden üretilip önbelleğe alınmaz.
export const dynamic = "force-dynamic";

export const viewport: Viewport = { themeColor: "#0f1b33", width: "device-width", initialScale: 1 };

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

/** Masaüstü programının kabuğu: solda gruplu menü, sağda sayfa. Yalnızca tek kullanıcının işleri. */
function DesktopShell({ loggedIn, children }: { loggedIn: boolean; children: React.ReactNode }) {
  return (
    <html lang="tr">
      <body className={loggedIn ? "masaustu" : "masaustu giris-ekrani"}>
        {loggedIn ? (
          <div className="kabuk">
            <aside className="yan">
              <Link href="/" className="marka">
                <span className="marka-simge" aria-hidden="true">K</span>
                <span className="marka-yazi">
                  <strong>KAF</strong>
                  <small>Kuzen Atılım Fonu</small>
                </span>
              </Link>
              <DesktopNav
                logout={
                  <form action={logoutAction}>
                    <button type="submit" className="kilitle">
                      <Icon name="kilit" size={18} />
                      <span>Kilitle</span>
                    </button>
                  </form>
                }
              />
            </aside>
            <div className="icerik">{children}</div>
          </div>
        ) : (
          <>
            <header className="giris-marka">
              <span className="marka-simge" aria-hidden="true">K</span>
              <span className="marka-yazi">
                <strong>KAF</strong>
                <small>Kuzen Atılım Fonu</small>
              </span>
            </header>
            {children}
          </>
        )}
      </body>
    </html>
  );
}
