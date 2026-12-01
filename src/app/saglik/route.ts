import { maybeOne, withDb } from "@/lib/server/db";

/**
 * Sağlık kontrolü (izleme: Uptime Kuma bu adresi dakikada bir yoklar). Oturum gerektirmez; ayrıntı vermez.
 * 200: uygulama ve veritabanı çalışıyor ve (yedekleme beklenen ortamda) son başarılı yedek 2 saatten yeni.
 * 503: sorun var; yanıtta yalnızca sorunun türü yazar.
 */
export const dynamic = "force-dynamic";

export async function GET() {
  const problems: string[] = [];
  try {
    await withDb(async (db) => {
      await db.query("select 1");
      if (process.env.KAF_BACKUP_EXPECTED === "1") {
        const r = await maybeOne<{ fresh: boolean }>(db, "select max(finished_at) > now() - interval '2 hours' as fresh from backup_runs where status = 'basarili'");
        if (!r?.fresh) problems.push("yedek_gecikti");
        const failed = await maybeOne<{ n: number }>(db, "select count(*)::int as n from email_outbox where status = 'hata' and created_at > now() - interval '1 day'");
        if ((failed?.n ?? 0) > 0) problems.push("eposta_hatasi");
      }
    });
  } catch {
    problems.push("veritabani");
  }
  return Response.json({ durum: problems.length ? "sorun" : "ok", sorunlar: problems }, {
    status: problems.length ? 503 : 200,
    headers: { "Cache-Control": "no-store" },
  });
}
