/** Kullanıcı aracısı metninden okunabilir cihaz adı (ör. "Chrome · Android"). */
export function deviceLabel(ua: string | null): string {
  if (!ua) return "Bilinmeyen cihaz";
  const browser =
    /Edg\//.test(ua) ? "Edge" :
    /OPR\//.test(ua) ? "Opera" :
    /SamsungBrowser/.test(ua) ? "Samsung Internet" :
    /Firefox\//.test(ua) ? "Firefox" :
    /Chrome\//.test(ua) ? "Chrome" :
    /Safari\//.test(ua) ? "Safari" : "Tarayıcı";
  const os =
    /Android/.test(ua) ? "Android" :
    /iPhone|iPad|iPod/.test(ua) ? "iOS" :
    /Windows/.test(ua) ? "Windows" :
    /Mac OS X/.test(ua) ? "macOS" :
    /Linux/.test(ua) ? "Linux" : "Bilinmeyen sistem";
  return `${browser} · ${os}`;
}
