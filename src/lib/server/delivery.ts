import nodemailer from "nodemailer";
import webpush from "web-push";
import { now } from "./clock";
import { many, withTx } from "./db";

/**
 * Bildirim kuyruklarının gönderimi (arka plan işçisi çağırır). Her satır kilitlenerek alınır (aynı anda iki işçi
 * aynı e-postayı göndermez). Hata olursa artan aralıklarla (2, 4, 8 ... dakika) en fazla 8 kez denenir.
 */
const MAX_ATTEMPTS = 8;
const backoff = (attempts: number) => new Date(now().getTime() + 2 ** attempts * 60_000);

export interface MailSettings { url: string; from: string }
export interface PushSettings { publicKey: string; privateKey: string; subject: string }

export function mailSettings(): MailSettings | null {
  const url = process.env.KAF_SMTP_URL;
  const from = process.env.KAF_MAIL_FROM;
  return url && from ? { url, from } : null;
}

export function pushSettings(): PushSettings | null {
  const publicKey = process.env.KAF_VAPID_PUBLIC_KEY;
  const privateKey = process.env.KAF_VAPID_PRIVATE_KEY;
  const subject = process.env.KAF_VAPID_SUBJECT;
  return publicKey && privateKey && subject ? { publicKey, privateKey, subject } : null;
}

export type Mailer = (m: { from: string; to: string; subject: string; text: string }) => Promise<void>;

export function smtpMailer(s: MailSettings): Mailer {
  const t = nodemailer.createTransport(s.url);
  return async (m) => { await t.sendMail(m); };
}

export async function sendPendingEmails(send: Mailer, from: string, limit = 20): Promise<{ sent: number; failed: number }> {
  return withTx(async (db) => {
    const rows = await many<{ id: string; to_email: string; subject: string; body_text: string; attempts: number }>(
      db,
      `select id, to_email, subject, body_text, attempts from email_outbox
        where status = 'bekliyor' and (next_attempt_at is null or next_attempt_at <= $1) order by created_at limit $2 for update skip locked`,
      [now(), limit],
    );
    let sent = 0, failed = 0;
    for (const r of rows) {
      try {
        await send({ from, to: r.to_email, subject: r.subject, text: r.body_text });
        await db.query("update email_outbox set status = 'gonderildi', sent_at = $2, attempts = attempts + 1, error = null where id = $1", [r.id, now()]);
        sent += 1;
      } catch (e) {
        const a = r.attempts + 1;
        await db.query(
          "update email_outbox set attempts = $2, next_attempt_at = $3, status = $4, error = $5 where id = $1",
          [r.id, a, backoff(a), a >= MAX_ATTEMPTS ? "hata" : "bekliyor", (e instanceof Error ? e.message : String(e)).slice(0, 1000)],
        );
        failed += 1;
      }
    }
    return { sent, failed };
  });
}

export type Pusher = (sub: { endpoint: string; keys: { p256dh: string; auth: string } }, payload: string) => Promise<void>;

export function webPusher(s: PushSettings): Pusher {
  webpush.setVapidDetails(s.subject, s.publicKey, s.privateKey);
  return async (sub, payload) => { await webpush.sendNotification(sub, payload, { TTL: 24 * 3600 }); };
}

export async function sendPendingPushes(push: Pusher, limit = 50): Promise<{ sent: number; failed: number; revoked: number }> {
  return withTx(async (db) => {
    const rows = await many<{ id: string; title: string; body: string; url: string | null; attempts: number; subscription_id: string; endpoint: string; p256dh: string; auth: string; revoked_at: Date | null }>(
      db,
      `select o.id, o.title, o.body, o.url, o.attempts, o.subscription_id, s.endpoint, s.p256dh, s.auth, s.revoked_at
         from push_outbox o join push_subscriptions s on s.id = o.subscription_id
        where o.status = 'bekliyor' and (o.next_attempt_at is null or o.next_attempt_at <= $1) order by o.created_at limit $2 for update of o skip locked`,
      [now(), limit],
    );
    let sent = 0, failed = 0, revoked = 0;
    for (const r of rows) {
      if (r.revoked_at) {
        await db.query("update push_outbox set status = 'hata', error = 'Cihaz bildirimleri kapatıldı' where id = $1", [r.id]);
        continue;
      }
      try {
        await push({ endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } }, JSON.stringify({ title: r.title, body: r.body, url: r.url ?? "/" }));
        await db.query("update push_outbox set status = 'gonderildi', sent_at = $2, attempts = attempts + 1 where id = $1", [r.id, now()]);
        sent += 1;
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) {
          // Abonelik tarayıcıda silinmiş: bir daha denenmez.
          await db.query("update push_subscriptions set revoked_at = $2, revoke_reason = 'Tarayıcı aboneliği sona erdi' where id = $1 and revoked_at is null", [r.subscription_id, now()]);
          await db.query("update push_outbox set status = 'hata', attempts = attempts + 1, error = $2 where id = $1", [r.id, `Abonelik sona erdi (${code})`]);
          revoked += 1;
          continue;
        }
        const a = r.attempts + 1;
        await db.query(
          "update push_outbox set attempts = $2, next_attempt_at = $3, status = $4, error = $5 where id = $1",
          [r.id, a, backoff(a), a >= MAX_ATTEMPTS ? "hata" : "bekliyor", (e instanceof Error ? e.message : String(e)).slice(0, 1000)],
        );
        failed += 1;
      }
    }
    return { sent, failed, revoked };
  });
}
