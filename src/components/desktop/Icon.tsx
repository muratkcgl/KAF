/** Menü ve hızlı işlem simgeleri (çizgi simgeler, dış kaynak yok). */
export type IconName =
  | "ana" | "uyeler" | "giris" | "cikis" | "fiyat" | "takas" | "gider" | "takvim" | "rapor" | "hesap" | "limit" | "yedek" | "gecmis" | "sifre" | "kilit";

const PATHS: Record<IconName, string> = {
  ana: "M3 11l9-7 9 7M5 10v10h5v-6h4v6h5V10",
  uyeler: "M16 20v-1a4 4 0 00-4-4H6a4 4 0 00-4 4v1M9 11a4 4 0 100-8 4 4 0 000 8M22 20v-1a4 4 0 00-3-3.9M16 3.1a4 4 0 010 7.8",
  giris: "M12 3v12M7 10l5 5 5-5M4 21h16",
  cikis: "M12 15V3M7 8l5-5 5 5M4 21h16",
  fiyat: "M3 17l6-6 4 4 8-8M15 7h6v6",
  takas: "M7 4L3 8l4 4M3 8h14M17 20l4-4-4-4M21 16H7",
  gider: "M4 4h16v16H4zM8 9h8M8 13h8M8 17h5",
  takvim: "M4 6h16v14H4zM4 10h16M8 3v5M16 3v5",
  rapor: "M4 20V10M10 20V4M16 20v-7M22 20H2",
  hesap: "M3 10l9-6 9 6M5 10v8M9 10v8M15 10v8M19 10v8M3 21h18",
  limit: "M12 3a9 9 0 100 18 9 9 0 000-18zM12 7v5l3 3",
  yedek: "M12 3c4.4 0 8 1.3 8 3v12c0 1.7-3.6 3-8 3s-8-1.3-8-3V6c0-1.7 3.6-3 8-3zM4 6c0 1.7 3.6 3 8 3s8-1.3 8-3M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3",
  gecmis: "M3 12a9 9 0 103-6.7L3 8M3 3v5h5M12 8v4l3 2",
  sifre: "M15 7a3 3 0 11-6 0 3 3 0 016 0zM12 10v11M12 15h4M12 18h3",
  kilit: "M6 11h12v10H6zM8 11V7a4 4 0 018 0v4",
};

export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  return (
    <svg className="simge" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}
