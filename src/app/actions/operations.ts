"use server";

import { revalidatePath } from "next/cache";
import type { ActionData } from "@/components/ActionForm";
import { cancelExpense, cancelIncome, createExpense, createIncome, decideExpense, decideIncome } from "@/lib/server/finance/expenses";
import { fileFromForm } from "@/lib/server/finance/files";
import { setLimit } from "@/lib/server/finance/limits";
import { formatTl } from "@/lib/server/finance/money";
import { createPhysicalCount, createPhysicalType, decidePhysicalCount, decidePhysicalRate, enterPhysicalRate } from "@/lib/server/finance/physical";
import { importStatement, matchLineManually, rematchOpenLines, resolveReview } from "@/lib/server/finance/statements";
import {
  approvePayout, approveWithdrawal, cancelPayout, cancelWithdrawal, closeSalePlan, createPayout, createSalePlan, rejectPayout, rejectWithdrawal, requestWithdrawal,
} from "@/lib/server/finance/withdrawals";
import type { ActionResult } from "@/lib/web/action-result";
import { requireActor } from "@/lib/web/auth";
import { field, runAction } from "@/lib/web/run-action";

// Her eylem sunucuda yetki, TOTP ve iş kuralı denetiminden geçer; arayüzdeki görünürlük yalnızca kolaylıktır.

type R = ActionResult<ActionData>;

function refreshFinance(...paths: string[]) {
  for (const p of [...paths, "/fon", "/"]) revalidatePath(p);
}

// ---------------------------------------------------------------- Çekim ve ödeme

export async function requestWithdrawalAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    const kind = field(form, "kind");
    await requestWithdrawal(await requireActor(), { kind, amount: field(form, "amount"), note: field(form, "note") });
    refreshFinance("/cekim");
    return { status: "ok", message: kind === "tam" ? "Ayrılma talebiniz alındı." : "Çekim talebiniz alındı." };
  });
}

export async function cancelWithdrawalAction(id: string, _prev: R): Promise<R> {
  return runAction(async () => {
    await cancelWithdrawal(await requireActor(), id);
    refreshFinance("/cekim");
    return { status: "ok", message: "Talep iptal edildi." };
  });
}

export async function approveWithdrawalAction(id: string, _prev: R): Promise<R> {
  return runAction(async () => {
    const r = await approveWithdrawal(await requireActor(), id);
    refreshFinance("/cekim");
    return {
      status: "ok",
      message: r.status === "itfa_edildi" ? `Onaylandı ve itfa edildi: ödenecek ${formatTl(r.amount)} TL.` : `Onaylandı. ${r.reason}`,
    };
  });
}

export async function rejectWithdrawalAction(id: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await rejectWithdrawal(await requireActor(), id, field(form, "reason"));
    refreshFinance("/cekim");
    return { status: "ok", message: "Talep reddedildi." };
  });
}

export async function createPayoutAction(withdrawalId: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await createPayout(await requireActor(), {
      withdrawalId,
      cashAccountId: field(form, "cashAccountId"),
      amount: field(form, "amount"),
      valueDate: field(form, "valueDate"),
      bankReference: field(form, "bankReference"),
      note: field(form, "note"),
      evidence: await fileFromForm(form.get("evidence")),
    });
    refreshFinance("/cekim");
    return { status: "ok", message: "Ödeme kaydedildi; ikinci onay bekliyor." };
  });
}

export async function approvePayoutAction(id: string, _prev: R): Promise<R> {
  return runAction(async () => {
    await approvePayout(await requireActor(), id);
    refreshFinance("/cekim");
    return { status: "ok", message: "Ödeme onaylandı ve deftere yazıldı." };
  });
}

export async function rejectPayoutAction(id: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await rejectPayout(await requireActor(), id, field(form, "reason"));
    refreshFinance("/cekim");
    return { status: "ok", message: "Ödeme reddedildi." };
  });
}

export async function cancelPayoutAction(id: string, _prev: R): Promise<R> {
  return runAction(async () => {
    await cancelPayout(await requireActor(), id);
    refreshFinance("/cekim");
    return { status: "ok", message: "Ödeme iptal edildi." };
  });
}

export async function createSalePlanAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await createSalePlan(await requireActor(), {
      withdrawalId: field(form, "withdrawalId") || null,
      custodyAccountId: field(form, "custodyAccountId"),
      physicalTypeId: field(form, "physicalTypeId") || null,
      quantity: field(form, "quantity"),
      note: field(form, "note"),
    });
    revalidatePath("/cekim");
    return { status: "ok", message: "Satış planı kaydedildi." };
  });
}

export async function closeSalePlanAction(id: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    const cancel = field(form, "tradeId") === "";
    await closeSalePlan(await requireActor(), id, { tradeId: field(form, "tradeId") || null, cancel });
    revalidatePath("/cekim");
    return { status: "ok", message: cancel ? "Plan iptal edildi." : "Plan gerçekleşen satışa bağlandı." };
  });
}

// ---------------------------------------------------------------- Gider ve gelir

export async function createExpenseAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await createExpense(await requireActor(), {
      date: field(form, "date"),
      amount: field(form, "amount"),
      accountCode: field(form, "accountCode"),
      cashAccountId: field(form, "cashAccountId"),
      description: field(form, "description"),
      evidence: await fileFromForm(form.get("evidence")),
      investmentId: field(form, "investmentId") || null,
      treatment: field(form, "treatment") || null,
    });
    revalidatePath("/giderler");
    return { status: "ok", message: "Gider kaydedildi; ikinci onay bekliyor." };
  });
}

export async function decideExpenseAction(id: string, decision: "onay" | "red", _prev: R, form?: FormData): Promise<R> {
  return runAction(async () => {
    await decideExpense(await requireActor(), id, decision, form ? field(form, "reason") : undefined);
    refreshFinance("/giderler");
    return { status: "ok", message: decision === "onay" ? "Gider onaylandı ve deftere yazıldı." : "Gider reddedildi." };
  });
}

export async function cancelExpenseAction(id: string, _prev: R): Promise<R> {
  return runAction(async () => {
    await cancelExpense(await requireActor(), id);
    revalidatePath("/giderler");
    return { status: "ok", message: "Gider iptal edildi." };
  });
}

export async function createIncomeAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await createIncome(await requireActor(), {
      date: field(form, "date"),
      amount: field(form, "amount"),
      cashAccountId: field(form, "cashAccountId"),
      description: field(form, "description"),
      statementLineId: field(form, "statementLineId") || null,
      evidence: await fileFromForm(form.get("evidence")),
    });
    revalidatePath("/giderler");
    return { status: "ok", message: "Gelir kaydedildi; ikinci onay bekliyor." };
  });
}

export async function decideIncomeAction(id: string, decision: "onay" | "red", _prev: R, form?: FormData): Promise<R> {
  return runAction(async () => {
    await decideIncome(await requireActor(), id, decision, form ? field(form, "reason") : undefined);
    refreshFinance("/giderler", "/ekstre");
    return { status: "ok", message: decision === "onay" ? "Gelir onaylandı ve deftere yazıldı." : "Gelir reddedildi." };
  });
}

export async function cancelIncomeAction(id: string, _prev: R): Promise<R> {
  return runAction(async () => {
    await cancelIncome(await requireActor(), id);
    revalidatePath("/giderler");
    return { status: "ok", message: "Gelir iptal edildi." };
  });
}

// ---------------------------------------------------------------- Ekstre

export async function importStatementAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    const r = await importStatement(await requireActor(), {
      custodyAccountId: field(form, "custodyAccountId"),
      file: await fileFromForm(form.get("file")),
      closingBalance: field(form, "closingBalance"),
    });
    refreshFinance("/ekstre");
    const skipped = r.skipped.length ? ` Atlanan özet satırları: ${r.skipped.map((s) => s.row).join(", ")}.` : "";
    return {
      status: "ok",
      message: `${r.lines} satır okundu (${r.duplicates} tanesi önceki ekstrelerde vardı). ${r.matched} eşleşti, ${r.tanimsiz} tanımsız giriş, ${r.review} incelemeye düştü.${skipped}`,
    };
  });
}

export async function matchLineAction(lineId: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    const [type, id] = field(form, "target").split(":");
    await matchLineManually(await requireActor(), lineId, type ?? "", id ?? "");
    refreshFinance("/ekstre");
    return { status: "ok", message: "Satır eşleştirildi." };
  });
}

export async function resolveReviewAction(reviewId: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await resolveReview(await requireActor(), reviewId, field(form, "resolution"));
    revalidatePath("/ekstre");
    return { status: "ok", message: "İnceleme kapatıldı." };
  });
}

export async function rematchAction(_prev: R): Promise<R> {
  return runAction(async () => {
    const r = await rematchOpenLines(await requireActor());
    refreshFinance("/ekstre");
    return { status: "ok", message: `${r.matched} satır eşleşti.` };
  });
}

// ---------------------------------------------------------------- Fiziki altın

export async function createPhysicalTypeAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await createPhysicalType(await requireActor(), {
      name: field(form, "name"), unit: field(form, "unit"), pureGramPerUnit: field(form, "pureGramPerUnit"), note: field(form, "note"),
    });
    revalidatePath("/fiziki-altin");
    return { status: "ok", message: "Tür eklendi. Değerlemede kullanılması için kesinti oranı girilip onaylanmalı." };
  });
}

export async function enterRateAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await enterPhysicalRate(await requireActor(), {
      typeId: field(form, "typeId"), ratePercent: field(form, "ratePercent"), effectiveDate: field(form, "effectiveDate"), reason: field(form, "reason"),
    });
    revalidatePath("/fiziki-altin");
    return { status: "ok", message: "Oran kaydedildi; başka bir yetkilinin onayını bekliyor." };
  });
}

export async function decideRateAction(id: string, decision: "onay" | "red", _prev: R, form?: FormData): Promise<R> {
  return runAction(async () => {
    await decidePhysicalRate(await requireActor(), id, decision, form ? field(form, "reason") : undefined);
    refreshFinance("/fiziki-altin");
    return { status: "ok", message: decision === "onay" ? "Oran onaylandı." : "Oran reddedildi." };
  });
}

export async function createCountAction(accountId: string, typeIds: string[], _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await createPhysicalCount(await requireActor(), {
      custodyAccountId: accountId,
      countDate: field(form, "countDate"),
      note: field(form, "note"),
      lines: typeIds.map((t) => ({ typeId: t, counted: field(form, `counted_${t}`), explanation: field(form, `explanation_${t}`) })),
    });
    revalidatePath("/fiziki-altin");
    return { status: "ok", message: "Sayım kaydedildi; ikinci kişinin onayını bekliyor." };
  });
}

export async function decideCountAction(id: string, decision: "onay" | "red", _prev: R, form?: FormData): Promise<R> {
  return runAction(async () => {
    await decidePhysicalCount(await requireActor(), id, decision, form ? field(form, "reason") : undefined);
    refreshFinance("/fiziki-altin");
    return { status: "ok", message: decision === "onay" ? "Sayım onaylandı." : "Sayım reddedildi." };
  });
}

// ---------------------------------------------------------------- Limitler

export async function setLimitAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    const r = await setLimit(await requireActor(), field(form, "type"), field(form, "amount"), field(form, "reason"));
    revalidatePath("/limitler");
    return { status: "ok", message: `Yeni limit kaydedildi; ${r.effectiveAt.toLocaleString("tr-TR", { timeZone: "Europe/Istanbul" })} itibarıyla geçerli olacak.` };
  });
}
