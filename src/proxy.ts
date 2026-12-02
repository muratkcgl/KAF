import { NextResponse, type NextRequest } from "next/server";

/** Masaüstü programında açılmayan (çok kullanıcılı/internet) sayfalar. */
const DESKTOP_BLOCKED = [
  /^\/(davet|basvuru|oylama|devir|panel|guvenlik|cekim|yatirimlar|duzeltmeler|limitler|para-yatirma|alim-satim|fiyatlar|fiziki-altin|ekstre|uyeler|cevrimdisi)(\/|$)/,
  /^\/giris\/dogrulama/,
  /^\/yonetim\/(davetler|basvurular)/,
  /^\/kapanis(\/[^/]+)?\/?$/,
];

/**
 * Masaüstü: istekler yalnızca programın kendi penceresinden gelir. Pencere her isteğe programın açılışta ürettiği
 * gizli belirteci ekler; bilgisayardaki başka bir tarayıcı veya web sayfası (localhost'a istek atsa bile) giremez.
 */
function desktopGate(request: NextRequest): NextResponse | null {
  if (process.env.KAF_ENV !== "masaustu") return null;
  const token = process.env.KAF_DESKTOP_TOKEN;
  const base = process.env.KAF_BASE_URL ?? "";
  if (!token || request.headers.get("x-kaf-masaustu") !== token || `http://${request.headers.get("host")}` !== base) {
    return new NextResponse("Bu program yalnızca KAF penceresinden kullanılır.", { status: 403 });
  }
  if (DESKTOP_BLOCKED.some((r) => r.test(request.nextUrl.pathname))) {
    return NextResponse.redirect(new URL("/", base));
  }
  return null;
}

/** Her istekte yeni bir nonce ile katı İçerik Güvenliği Politikası (CSP). */
export function proxy(request: NextRequest) {
  const gate = desktopGate(request);
  if (gate) return gate;
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const isDev = process.env.NODE_ENV === "development";
  const https = (process.env.KAF_BASE_URL ?? "").startsWith("https://");
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(https ? ["upgrade-insecure-requests"] : []),
  ].join("; ");
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

export const config = {
  matcher: [
    {
      source: "/((?!_next/static|_next/image|favicon.ico|icons/|sw.js|manifest.webmanifest).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
