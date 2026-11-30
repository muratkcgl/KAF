"use server";

import { submitApplication } from "@/lib/server/members/applications";
import { acceptInvitation } from "@/lib/server/members/invitations";
import type { ActionData } from "@/components/ActionForm";
import type { ActionResult } from "@/lib/web/action-result";
import { requestMeta } from "@/lib/web/request";
import { field, runAction } from "@/lib/web/run-action";

type R = ActionResult<ActionData>;

export async function acceptInvitationAction(token: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    const r = await acceptInvitation(
      token,
      { password: field(form, "password"), passwordConfirm: field(form, "passwordConfirm"), code: field(form, "code"), phone: field(form, "phone") },
      await requestMeta(),
    );
    if (!r.ok) return { status: "error", message: r.message };
    return { status: "ok", message: "Hesabınız oluşturuldu.", data: { codes: r.recoveryCodes } };
  });
}

export async function submitApplicationAction(token: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    const r = await submitApplication(
      token,
      { fullName: field(form, "fullName"), email: field(form, "email"), phone: field(form, "phone") || undefined, message: field(form, "message") || undefined },
      await requestMeta(),
    );
    if (!r.ok) return { status: "error", message: r.message };
    return { status: "ok", message: "Başvurunuz alındı. Yönetici onaylarsa size bir davet bağlantısı iletilecek." };
  });
}
