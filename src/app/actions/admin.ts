"use server";

import { revalidatePath } from "next/cache";
import { assignRole, grantPermission, revokePermission, setUserAccess } from "@/lib/server/members/admin";
import { approveApplication, createApplicationLink, rejectApplication, revokeApplicationLink } from "@/lib/server/members/applications";
import { createInvitation, revokeInvitation } from "@/lib/server/members/invitations";
import { KafError } from "@/lib/server/errors";
import type { ActionData } from "@/components/ActionForm";
import type { ActionResult } from "@/lib/web/action-result";
import { requireActor } from "@/lib/web/auth";
import { field, runAction } from "@/lib/web/run-action";

// Her eylem, arayüzde buton görünsün görünmesin, sunucu tarafında yetki ve TOTP denetiminden geçer.

type R = ActionResult<ActionData>;

export async function createInvitationAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    const inv = await createInvitation(await requireActor(), { email: field(form, "email"), fullName: field(form, "fullName") });
    revalidatePath("/yonetim/davetler");
    return { status: "ok", message: "Davet oluşturuldu.", data: { url: inv.url } };
  });
}

export async function revokeInvitationAction(id: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await revokeInvitation(await requireActor(), id, field(form, "reason"));
    revalidatePath("/yonetim/davetler");
    return { status: "ok", message: "Davet iptal edildi." };
  });
}

export async function createLinkAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    const maxRaw = field(form, "maxUses").trim();
    const link = await createApplicationLink(await requireActor(), {
      label: field(form, "label"),
      days: Number.parseInt(field(form, "days"), 10),
      maxUses: maxRaw ? Number.parseInt(maxRaw, 10) : null,
    });
    revalidatePath("/yonetim/basvurular");
    return { status: "ok", message: "Başvuru bağlantısı oluşturuldu.", data: { url: link.url } };
  });
}

export async function revokeLinkAction(id: string, _prev: R): Promise<R> {
  return runAction(async () => {
    await revokeApplicationLink(await requireActor(), id);
    revalidatePath("/yonetim/basvurular");
    return { status: "ok", message: "Bağlantı iptal edildi." };
  });
}

export async function approveApplicationAction(id: string, _prev: R): Promise<R> {
  return runAction(async () => {
    const inv = await approveApplication(await requireActor(), id);
    revalidatePath("/yonetim/basvurular");
    return { status: "ok", message: "Başvuru onaylandı. Kişiye bu davet bağlantısını iletin.", data: { url: inv.url } };
  });
}

export async function rejectApplicationAction(id: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await rejectApplication(await requireActor(), id, field(form, "reason"));
    revalidatePath("/yonetim/basvurular");
    return { status: "ok", message: "Başvuru reddedildi." };
  });
}

export async function assignRoleAction(memberId: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await assignRole(await requireActor(), memberId, field(form, "role"), field(form, "reason"));
    revalidatePath(`/uyeler/${memberId}`);
    return { status: "ok", message: "Rol değiştirildi." };
  });
}

export async function grantPermissionAction(memberId: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    const untilRaw = field(form, "validUntil").trim();
    let validUntil: Date | null = null;
    if (untilRaw) {
      // Tarih seçici gün verir; o günün sonu (İstanbul saati, UTC+3) bitiş kabul edilir.
      if (!/^\d{4}-\d{2}-\d{2}$/.test(untilRaw)) throw new KafError("tarih", "Bitiş tarihi geçersiz.");
      validUntil = new Date(`${untilRaw}T23:59:59+03:00`);
    }
    await grantPermission(await requireActor(), memberId, { permission: field(form, "permission"), validUntil, reason: field(form, "reason") });
    revalidatePath(`/uyeler/${memberId}`);
    return { status: "ok", message: "Yetki verildi." };
  });
}

export async function revokePermissionAction(memberId: string, grantId: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await revokePermission(await requireActor(), grantId, field(form, "reason"));
    revalidatePath(`/uyeler/${memberId}`);
    return { status: "ok", message: "Yetki geri alındı." };
  });
}

export async function setAccessAction(memberId: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    const status = field(form, "status");
    await setUserAccess(await requireActor(), memberId, status, field(form, "reason"));
    revalidatePath(`/uyeler/${memberId}`);
    return { status: "ok", message: status === "askida" ? "Giriş erişimi askıya alındı; açık oturumları kapatıldı." : "Giriş erişimi açıldı." };
  });
}
