import "server-only";
import { cookies, headers } from "next/headers";
import { config } from "@/lib/server/config";
import type { RequestMeta } from "@/lib/server/actor";

/** HTTPS üzerinden çalışırken çerezler __Host- önekiyle (yalnızca bu alan adı, Secure, Path=/) tutulur. */
function secure(): boolean {
  return config().KAF_BASE_URL.startsWith("https://");
}

export function cookieName(base: "oturum" | "giris" | "cihaz"): string {
  return secure() ? `__Host-kaf_${base}` : `kaf_${base}`;
}

export async function setCookie(base: "oturum" | "giris" | "cihaz", value: string, maxAgeSeconds?: number) {
  (await cookies()).set(cookieName(base), value, {
    httpOnly: true,
    secure: secure(),
    sameSite: "lax",
    path: "/",
    ...(maxAgeSeconds ? { maxAge: maxAgeSeconds } : {}),
  });
}

export async function readCookie(base: "oturum" | "giris" | "cihaz"): Promise<string | null> {
  return (await cookies()).get(cookieName(base))?.value ?? null;
}

export async function clearCookie(base: "oturum" | "giris" | "cihaz") {
  (await cookies()).delete(cookieName(base));
}

/**
 * İstemci IP'si. Yalnızca güvenilir ters vekil sayısı kadar sağdan X-Forwarded-For okunur;
 * böylece istemci sahte başlıkla IP kilidini atlatamaz.
 */
export async function requestMeta(): Promise<RequestMeta> {
  const h = await headers();
  const hops = config().KAF_TRUSTED_PROXY_HOPS;
  let ip: string | null = null;
  if (hops > 0) {
    const parts = (h.get("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    ip = parts[parts.length - hops] ?? null;
  }
  // Vekil yoksa (yalnızca geliştirme/test) istemcinin gönderdiği başlığa güvenilmez: IP bilinmiyor sayılır.
  if (ip && !/^[0-9a-fA-F:.]{2,45}$/.test(ip)) ip = null;
  return { ip, userAgent: h.get("user-agent")?.slice(0, 500) ?? null };
}
