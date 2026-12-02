import { now } from "./clock";
import { one, type Db } from "./db";
import { tekKullanici } from "./desktop/mode";

/**
 * Uygulama içi bildirim oluşturur. Önemli bildirimler (email: true) e-posta kuyruğuna ve üyenin açtığı her cihaza
 * PWA push bildirimi olarak da eklenir (talimat Madde 20). Telefon bildiriminde yalnızca başlık görünür; tutar ve
 * ayrıntı kilit ekranında görünmesin diye gövde sabittir, ayrıntı uygulamada okunur. Kuyrukları arka plan işçisi gönderir (SMTP ve Web Push
 * ayarlıysa); ayarlı değilse "bekliyor" durumunda kalır.
 */
export const PUSH_BODY = "Ayrıntılar için KAF'a giriş yapın.";

export async function notify(
  db: Db,
  userId: string,
  n: { kind: string; title: string; body: string; email?: boolean },
): Promise<void> {
  const at = now();
  await db.query(
    "insert into notifications (user_id, kind, title, body, created_at) values ($1, $2, $3, $4, $5)",
    [userId, n.kind, n.title, n.body, at],
  );
  // Masaüstü biçiminde e-posta ve telefon bildirimi gönderilmez (üyeler programa girmez).
  if (n.email && !(await tekKullanici(db))) {
    const u = await one<{ email: string }>(db, "select email from users where id = $1", [userId]);
    await queueEmail(db, u.email, `KAF: ${n.title}`, n.body);
    await db.query(
      "insert into push_outbox (subscription_id, title, body, created_at) select id, $2, $3, $4 from push_subscriptions where user_id = $1 and revoked_at is null",
      [userId, n.title.slice(0, 120), PUSH_BODY, at],
    );
  }
}

export async function queueEmail(db: Db, to: string, subject: string, body: string): Promise<void> {
  await db.query("insert into email_outbox (to_email, subject, body_text, created_at) values ($1, $2, $3, $4)", [
    to,
    subject,
    body,
    now(),
  ]);
}
