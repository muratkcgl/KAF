"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { ActionData } from "@/components/ActionForm";
import { SECURITY } from "@/lib/server/config";
import {
  addMember, changeOperatorPassword, closeMonth, desktopLogin, enterBankBalance, enterPrice, recordDeposit, recordPayout, recordTrade,
  recordWithdrawal, setupOperator,
} from "@/lib/server/desktop/service";
import { rejectWithdrawal } from "@/lib/server/finance/withdrawals";
import { fileFromForm } from "@/lib/server/finance/files";
import { formatTl } from "@/lib/server/finance/money";
import type { ActionResult } from "@/lib/web/action-result";
import { requireActor } from "@/lib/web/auth";
import { requestMeta, setCookie } from "@/lib/web/request";
import { field, runAction } from "@/lib/web/run-action";

// Masaüstü programının eylemleri. Her biri sunucuda yetki ve iş kuralı denetiminden geçer.

type R = ActionResult<ActionData>;

export async function setupAction(_prev: R, form: FormData): Promise<R> {
  const r = await runAction<ActionData>(async () => {
    await setupOperator({ fullName: field(form, "fullName"), password: field(form, "password"), passwordConfirm: field(form, "passwordConfirm") });
    return { status: "ok", message: "Kuruldu." };
  });
  if (r.status !== "ok") return r;
  redirect("/giris");
}

export async function desktopLoginAction(_prev: R, form: FormData): Promise<R> {
  const r = await desktopLogin(field(form, "password"), await requestMeta());
  if (!r.ok) return { status: "error", message: r.message };
  await setCookie("oturum", r.sessionToken, SECURITY.absoluteSessionHours * 3600);
  redirect("/");
}

export async function changePasswordAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await changeOperatorPassword(await requireActor(), { current: field(form, "current"), next: field(form, "next"), confirm: field(form, "confirm") });
    return { status: "ok", message: "Şifre değiştirildi. Yeni şifreyi güvenli bir yere yazın." };
  });
}

export async function addMemberAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await addMember(await requireActor(), { fullName: field(form, "fullName"), phone: field(form, "phone") });
    revalidatePath("/masaustu/uyeler");
    return { status: "ok", message: `${field(form, "fullName").trim()} eklendi.` };
  });
}

export async function recordDepositAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    const r = await recordDeposit(await requireActor(), {
      memberId: field(form, "memberId"),
      custodyAccountId: field(form, "custodyAccountId"),
      amount: field(form, "amount"),
      date: field(form, "date"),
      note: field(form, "note"),
      receipt: await fileFromForm(form.get("receipt")),
    });
    revalidatePath("/masaustu/para-girisi");
    revalidatePath("/");
    return { status: "ok", message: `${r.message} (Referans ${r.referenceCode})` };
  });
}

export async function enterPriceAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await enterPrice(await requireActor(), {
      assetType: field(form, "assetType"),
      value: field(form, "value"),
      validAt: `${field(form, "date")}T${field(form, "time") || "17:30"}`,
      reason: field(form, "reason"),
      evidence: await fileFromForm(form.get("evidence")),
    });
    revalidatePath("/masaustu/fiyat");
    revalidatePath("/");
    return { status: "ok", message: "Fiyat kaydedildi. Bekleyen para girişleri varsa \"Bekleyenleri işle\" ile birime çevrilir." };
  });
}

export async function recordTradeAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await recordTrade(await requireActor(), {
      side: field(form, "side"),
      assetAccountId: field(form, "assetAccountId"),
      cashAccountId: field(form, "cashAccountId"),
      quantity: field(form, "quantity"),
      grossAmount: field(form, "grossAmount"),
      feeAmount: field(form, "feeAmount"),
      valueDate: field(form, "valueDate"),
      note: field(form, "note"),
      evidence: await fileFromForm(form.get("evidence")),
    });
    revalidatePath("/masaustu/alim-satim");
    revalidatePath("/");
    return { status: "ok", message: "Alım-satım kaydedildi ve deftere işlendi." };
  });
}

export async function bankBalanceAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    const r = await enterBankBalance(await requireActor(), {
      custodyAccountId: field(form, "custodyAccountId"), date: field(form, "date"), balance: field(form, "balance"), note: field(form, "note"),
    });
    revalidatePath("/masaustu/ay-sonu");
    if (r.matches) return { status: "ok", message: `Bakiye tutuyor: ${formatTl(r.ledger)} TL.` };
    return { status: "error", message: `Bakiye tutmuyor: bankada ${formatTl(r.entered)} TL, programda ${formatTl(r.ledger)} TL. Eksik veya yanlış girilmiş bir hareket olabilir. Kayıt saklandı; düzeltince bakiyeyi yeniden girin.` };
  });
}

export async function closeMonthAction(_prev: R, form: FormData): Promise<R> {
  const month = field(form, "month");
  const r = await runAction(async () => {
    await closeMonth(await requireActor(), month);
    revalidatePath("/masaustu/ay-sonu");
    return { status: "ok" as const, message: "" };
  });
  if (r.status !== "ok") return r;
  // Kapanınca form ekrandan kalktığı için bilgi, sayfanın üstünde gösterilir.
  redirect(`/masaustu/ay-sonu?kapandi=${encodeURIComponent(month)}`);
}

export async function recordWithdrawalAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    const r = await recordWithdrawal(await requireActor(), {
      memberId: field(form, "memberId"), kind: field(form, "kind"), amount: field(form, "amount"), note: field(form, "note"),
    });
    revalidatePath("/masaustu/cekim");
    revalidatePath("/");
    return { status: "ok", message: r.message };
  });
}

export async function cancelWithdrawalAction(withdrawalId: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await rejectWithdrawal(await requireActor(), withdrawalId, field(form, "reason"));
    revalidatePath("/masaustu/cekim");
    revalidatePath("/");
    return { status: "ok", message: "Çekim iptal edildi." };
  });
}

export async function recordPayoutAction(withdrawalId: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    const r = await recordPayout(await requireActor(), {
      withdrawalId,
      cashAccountId: field(form, "cashAccountId"),
      amount: field(form, "amount"),
      valueDate: field(form, "date"),
      bankReference: field(form, "bankReference"),
      note: field(form, "note"),
      evidence: await fileFromForm(form.get("evidence")),
    });
    revalidatePath("/masaustu/cekim");
    revalidatePath("/");
    return { status: "ok", message: r.message };
  });
}
