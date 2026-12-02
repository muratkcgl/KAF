import { memberMonthlyPdf } from "@/lib/server/desktop/service";
import { KafError, YetkiHatasi } from "@/lib/server/errors";
import { currentActor } from "@/lib/web/auth";

/** Bir üyenin kapanmış ay özeti (WhatsApp'tan gönderilmek üzere PDF). */
export async function GET(req: Request) {
  const actor = await currentActor();
  if (!actor) return new Response("Oturum gerekli", { status: 401 });
  const q = new URL(req.url).searchParams;
  const reportId = q.get("rapor") ?? "";
  const memberId = q.get("uye") ?? "";
  if (!/^[0-9a-f-]{36}$/.test(reportId) || !/^[0-9a-f-]{36}$/.test(memberId)) return new Response("Bulunamadı", { status: 404 });
  try {
    const f = await memberMonthlyPdf(actor, reportId, memberId);
    return new Response(new Uint8Array(f.data), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${f.name.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(f.name)}`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
      },
    });
  } catch (e) {
    if (e instanceof YetkiHatasi) return new Response("Yetkiniz yok", { status: 403 });
    if (e instanceof KafError) return new Response(e.message, { status: 404 });
    throw e;
  }
}
