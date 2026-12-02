"use server";

import { revalidatePath } from "next/cache";
import { revokeMyDevice, revokeMyOtherSessions, revokeMySession } from "@/lib/server/auth/session";
import { changePassword, regenerateRecoveryCodes } from "@/lib/server/members/account";
import { markNotificationsRead } from "@/lib/server/members/queries";
import type { ActionData } from "@/components/ActionForm";
import type { ActionResult } from "@/lib/web/action-result";
import { requireActor } from "@/lib/web/auth";
import { field, runAction } from "@/lib/web/run-action";
import { requestMeta } from "@/lib/web/request";
import { KafError } from "@/lib/server/errors";
import { subscribePush, unsubscribePush } from "@/lib/server/push";

type R = ActionResult<ActionData>;

export async function changePasswordAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await changePassword(await requireActor(), { current: field(form, "current"), next: field(form, "next"), confirm: field(form, "confirm") });
    revalidatePath("/guvenlik");
    return { status: "ok", message: "Şifreniz değiştirildi. Diğer cihazlardaki oturumlar kapatıldı." };
  });
}

export async function regenerateCodesAction(_prev: R): Promise<R> {
  return runAction(async () => {
    const codes = await regenerateRecoveryCodes(await requireActor());
    revalidatePath("/guvenlik");
    return { status: "ok", data: { codes } };
  });
}

export async function revokeSessionAction(sessionId: string, _prev: R): Promise<R> {
  return runAction(async () => {
    await revokeMySession(await requireActor(), sessionId);
    revalidatePath("/guvenlik");
    return { status: "ok", message: "Oturum kapatıldı." };
  });
}

export async function revokeOtherSessionsAction(_prev: R): Promise<R> {
  return runAction(async () => {
    await revokeMyOtherSessions(await requireActor());
    revalidatePath("/guvenlik");
    return { status: "ok", message: "Diğer bütün oturumlar kapatıldı." };
  });
}

export async function revokeDeviceAction(deviceId: string, _prev: R): Promise<R> {
  return runAction(async () => {
    await revokeMyDevice(await requireActor(), deviceId);
    revalidatePath("/guvenlik");
    return { status: "ok", message: "Cihaz kaldırıldı ve oradaki oturumlar kapatıldı." };
  });
}

export async function markReadAction(_prev: R): Promise<R> {
  return runAction(async () => {
    await markNotificationsRead(await requireActor());
    revalidatePath("/");
    return { status: "ok" };
  });
}

// ---------------------------------------------------------------- PWA push bildirimleri

export async function subscribePushAction(sub: unknown): Promise<{ ok: boolean; message: string }> {
  try {
    await subscribePush(await requireActor(), sub, (await requestMeta()).userAgent ?? null);
    return { ok: true, message: "Bu cihazda bildirimler açıldı." };
  } catch (e) {
    if (e instanceof KafError) return { ok: false, message: e.message };
    throw e;
  }
}

export async function unsubscribePushAction(endpoint: string): Promise<{ ok: boolean; message: string }> {
  await unsubscribePush(await requireActor(), String(endpoint).slice(0, 1000));
  return { ok: true, message: "Bu cihazda bildirimler kapatıldı." };
}
