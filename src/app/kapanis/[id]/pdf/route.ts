import { KafError, YetkiHatasi } from "@/lib/server/errors";
import { monthlyReportPdf } from "@/lib/server/reports/closing";
import { currentActor } from "@/lib/web/auth";

/** Aylık raporun sunulan PDF'i veya (dönem kapandıysa) onay listesiyle arşivlenen PDF'i. */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const actor = await currentActor();
  if (!actor) return new Response("Oturum gerekli", { status: 401 });
  const { id } = await ctx.params;
  if (!/^[0-9a-f-]{36}$/.test(id)) return new Response("Bulunamadı", { status: 404 });
  try {
    const f = await monthlyReportPdf(actor, id, new URL(req.url).searchParams.get("arsiv") === "1");
    return new Response(new Uint8Array(f.data), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${f.name.replace(/[^\x20-\x7e]/g, "_")}"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
      },
    });
  } catch (e) {
    if (e instanceof YetkiHatasi) return new Response("Yetkiniz yok", { status: 403 });
    if (e instanceof KafError) return new Response("Bulunamadı", { status: 404 });
    throw e;
  }
}
