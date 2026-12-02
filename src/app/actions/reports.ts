"use server";

import { revalidatePath } from "next/cache";
import type { ActionData } from "@/components/ActionForm";
import { closePeriod, respondToReport, submitMonthlyReport, withdrawReport } from "@/lib/server/reports/closing";
import type { ActionResult } from "@/lib/web/action-result";
import { requireActor } from "@/lib/web/auth";
import { field, runAction } from "@/lib/web/run-action";

type R = ActionResult<ActionData>;

function refresh(id?: string) {
  revalidatePath("/kapanis");
  if (id) revalidatePath(`/kapanis/${id}`);
}

export async function submitMonthlyReportAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await submitMonthlyReport(await requireActor(), field(form, "month"));
    refresh();
    return { status: "ok", message: "Rapor üyelerin onayına sunuldu; dönem kapanışa alındı." };
  });
}

export async function respondReportAction(id: string, decision: "onay" | "red", _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await respondToReport(await requireActor(), id, decision, field(form, "reason"));
    refresh(id);
    return { status: "ok", message: decision === "onay" ? "Raporu onayladınız." : "Raporu reddettiniz; gerekçeniz kaydedildi." };
  });
}

export async function withdrawReportAction(id: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await withdrawReport(await requireActor(), id, field(form, "reason"));
    refresh(id);
    return { status: "ok", message: "Rapor geri çekildi; dönem yeniden açıldı." };
  });
}

export async function closePeriodAction(id: string, _prev: R): Promise<R> {
  return runAction(async () => {
    await closePeriod(await requireActor(), id);
    refresh(id);
    return { status: "ok", message: "Dönem kapandı; rapor arşivlendi." };
  });
}
