"use server";

import { revalidatePath } from "next/cache";
import type { ActionData } from "@/components/ActionForm";
import { addAccountHolder, createCustodyAccount, endAccountHolder, setHoldingArrangement } from "@/lib/server/finance/accounts";
import { processPending } from "@/lib/server/finance/pending";
import { attachReceipt, cancelDepositNotice, confirmDeposit, createDepositNotice, rejectDeposit, setMinContribution } from "@/lib/server/finance/deposits";
import { fileFromForm } from "@/lib/server/finance/files";
import { addMarketHoliday, decidePrice, enterValuationPrice } from "@/lib/server/finance/prices";
import { freezeNavFor } from "@/lib/server/finance/queries";
import { approveTrade, cancelTrade, createTrade, rejectTrade } from "@/lib/server/finance/trades";
import { formatTl } from "@/lib/server/finance/money";
import type { ActionResult } from "@/lib/web/action-result";
import { requireActor } from "@/lib/web/auth";
import { field, runAction } from "@/lib/web/run-action";

// Her eylem, arayüzde buton görünsün görünmesin, sunucu tarafında yetki, TOTP ve iş kuralı denetiminden geçer.

type R = ActionResult<ActionData>;

// ---------------------------------------------------------------- Hesaplar

export async function createAccountAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await createCustodyAccount(await requireActor(), {
      name: field(form, "name"),
      institutionName: field(form, "institutionName"),
      assetType: field(form, "assetType"),
      accountRef: field(form, "accountRef"),
      location: field(form, "location"),
    });
    revalidatePath("/hesaplar");
    return { status: "ok", message: "Hesap açıldı; defterde karşılığı oluşturuldu." };
  });
}

export async function addHolderAction(accountId: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await addAccountHolder(await requireActor(), {
      custodyAccountId: accountId,
      holderType: field(form, "holderType"),
      memberId: field(form, "memberId") || null,
      holderName: field(form, "holderName"),
      holderRole: field(form, "holderRole"),
      note: field(form, "note"),
      document: await fileFromForm(form.get("document")),
    });
    revalidatePath("/hesaplar");
    return { status: "ok", message: "Hesap sahibi kaydedildi." };
  });
}

export async function endHolderAction(holderId: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await endAccountHolder(await requireActor(), holderId, field(form, "reason"));
    revalidatePath("/hesaplar");
    return { status: "ok", message: "Sahiplik sona erdirildi (kayıt geçmişte kalır)." };
  });
}

export async function arrangementAction(accountId: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await setHoldingArrangement(await requireActor(), {
      custodyAccountId: accountId,
      description: field(form, "description"),
      document: await fileFromForm(form.get("document")),
    });
    revalidatePath("/hesaplar");
    return { status: "ok", message: "Saklama düzeni kaydedildi." };
  });
}

// ---------------------------------------------------------------- Fiyatlar

export async function enterPriceAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await enterValuationPrice(await requireActor(), {
      assetType: field(form, "assetType"),
      value: field(form, "value"),
      validAt: field(form, "validAt"),
      reason: field(form, "reason"),
      evidence: await fileFromForm(form.get("evidence")),
    });
    revalidatePath("/fiyatlar");
    return { status: "ok", message: "Fiyat kaydedildi. Başka bir yetkili onaylayınca değerlemede kullanılacak." };
  });
}

export async function approvePriceAction(priceId: string, _prev: R): Promise<R> {
  return runAction(async () => {
    await decidePrice(await requireActor(), priceId, "onay");
    revalidatePath("/fiyatlar");
    return { status: "ok", message: "Fiyat onaylandı." };
  });
}

export async function rejectPriceAction(priceId: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await decidePrice(await requireActor(), priceId, "red", field(form, "reason"));
    revalidatePath("/fiyatlar");
    return { status: "ok", message: "Fiyat reddedildi." };
  });
}

export async function addHolidayAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await addMarketHoliday(await requireActor(), field(form, "day"), field(form, "description"));
    revalidatePath("/fiyatlar");
    return { status: "ok", message: "Tatil günü eklendi." };
  });
}

// ---------------------------------------------------------------- Para yatırma

export async function createDepositAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    const r = await createDepositNotice(await requireActor(), {
      custodyAccountId: field(form, "custodyAccountId"),
      amount: field(form, "amount"),
      date: field(form, "date"),
      note: field(form, "note"),
      receipt: await fileFromForm(form.get("receipt")),
    });
    revalidatePath("/para-yatirma");
    return {
      status: "ok",
      message: `Bildiriminiz alındı. Referans kodunuz: ${r.referenceCode}. Havale/EFT açıklamasına bu kodu yazın; ödeme kontrol yetkilisi banka hareketini görünce onaylayacak.`,
    };
  });
}

export async function attachReceiptAction(noticeId: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await attachReceipt(await requireActor(), noticeId, await fileFromForm(form.get("receipt")));
    revalidatePath("/para-yatirma");
    return { status: "ok", message: "Dekont eklendi." };
  });
}

export async function cancelDepositAction(noticeId: string, _prev: R): Promise<R> {
  return runAction(async () => {
    await cancelDepositNotice(await requireActor(), noticeId);
    revalidatePath("/para-yatirma");
    return { status: "ok", message: "Bildirim iptal edildi." };
  });
}

export async function confirmDepositAction(noticeId: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    const r = await confirmDeposit(await requireActor(), noticeId, {
      valueDate: field(form, "valueDate"),
      actualAmount: field(form, "actualAmount"),
      bankReference: field(form, "bankReference"),
      statementLineId: field(form, "statementLineId") || null,
    });
    revalidatePath("/para-yatirma");
    revalidatePath("/ekstre");
    revalidatePath("/fon");
    return {
      status: "ok",
      message: r.status === "birime_donustu"
        ? `Onaylandı ve ${r.navDate} tarihli NAV ile ${r.units} birime dönüştü.`
        : `Onaylandı. Birime dönüşüm bekliyor: ${r.reason}`,
    };
  });
}

export async function rejectDepositAction(noticeId: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await rejectDeposit(await requireActor(), noticeId, field(form, "reason"));
    revalidatePath("/para-yatirma");
    return { status: "ok", message: "Bildirim reddedildi." };
  });
}

export async function unitizePendingAction(_prev: R): Promise<R> {
  return runAction(async () => {
    const r = await processPending(await requireActor());
    revalidatePath("/para-yatirma");
    revalidatePath("/cekim");
    revalidatePath("/fon");
    revalidatePath("/masaustu/para-girisi");
    revalidatePath("/masaustu/cekim");
    const waiting = r.waiting.map((w) => `${w.label}: ${w.reason}`).join(" · ");
    return { status: "ok", message: `${r.units} katkı birime dönüştü, ${r.redeemed} çekim itfa edildi.${waiting ? ` Bekleyenler: ${waiting}` : ""}` };
  });
}

export async function setMinContributionAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await setMinContribution(await requireActor(), field(form, "amount"), field(form, "reason"));
    revalidatePath("/para-yatirma");
    return { status: "ok", message: "Katkı alt sınırı değişti; bundan sonraki bildirimlere uygulanacak." };
  });
}

// ---------------------------------------------------------------- Alım-satım

export async function createTradeAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await createTrade(await requireActor(), {
      side: field(form, "side"),
      assetAccountId: field(form, "assetAccountId"),
      cashAccountId: field(form, "cashAccountId"),
      quantity: field(form, "quantity"),
      grossAmount: field(form, "grossAmount"),
      feeAmount: field(form, "feeAmount"),
      valueDate: field(form, "valueDate"),
      note: field(form, "note"),
      physicalTypeId: field(form, "physicalTypeId") || null,
      evidence: await fileFromForm(form.get("evidence")),
    });
    revalidatePath("/alim-satim");
    return { status: "ok", message: "İşlem kaydedildi. İkinci yetkili onaylayınca deftere yazılacak." };
  });
}

export async function approveTradeAction(tradeId: string, _prev: R): Promise<R> {
  return runAction(async () => {
    await approveTrade(await requireActor(), tradeId);
    revalidatePath("/alim-satim");
    revalidatePath("/fon");
    return { status: "ok", message: "İşlem onaylandı ve deftere yazıldı." };
  });
}

export async function rejectTradeAction(tradeId: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await rejectTrade(await requireActor(), tradeId, field(form, "reason"));
    revalidatePath("/alim-satim");
    return { status: "ok", message: "İşlem reddedildi." };
  });
}

export async function cancelTradeAction(tradeId: string, _prev: R): Promise<R> {
  return runAction(async () => {
    await cancelTrade(await requireActor(), tradeId);
    revalidatePath("/alim-satim");
    return { status: "ok", message: "İşlem iptal edildi." };
  });
}

// ---------------------------------------------------------------- NAV

export async function freezeNavAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    const s = await freezeNavFor(await requireActor(), field(form, "date"));
    revalidatePath("/fon");
    return { status: "ok", message: `${s.nav_date} NAV'ı kesinleşti: ${formatTl(s.nav)} TL.` };
  });
}
