import "server-only";
import { ZodError } from "zod";
import { AdimDogrulamaGerekli, KafError } from "@/lib/server/errors";
import type { ActionResult } from "./action-result";

/** Sunucu eylemlerindeki beklenen hataları kullanıcıya gösterilecek Türkçe mesaja çevirir. */
export async function runAction<T>(fn: () => Promise<ActionResult<T>>): Promise<ActionResult<T>> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AdimDogrulamaGerekli) return { status: "error", message: err.message, needsStepUp: true };
    if (err instanceof KafError) return { status: "error", message: err.message };
    if (err instanceof ZodError) return { status: "error", message: err.issues[0]?.message ?? "Form hatalı." };
    // Next.js yönlendirmeleri hata olarak fırlatır; onları geçir.
    if (err && typeof err === "object" && "digest" in err && String((err as { digest: unknown }).digest).startsWith("NEXT_")) throw err;
    console.error("[KAF] beklenmeyen hata", err);
    return { status: "error", message: "Beklenmeyen bir hata oluştu. İşlem yapılmadı." };
  }
}

export function field(form: FormData, name: string): string {
  const v = form.get(name);
  return typeof v === "string" ? v : "";
}
