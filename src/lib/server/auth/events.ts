import { now } from "../clock";
import type { Db } from "../db";
import type { RequestMeta } from "../actor";

export type LoginEventType =
  | "sifre_hatali"
  | "sifre_dogru"
  | "totp_hatali"
  | "totp_dogru"
  | "kurtarma_kodu_hatali"
  | "kurtarma_kodu_kullanildi"
  | "hesap_kilitlendi"
  | "ip_kilitlendi"
  | "kilitli_deneme"
  | "erisim_engelli"
  | "yeni_cihaz"
  | "cikis"
  | "oturum_sonlandirildi"
  | "adim_dogrulama"
  | "adim_dogrulama_hatali"
  | "kurtarma_kodlari_yenilendi"
  | "masaustu_giris";

/** Kilit sayacına giren hatalı denemeler. */
export const FAILURE_EVENTS: LoginEventType[] = [
  "sifre_hatali",
  "totp_hatali",
  "kurtarma_kodu_hatali",
  "adim_dogrulama_hatali",
];

/** Sayaçları sıfırlayan tam başarılı giriş. */
export const SUCCESS_EVENTS: LoginEventType[] = ["totp_dogru", "kurtarma_kodu_kullanildi", "masaustu_giris"];

export async function recordLoginEvent(
  db: Db,
  e: {
    type: LoginEventType;
    userId?: string | null;
    email?: string | null;
    meta: RequestMeta;
    sessionId?: string | null;
    deviceId?: string | null;
  },
): Promise<void> {
  await db.query(
    `insert into login_events (occurred_at, user_id, email_attempted, event_type, ip, user_agent, session_id, device_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      now(),
      e.userId ?? null,
      e.email ?? null,
      e.type,
      e.meta.ip,
      e.meta.userAgent?.slice(0, 500) ?? null,
      e.sessionId ?? null,
      e.deviceId ?? null,
    ],
  );
}
