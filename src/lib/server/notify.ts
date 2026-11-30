import { now } from "./clock";
import { one, type Db } from "./db";

/**
 * Uygulama içi bildirim oluşturur; istenirse e-posta kuyruğuna da ekler. E-posta servisi henüz
 * seçilmediği için kuyruktaki e-postalar gönderilmez, "bekliyor" durumunda kalır.
 */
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
  if (n.email) {
    const u = await one<{ email: string }>(db, "select email from users where id = $1", [userId]);
    await queueEmail(db, u.email, `KAF: ${n.title}`, n.body);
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
