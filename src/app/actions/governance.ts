"use server";

import { revalidatePath } from "next/cache";
import type { ActionData } from "@/components/ActionForm";
import { cancelProposal, castVote, createProposal } from "@/lib/server/governance/proposals";
import { createCorrection, retryCorrection } from "@/lib/server/governance/corrections";
import { createDelegation, endDelegation, requestConsent } from "@/lib/server/governance/delegation";
import {
  cancelContribution, cancelInvestment, createContribution, createDisposal, createInvestment, createPurchase, createRefund, createValuation,
  decideContribution, decideDisposal, decidePurchase, decideRefund, decideValuation, extendCall,
} from "@/lib/server/finance/investments";
import { fileFromForm } from "@/lib/server/finance/files";
import { parseIstanbulDateTime } from "@/lib/server/finance/prices";
import type { ActionResult } from "@/lib/web/action-result";
import { requireActor } from "@/lib/web/auth";
import { field, runAction } from "@/lib/web/run-action";

// Her eylem sunucuda yetki, TOTP ve iş kuralı denetiminden geçer; arayüzdeki görünürlük yalnızca kolaylıktır.

type R = ActionResult<ActionData>;

function refresh(...paths: string[]) {
  for (const p of [...paths, "/oylama", "/fon", "/"]) revalidatePath(p);
}

const STATUS_TEXT: Record<string, string> = {
  acik: "Oyunuz kaydedildi. Herkes oy verince sonuç açıklanır.",
  kabul: "Oyunuz kaydedildi; teklif kabul edildi.",
  red: "Oyunuz kaydedildi; teklif reddedildi.",
  sonucsuz: "Oylama süresi dolduğu için sonuçsuz kaldı.",
  iptal: "Teklif geri çekilmiş.",
};

// ---------------------------------------------------------------- Oylama

export async function createProposalAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await createProposal(await requireActor(), {
      kind: field(form, "kind"), title: field(form, "title"), body: field(form, "body"), newAdminMemberId: field(form, "newAdminMemberId") || undefined,
    });
    refresh();
    return { status: "ok", message: "Oylama açıldı; üyelere bildirim gönderildi." };
  });
}

export async function voteAction(id: string, choice: "evet" | "hayir", _prev: R): Promise<R> {
  return runAction(async () => {
    const s = await castVote(await requireActor(), id, choice);
    refresh("/yatirimlar", "/duzeltmeler", "/uyeler");
    return { status: "ok", message: STATUS_TEXT[s] ?? "Oyunuz kaydedildi." };
  });
}

export async function cancelProposalAction(id: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await cancelProposal(await requireActor(), id, field(form, "reason"));
    refresh("/yatirimlar", "/duzeltmeler");
    return { status: "ok", message: "Teklif geri çekildi." };
  });
}

// ---------------------------------------------------------------- Geçici devir

export async function createDelegationAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    const startsRaw = field(form, "startsAt");
    await createDelegation(await requireActor(), {
      delegateMemberId: field(form, "delegateMemberId"),
      startsAt: startsRaw ? parseIstanbulDateTime(startsRaw) : new Date(0),
      endsAt: parseIstanbulDateTime(field(form, "endsAt")),
      reason: field(form, "reason"),
    });
    refresh("/devir");
    return { status: "ok", message: "Geçici devir kaydedildi; üyelere bildirildi." };
  });
}

export async function endDelegationAction(id: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await endDelegation(await requireActor(), id, field(form, "reason"));
    refresh("/devir");
    return { status: "ok", message: "Devir bitirildi; yetkiler ana yöneticiye döndü." };
  });
}

export async function requestConsentAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await requestConsent(await requireActor(), field(form, "key"), field(form, "title"), field(form, "body"));
    refresh("/devir");
    return { status: "ok", message: "Üye onayına sunuldu (salt çoğunluk)." };
  });
}

// ---------------------------------------------------------------- Tarihsel düzeltme

export async function createCorrectionAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    const lines = [0, 1, 2, 3].map((i) => ({ accountCode: field(form, `code${i}`), quantity: field(form, `qty${i}`), tl: field(form, `tl${i}`) }));
    const units = [0, 1].map((i) => ({ memberId: field(form, `unitMember${i}`), units: field(form, `units${i}`) }));
    await createCorrection(await requireActor(), {
      refersToDate: field(form, "refersToDate"), title: field(form, "title"), reason: field(form, "reason"), lines, units, evidence: await fileFromForm(form.get("evidence")),
    });
    refresh("/duzeltmeler");
    return { status: "ok", message: "Düzeltme talebi üye oylamasına sunuldu." };
  });
}

export async function retryCorrectionAction(id: string, _prev: R): Promise<R> {
  return runAction(async () => {
    await retryCorrection(await requireActor(), id);
    refresh("/duzeltmeler");
    return { status: "ok", message: "Düzeltme uygulandı." };
  });
}

// ---------------------------------------------------------------- Yatırımlar

export async function createInvestmentAction(_prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await createInvestment(await requireActor(), {
      name: field(form, "name"), type: field(form, "type"), model: field(form, "model"), description: field(form, "description"),
      plannedCost: field(form, "plannedCost"), plannedFundAmount: field(form, "plannedFundAmount"), callDeadline: field(form, "callDeadline"),
      evidence: await fileFromForm(form.get("evidence")),
    });
    refresh("/yatirimlar");
    return { status: "ok", message: "Yatırım teklifi üye oylamasına sunuldu." };
  });
}

const inv = (id: string) => [`/yatirimlar/${id}`, "/yatirimlar"];

export async function extendCallAction(id: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await extendCall(await requireActor(), id, field(form, "deadline"), field(form, "reason"));
    refresh(...inv(id));
    return { status: "ok", message: "Ek katkı süresi uzatıldı." };
  });
}

export async function cancelInvestmentAction(id: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await cancelInvestment(await requireActor(), id, field(form, "reason"));
    refresh(...inv(id));
    return { status: "ok", message: "Yatırım iptal edildi. Toplanan ek katkılar iade kaydıyla geri ödenmeli." };
  });
}

export async function createContributionAction(id: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await createContribution(await requireActor(), {
      investmentId: id, custodyAccountId: field(form, "custodyAccountId"), amount: field(form, "amount"), valueDate: field(form, "valueDate"),
      receipt: await fileFromForm(form.get("receipt")),
    });
    refresh(...inv(id));
    return { status: "ok", message: "Ek katkı bildiriminiz alındı; ödeme kontrolü yetkilisi onaylayacak." };
  });
}

export async function decideContributionAction(invId: string, id: string, decision: "onay" | "red", _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await decideContribution(await requireActor(), id, decision, { reason: field(form, "reason"), statementLineId: field(form, "statementLineId") || null });
    refresh(...inv(invId), "/ekstre");
    return { status: "ok", message: decision === "onay" ? "Ek katkı onaylandı." : "Ek katkı reddedildi." };
  });
}

export async function cancelContributionAction(invId: string, id: string, _prev: R): Promise<R> {
  return runAction(async () => {
    await cancelContribution(await requireActor(), id);
    refresh(...inv(invId));
    return { status: "ok", message: "Bildirim geri alındı." };
  });
}

export async function createRefundAction(invId: string, contributionId: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await createRefund(await requireActor(), {
      contributionId, cashAccountId: field(form, "cashAccountId"), amount: field(form, "amount"), valueDate: field(form, "valueDate"), bankReference: field(form, "bankReference"),
    });
    refresh(...inv(invId));
    return { status: "ok", message: "İade girildi; işlem doğrulama yetkilisi onaylayacak." };
  });
}

export async function decideRefundAction(invId: string, id: string, decision: "onay" | "red", _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await decideRefund(await requireActor(), id, decision, field(form, "reason"));
    refresh(...inv(invId));
    return { status: "ok", message: decision === "onay" ? "İade onaylandı." : "İade reddedildi." };
  });
}

export async function createPurchaseAction(id: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await createPurchase(await requireActor(), {
      investmentId: id, cashAccountId: field(form, "cashAccountId"), cost: field(form, "cost"), valueDate: field(form, "valueDate"), note: field(form, "note"),
      evidence: await fileFromForm(form.get("evidence")),
    });
    refresh(...inv(id));
    return { status: "ok", message: "Alım girildi; işlem doğrulama yetkilisi onaylayacak." };
  });
}

export async function decidePurchaseAction(invId: string, id: string, decision: "onay" | "red", _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await decidePurchase(await requireActor(), id, decision, field(form, "reason"));
    refresh(...inv(invId));
    return { status: "ok", message: decision === "onay" ? "Alım onaylandı ve deftere yazıldı." : "Alım reddedildi." };
  });
}

export async function createValuationAction(id: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await createValuation(await requireActor(), {
      investmentId: id, date: field(form, "date"), value: field(form, "value"), basis: field(form, "basis"), evidence: await fileFromForm(form.get("evidence")),
    });
    refresh(...inv(id));
    return { status: "ok", message: "Değer tespiti girildi; ikinci kişi onaylayacak." };
  });
}

export async function decideValuationAction(invId: string, id: string, decision: "onay" | "red", _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await decideValuation(await requireActor(), id, decision, field(form, "reason"));
    refresh(...inv(invId));
    return { status: "ok", message: decision === "onay" ? "Değer tespiti onaylandı." : "Değer tespiti reddedildi." };
  });
}

export async function createDisposalAction(id: string, _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await createDisposal(await requireActor(), {
      investmentId: id, cashAccountId: field(form, "cashAccountId"), saleDate: field(form, "saleDate"), proceeds: field(form, "proceeds"), costs: field(form, "costs"),
      note: field(form, "note"), evidence: await fileFromForm(form.get("evidence")),
    });
    refresh(...inv(id));
    return { status: "ok", message: "Satış girildi; işlem doğrulama yetkilisi onaylayacak." };
  });
}

export async function decideDisposalAction(invId: string, id: string, decision: "onay" | "red", _prev: R, form: FormData): Promise<R> {
  return runAction(async () => {
    await decideDisposal(await requireActor(), id, decision, field(form, "reason"));
    refresh(...inv(invId));
    return { status: "ok", message: decision === "onay" ? "Satış onaylandı ve deftere yazıldı." : "Satış reddedildi." };
  });
}
