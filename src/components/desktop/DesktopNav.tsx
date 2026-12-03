"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Icon, type IconName } from "./Icon";

const GROUPS: { title: string; items: { href: string; label: string; icon: IconName }[] }[] = [
  {
    title: "Genel",
    items: [
      { href: "/", label: "Ana sayfa", icon: "ana" },
      { href: "/masaustu/uyeler", label: "Üyeler", icon: "uyeler" },
    ],
  },
  {
    title: "Para ve piyasa",
    items: [
      { href: "/masaustu/para-girisi", label: "Para girişi", icon: "giris" },
      { href: "/masaustu/cekim", label: "Para çekme", icon: "cikis" },
      { href: "/masaustu/fiyat", label: "Kur ve altın fiyatı", icon: "fiyat" },
      { href: "/masaustu/alim-satim", label: "Alım-satım", icon: "takas" },
      { href: "/giderler", label: "Gider ve gelir", icon: "gider" },
    ],
  },
  {
    title: "Kapanış ve rapor",
    items: [
      { href: "/masaustu/ay-sonu", label: "Ay sonu", icon: "takvim" },
      { href: "/raporlar", label: "Raporlar", icon: "rapor" },
    ],
  },
  {
    title: "Ayarlar",
    items: [
      { href: "/hesaplar", label: "Hesaplar", icon: "hesap" },
      { href: "/limitler", label: "Limitler", icon: "limit" },
      { href: "/masaustu/yedek", label: "Yedek", icon: "yedek" },
      { href: "/yonetim/denetim", label: "Değişiklik geçmişi", icon: "gecmis" },
      { href: "/masaustu/sifre", label: "Şifre", icon: "sifre" },
    ],
  },
];

/** Masaüstü programının yan menüsü; açık sayfa vurgulanır. */
export function DesktopNav({ logout }: { logout: React.ReactNode }) {
  const path = usePathname();
  const active = (href: string) => (href === "/" ? path === "/" : path === href || path.startsWith(href + "/"));
  return (
    <nav aria-label="Ana menü" className="yan-menu">
      {GROUPS.map((g) => (
        <div key={g.title} className="menu-grubu">
          <span className="menu-baslik">{g.title}</span>
          {g.items.map((it) => (
            <Link key={it.href} href={it.href} className={active(it.href) ? "aktif" : undefined} aria-current={active(it.href) ? "page" : undefined}>
              <Icon name={it.icon} size={18} />
              <span>{it.label}</span>
            </Link>
          ))}
        </div>
      ))}
      <div className="menu-alt">{logout}</div>
    </nav>
  );
}
