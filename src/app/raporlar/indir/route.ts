import { KafError, YetkiHatasi } from "@/lib/server/errors";
import { renderPdf } from "@/lib/server/reports/pdf";
import { renderXlsx } from "@/lib/server/reports/excel";
import { adhocReport } from "@/lib/server/reports/service";
import { currentActor } from "@/lib/web/auth";

/** Raporun PDF veya Excel çıktısı; ekrandaki raporla aynı modelden üretilir. */
export async function GET(req: Request) {
  const actor = await currentActor();
  if (!actor) return new Response("Oturum gerekli", { status: 401 });
  const u = new URL(req.url).searchParams;
  const format = u.get("bicim") === "xlsx" ? "xlsx" : "pdf";
  try {
    const r = await adhocReport(actor, {
      kind: u.get("tur") ?? "", month: u.get("ay") ?? undefined, from: u.get("baslangic") ?? undefined, to: u.get("bitis") ?? undefined, memberId: u.get("uye") ?? undefined,
    });
    const body = format === "pdf" ? await renderPdf(r.model) : await renderXlsx(r.model);
    const name = `KAF-${r.kind}-${r.data.from}-${r.data.to}.${format}`;
    return new Response(new Uint8Array(body), {
      headers: {
        "Content-Type": format === "pdf" ? "application/pdf" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${name}"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
      },
    });
  } catch (e) {
    if (e instanceof YetkiHatasi) return new Response("Yetkiniz yok", { status: 403 });
    if (e instanceof KafError) return new Response(e.message, { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    throw e;
  }
}
