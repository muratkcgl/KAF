"use server";

import { redirect } from "next/navigation";
import { completeLogin, loginWithPassword } from "@/lib/server/auth/login";
import { logout, stepUp } from "@/lib/server/auth/session";
import { SECURITY } from "@/lib/server/config";
import type { ActionResult } from "@/lib/web/action-result";
import type { ActionData } from "@/components/ActionForm";
import { currentActor, requireActor } from "@/lib/web/auth";
import { clearCookie, readCookie, requestMeta, setCookie } from "@/lib/web/request";
import { field, runAction } from "@/lib/web/run-action";
import { revalidatePath } from "next/cache";

type R = ActionResult<ActionData>;

export async function loginAction(_prev: R, form: FormData): Promise<R> {
  const r = await loginWithPassword({ email: field(form, "email"), password: field(form, "password"), meta: await requestMeta() });
  if (!r.ok) return { status: "error", message: r.message };
  await setCookie("giris", r.pendingToken, SECURITY.pendingSessionMinutes * 60);
  redirect("/giris/dogrulama");
}

export async function secondFactorAction(_prev: R, form: FormData): Promise<R> {
  const pending = await readCookie("giris");
  if (!pending) redirect("/giris");
  const method = field(form, "method") === "kurtarma" ? "kurtarma" : "totp";
  const r = await completeLogin({
    pendingToken: pending,
    method,
    code: field(form, "code"),
    deviceToken: await readCookie("cihaz"),
    meta: await requestMeta(),
  });
  if (!r.ok) {
    if (r.restart) await clearCookie("giris");
    return { status: "error", message: r.restart ? `${r.message} Giriş sayfasına dönün.` : r.message };
  }
  await clearCookie("giris");
  await setCookie("oturum", r.sessionToken, SECURITY.absoluteSessionHours * 3600);
  await setCookie("cihaz", r.deviceToken, 400 * 86400);
  redirect("/");
}

export async function logoutAction(): Promise<void> {
  const actor = await currentActor();
  if (actor) await logout(actor);
  await clearCookie("oturum");
  redirect("/giris");
}

export async function stepUpAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    const actor = await requireActor();
    const r = await stepUp(actor, field(form, "code"));
    if (!r.ok) return { status: "error", message: r.message };
    revalidatePath("/", "layout");
    return { status: "ok", message: `Doğrulandı. Kritik işlemler ${SECURITY.stepUpMinutes} dakika boyunca açık.` };
  });
}
