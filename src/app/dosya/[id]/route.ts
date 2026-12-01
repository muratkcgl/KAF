import { KafError, YetkiHatasi } from "@/lib/server/errors";
import { readFileForActor } from "@/lib/server/finance/queries";
import { currentActor } from "@/lib/web/auth";

/**
 * Korumalı dosya indirme. Dosyalar web kökü dışında şifreli durur; yalnızca oturum açmış ve
 * yetkisi olan üye, sunucu üzerinden açabilir. Her istekte yetki yeniden denetlenir.
 */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const actor = await currentActor();
  if (!actor) return new Response("Oturum gerekli", { status: 401 });
  const { id } = await ctx.params;
  try {
    const f = await readFileForActor(actor, id);
    const ascii = f.name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    // Resimler tarayıcıda açılır; PDF, CSV ve Excel indirilir. Tür, yükleme sırasında içerikten belirlenmiştir.
    const disposition = f.mime.startsWith("image/") ? "inline" : "attachment";
    return new Response(new Uint8Array(f.data), {
      headers: {
        "Content-Type": f.mime,
        "Content-Disposition": `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(f.name)}`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
      },
    });
  } catch (e) {
    if (e instanceof YetkiHatasi) return new Response("Bu dosyayı görme yetkiniz yok", { status: 403 });
    if (e instanceof KafError) return new Response("Dosya bulunamadı", { status: 404 });
    throw e;
  }
}
