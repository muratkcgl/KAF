import { tekKullanici } from "../desktop/mode";
import { z } from "zod";
import { audit } from "../audit";
import { requireStepUp } from "../auth/session";
import { hasCapability, loadAuthority, requireActiveMember, requireCapability } from "../authz/roles";
import { now } from "../clock";
import { many, maybeOne, one, withDb, withTx, type Db } from "../db";
import { KafError, YetkiHatasi } from "../errors";
import { notify } from "../notify";
import type { Actor } from "../actor";
import { consentKeys, requireConsentIfDelegate } from "../governance/delegation";
import { openProposal, type ProposalRow } from "../governance/proposals";
import { requireOwnershipForInflow } from "./accounts";
import { dayHasEnded, isIsoDate, todayIstanbul } from "./dates";
import { notifyHolders } from "./deposits";
import { storeFile } from "./files";
import { accountMinBalanceFrom, accountQuantity, lastFrozenNavDate, ledgerAccountOfCustody, lockFinance, postEntry, systemAccountId, type LineInput } from "./ledger";
import { enforceLimit } from "./limits";
import { D, ZERO, formatTl, parseAmount, toDb, type Dec } from "./money";
import { freezeNav } from "./nav";
import { linkStatementLine, tanimsizLineFor } from "./statements";
import { unitsForContribution } from "./units";

/**
 * Yatırımlar (Bölüm 12, Karar 14).
 *
 * Ortak model: yatırım fonun varlığıdır; bütün üyeler KAF birimleri oranında ortaktır.
 * Ek katkı modeli (alt havuz): fon payını ortak varlıklardan koyar, eksik kalan kısım için gönüllü ek katkı
 * çağrısı yapılır. Alımda alt havuz birimleri yazılır (birim fiyatı 1 TL; hepsi aynı gün yazıldığı için pay oranı
 * tutar oranına eşittir). Katkı yapan üyelerin hakkı defterde ayrı bir yükümlülük hesabında durur:
 *   üyelerin hakkı = Σ aşağı_yuvarla₈( üye birimi / toplam birim × max(0, D − A) )
 * D: yatırımın defter değeri, A: fonun yatırım için yaptığı (alt havuz adına) masraflar. Masrafı fon öder; her
 * ortak payı kadar üstlenir. Böylece katkı yapmayan üyeler borçlandırılmaz, KAF birimleri sulanmaz ve fonun
 * NAV'ına yalnızca fonun payı girer. Aşağı yuvarlamadan doğan çok küçük fark fonda kalır (Karar 8 ile aynı yön).
 */

export const INVESTMENT_TYPES = { arsa: "Arsa", gayrimenkul: "Gayrimenkul", is_yeri: "İş yeri", isletme_ortakligi: "İşletme ortaklığı", diger: "Diğer" } as const;
export type InvestmentType = keyof typeof INVESTMENT_TYPES;
const POOL_DECIMALS = 8;

interface InvestmentRow {
  id: string;
  name: string;
  model: "ortak" | "ek_katki";
  status: string;
  planned_cost: string;
  planned_fund_amount: string;
  call_deadline: string | null;
  ledger_account_id: string;
  pool_account_id: string | null;
  proposal_id: string | null;
  created_by: string;
}

async function loadInvestment(db: Db, id: string, lock = false): Promise<InvestmentRow> {
  const r = await maybeOne<InvestmentRow>(
    db,
    `select id, name, model, status, planned_cost::text, planned_fund_amount::text, call_deadline, ledger_account_id, pool_account_id, proposal_id, created_by
       from investments where id = $1 ${lock ? "for update" : ""}`,
    [z.string().uuid("Yatırımı seçin.").parse(id)],
  );
  if (!r) throw new KafError("bulunamadi", "Yatırım bulunamadı.");
  return r;
}

function checkDate(iso: string, label: string) {
  if (!isIsoDate(iso) || iso > todayIstanbul()) throw new KafError("tarih", `${label} bugün veya geçmiş bir gün olmalı.`);
}

async function checkNotFrozen(db: Db, iso: string) {
  const last = await lastFrozenNavDate(db);
  if (last && iso <= last) throw new KafError("nav_kesin", `${last} tarihine kadar NAV kesinleşti. Tarih bundan sonra olmalı.`);
}

async function requireOpenTlAccount(db: Db, id: string) {
  if (!(await maybeOne(db, "select 1 from custody_accounts where id = $1 and asset_type = 'TRY' and closed_at is null", [id]))) {
    throw new KafError("hesap", "Açık bir TL hesabı seçin.");
  }
}

async function approve(db: Db, actor: Actor, subjectType: string, subjectId: string, createdBy: string) {
  await requireConsentIfDelegate(db, actor, consentKeys.approval(subjectType, subjectId));
  await db.query(
    "insert into approvals (subject_type, subject_id, subject_created_by, approver_id, decision, decided_at) values ($1, $2, $3, $4, 'onay', $5)",
    [subjectType, subjectId, createdBy, actor.userId, now()],
  );
}

async function reject(db: Db, actor: Actor, subjectType: string, subjectId: string, createdBy: string, reason: string) {
  await db.query(
    "insert into approvals (subject_type, subject_id, subject_created_by, approver_id, decision, reason, decided_at) values ($1, $2, $3, $4, 'red', $5, $6)",
    [subjectType, subjectId, createdBy, actor.userId, reason, now()],
  );
}

const rejectReason = (decision: string, raw?: string) => (decision === "red" ? z.string().trim().min(3, "Ret gerekçesi yazın.").max(500).parse(raw ?? "") : null);

// ---------------------------------------------------------------- Alt havuz hesabı (saf fonksiyonlar)

export interface PoolHolder {
  memberId: string | null;
  units: Dec;
}

/** Üyelerin alt havuz hakları (fonun payı hariç). Her üye için 8. ondalıkta aşağı yuvarlanır. */
export function poolClaims(holders: PoolHolder[], netValue: Dec): { memberId: string; amount: Dec }[] {
  const total = holders.reduce((a, h) => a.plus(h.units), ZERO);
  if (total.isZero()) return [];
  const base = netValue.isNegative() ? ZERO : netValue;
  return holders
    .filter((h) => h.memberId)
    .map((h) => ({ memberId: h.memberId!, amount: base.times(h.units).dividedBy(total).toDecimalPlaces(POOL_DECIMALS, D.ROUND_FLOOR) }));
}

async function poolHolders(db: Db, investmentId: string): Promise<PoolHolder[]> {
  const rows = await many<{ member_id: string | null; units: string }>(
    db, "select member_id, units::text from investment_pool_units where investment_id = $1 order by member_id nulls first", [investmentId],
  );
  return rows.map((r) => ({ memberId: r.member_id, units: new D(r.units) }));
}

/** Fonun alt havuz adına yaptığı masraflar (maliyete eklenen ve gider yazılan). */
async function advancedCosts(db: Db, investmentId: string): Promise<Dec> {
  const r = await one<{ s: string }>(db, "select coalesce(sum(amount), 0)::text as s from expenses where investment_id = $1 and status = 'uygulandi'", [investmentId]);
  return new D(r.s);
}

async function poolLiability(db: Db, inv: InvestmentRow): Promise<Dec> {
  return inv.pool_account_id ? (await accountQuantity(db, inv.pool_account_id)).negated() : ZERO;
}

/**
 * Defter değeri veya masraf değişince üyelerin hakkını yeniden hesaplar; farkı yükümlülük hesabına, karşılığını
 * verilen gelir/gider hesabına yazacak satırları döndürür (ortak modelde boş).
 */
async function poolAdjustmentLines(db: Db, inv: InvestmentRow, newBookValue: Dec, newAdvanced: Dec, offsetAccountId: string): Promise<LineInput[]> {
  if (inv.model !== "ek_katki") return [];
  const target = poolClaims(await poolHolders(db, inv.id), newBookValue.minus(newAdvanced)).reduce((a, c) => a.plus(c.amount), ZERO);
  const current = await poolLiability(db, inv);
  const delta = current.minus(target); // pozitif: yükümlülük azalır (borç)
  if (delta.isZero()) return [];
  return [
    { accountId: inv.pool_account_id!, quantity: delta, tl: delta },
    { accountId: offsetAccountId, quantity: delta.negated(), tl: delta.negated() },
  ];
}

function mergeLines(lines: LineInput[]): LineInput[] {
  const m = new Map<string, Dec>();
  for (const l of lines) m.set(l.accountId, (m.get(l.accountId) ?? ZERO).plus(l.tl));
  return [...m.entries()].filter(([, v]) => !v.isZero()).map(([accountId, v]) => ({ accountId, quantity: v, tl: v }));
}

// ---------------------------------------------------------------- Yatırım teklifi

export async function createInvestment(
  actor: Actor,
  raw: { name: string; type: string; model: string; description: string; plannedCost: string; plannedFundAmount?: string; callDeadline?: string; evidence?: { data: Buffer; originalName: string } | null },
): Promise<string> {
  const name = z.string().trim().min(3, "Yatırım adını yazın.").max(200).parse(raw.name);
  const type = z.enum(Object.keys(INVESTMENT_TYPES) as [InvestmentType], { message: "Yatırım türünü seçin." }).parse(raw.type);
  const model = z.enum(["ortak", "ek_katki"], { message: "Ortaklık yöntemini seçin." }).parse(raw.model);
  const description = z.string().trim().min(3, "Açıklama yazın.").max(5000).parse(raw.description);
  const plannedCost = parseAmount(raw.plannedCost, 2, "Tahmini maliyet");
  let fundAmount = plannedCost;
  let deadline: string | null = null;
  if (model === "ek_katki") {
    const f = (raw.plannedFundAmount ?? "").trim();
    fundAmount = f === "" || f === "0" ? ZERO : parseAmount(f, 2, "Fonun payı");
    if (fundAmount.gte(plannedCost)) throw new KafError("tutar", "Ek katkılı yatırımda fonun payı maliyetten küçük olmalı (fon yetiyorsa ortak model seçilir).");
    deadline = raw.callDeadline ?? "";
    if (!isIsoDate(deadline) || deadline <= todayIstanbul()) throw new KafError("tarih", "Ek katkı için gelecekte bir son tarih girin.");
  }
  return withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    await requireStepUp(db, actor);
    const fileId = raw.evidence ? await storeFile(db, actor.userId, { ...raw.evidence, purpose: "yatirim_belgesi" }) : null;
    const inv = await one<{ id: string }>(
      db,
      `insert into investments (name, investment_type, model, description, planned_cost, planned_fund_amount, call_deadline, evidence_file_id, created_by, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning id`,
      [name, type, model, description, toDb(plannedCost), toDb(fundAmount), deadline, fileId, actor.userId, now()],
    );
    const modelText = model === "ortak"
      ? `Ortak KAF yatırımı: maliyetin tamamı (${formatTl(plannedCost)} TL) fonun ortak varlıklarından karşılanır; bütün üyeler KAF birimleri oranında ortak olur.`
      : `Yatırıma özel ek katkı: fon ${formatTl(fundAmount)} TL koyar, kalan ${formatTl(plannedCost.minus(fundAmount))} TL için ${deadline} tarihine kadar gönüllü ek katkı toplanır. Yalnızca katkı yapanlar (ve fon, payı oranında) bu yatırımda hak kazanır; katkı yapmayanlar borçlandırılmaz.`;
    const proposalId = await openProposal(db, {
      kind: "yatirim", title: `Yeni yatırım: ${name}`, body: `${description}\n\n${INVESTMENT_TYPES[type]}, tahmini maliyet ${formatTl(plannedCost)} TL.\n${modelText}`,
      openedBy: actor.userId, subjectType: "investment", subjectId: inv.id,
    });
    await db.query("update investments set proposal_id = $2 where id = $1", [inv.id, proposalId]);
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: "yatirim_teklif_edildi", entityType: "investment", entityId: inv.id,
      newValue: { name, type, model, planned_cost: toDb(plannedCost), planned_fund_amount: toDb(fundAmount), call_deadline: deadline },
    });
    return inv.id;
  });
}

/** Yatırım oylamasının sonucu yatırıma işlenir. */
export async function applyInvestmentOutcome(db: Db, p: ProposalRow, userId: string): Promise<void> {
  const inv = await maybeOne<InvestmentRow>(db, "select id, name, model, status, call_deadline from investments where proposal_id = $1 for update", [p.id]);
  if (!inv || inv.status !== "oylamada") return;
  const at = now();
  if (p.status === "kabul") {
    await db.query("update investments set status = 'onaylandi' where id = $1", [inv.id]);
    if (inv.model === "ek_katki") {
      const members = await many<{ user_id: string }>(db, "select user_id from members where status = 'aktif'");
      for (const m of members) {
        await notify(db, m.user_id, {
          kind: "ek_katki", title: `Ek katkı çağrısı: ${inv.name}`,
          body: `Yatırım üye oylamasıyla kabul edildi. Katılmak gönüllüdür; katkı yapmayanlar borçlandırılmaz. Son tarih: ${inv.call_deadline}.`, email: true,
        });
      }
    }
  } else if (p.status === "iptal") {
    await db.query("update investments set status = 'iptal', cancel_reason = $2, closed_at = $3 where id = $1", [inv.id, "Oylama teklifi geri çekildi", at]);
  } else {
    await db.query("update investments set status = $2, closed_at = $3 where id = $1", [inv.id, p.status === "red" ? "reddedildi" : "sonucsuz", at]);
  }
  await audit(db, { actorUserId: userId, actorIp: null, action: "yatirim_oylama_sonucu", entityType: "investment", entityId: inv.id, newValue: { outcome: p.status } });
}

/** Ek katkı toplama süresini uzatır (yatırımın ertelenmesi). */
export async function extendCall(actor: Actor, id: string, rawDeadline: string, rawReason: string): Promise<void> {
  const reason = z.string().trim().min(3, "Gerekçe yazın.").max(500).parse(rawReason);
  await withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    await requireStepUp(db, actor);
    const inv = await loadInvestment(db, id, true);
    if (inv.model !== "ek_katki" || inv.status !== "onaylandi") throw new KafError("durum", "Yalnızca toplaması süren ek katkılı yatırımın süresi uzatılır.");
    if (!isIsoDate(rawDeadline) || rawDeadline <= (inv.call_deadline ?? "") || rawDeadline <= todayIstanbul()) throw new KafError("tarih", "Yeni son tarih, eskisinden ve bugünden sonra olmalı.");
    await db.query("update investments set call_deadline = $2 where id = $1", [id, rawDeadline]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "ek_katki_suresi_uzatildi", entityType: "investment", entityId: id, oldValue: { call_deadline: inv.call_deadline }, newValue: { call_deadline: rawDeadline }, reason });
  });
}

/** Alım yapılmadan yatırımdan vazgeçilir. Toplanan ek katkılar iade kaydıyla sahiplerine geri ödenir. */
export async function cancelInvestment(actor: Actor, id: string, rawReason: string): Promise<void> {
  const reason = z.string().trim().min(3, "Gerekçe yazın.").max(500).parse(rawReason);
  await withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    await requireStepUp(db, actor);
    await lockFinance(db);
    const inv = await loadInvestment(db, id, true);
    if (inv.status !== "onaylandi") throw new KafError("durum", "Yalnızca onaylanmış ve henüz alınmamış yatırım iptal edilir.");
    if (await maybeOne(db, "select 1 from investment_purchases where investment_id = $1 and status = 'onay_bekliyor'", [id])) {
      throw new KafError("bekleyen", "Onay bekleyen alım kaydı var; önce o sonuçlanmalı.");
    }
    await db.query("update investment_contributions set status = 'iptal', decided_at = $2 where investment_id = $1 and status = 'onay_bekliyor'", [id, now()]);
    await db.query("update investments set status = 'iptal', cancel_reason = $2, closed_at = $3 where id = $1", [id, reason, now()]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "yatirim_iptal_edildi", entityType: "investment", entityId: id, reason });
    const contributors = await many<{ user_id: string }>(
      db, "select distinct m.user_id from investment_contributions c join members m on m.id = c.member_id where c.investment_id = $1 and c.status = 'uygulandi'", [id],
    );
    for (const c of contributors) {
      await notify(db, c.user_id, { kind: "ek_katki", title: `Yatırım iptal edildi: ${inv.name}`, body: `Ek katkınız iade edilecek. Gerekçe: ${reason}`, email: true });
    }
  });
}

// ---------------------------------------------------------------- Ek katkı

export async function createContribution(
  actor: Actor,
  raw: { investmentId: string; custodyAccountId: string; amount: string; valueDate: string; receipt?: { data: Buffer; originalName: string } | null },
): Promise<string> {
  const amount = parseAmount(raw.amount, 2, "Katkı tutarı");
  const custodyAccountId = z.string().uuid("Paranın gönderildiği hesabı seçin.").parse(raw.custodyAccountId);
  checkDate(raw.valueDate, "Gönderim tarihi");
  return withTx(async (db) => {
    const a = await requireActiveMember(db, actor);
    if (a.memberStatus !== "aktif" || !actor.memberId) throw new YetkiHatasi("Ek katkıyı aktif üyeler yapar.");
    await requireStepUp(db, actor);
    const inv = await loadInvestment(db, raw.investmentId);
    if (inv.model !== "ek_katki" || inv.status !== "onaylandi") throw new KafError("durum", "Bu yatırım için ek katkı toplanmıyor.");
    if (todayIstanbul() > inv.call_deadline!) throw new KafError("sure", `Ek katkı süresi ${inv.call_deadline} tarihinde doldu.`);
    await requireOpenTlAccount(db, custodyAccountId);
    const fileId = raw.receipt ? await storeFile(db, actor.userId, { ...raw.receipt, purpose: "dekont" }) : null;
    const r = await one<{ id: string }>(
      db,
      `insert into investment_contributions (investment_id, member_id, custody_account_id, amount, value_date, receipt_file_id, created_by, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
      [inv.id, actor.memberId, custodyAccountId, toDb(amount), raw.valueDate, fileId, actor.userId, now()],
    );
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "ek_katki_bildirildi", entityType: "investment", entityId: inv.id, newValue: { contribution_id: r.id, amount: toDb(amount), value_date: raw.valueDate } });
    await notifyHolders(db, "odeme_kontrolu", { kind: "ek_katki", title: "Onay bekleyen ek katkı", body: `${inv.name}: ${formatTl(amount)} TL` }, actor.userId);
    return r.id;
  });
}

/** Ödeme kontrolü yetkilisi ek katkıyı ekstreye bakarak onaylar. Para deftere alt havuz yükümlülüğü olarak girer. */
export async function decideContribution(actor: Actor, id: string, decision: "onay" | "red", raw: { reason?: string; statementLineId?: string | null } = {}): Promise<void> {
  const reason = rejectReason(decision, raw.reason);
  await withTx(async (db) => {
    await requireCapability(db, actor, "odeme_kontrolu");
    if (decision === "onay") await requireStepUp(db, actor);
    await lockFinance(db);
    const c = await maybeOne<{ id: string; investment_id: string; member_id: string; custody_account_id: string; amount: string; value_date: string; created_by: string }>(
      db,
      "select id, investment_id, member_id, custody_account_id, amount::text, value_date, created_by from investment_contributions where id = $1 and status = 'onay_bekliyor' for update",
      [id],
    );
    if (!c) throw new KafError("bulunamadi", "Onay bekleyen ek katkı bulunamadı.");
    if ((c.created_by === actor.userId) && !(await tekKullanici(db))) throw new KafError("kendi_islemi", "Kendi ek katkınızı onaylayamazsınız.");
    if (decision === "red") {
      await reject(db, actor, "investment_contribution", c.id, c.created_by, reason!);
      await db.query("update investment_contributions set status = 'reddedildi', decided_at = $2 where id = $1", [c.id, now()]);
      await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "ek_katki_reddedildi", entityType: "investment", entityId: c.investment_id, reason });
      return;
    }
    const inv = await loadInvestment(db, c.investment_id, true);
    if (inv.status !== "onaylandi") throw new KafError("durum", "Yatırım artık ek katkı kabul etmiyor.");
    await requireOwnershipForInflow(db, c.custody_account_id);
    const amount = new D(c.amount);
    let lineId: string | null = null;
    if (raw.statementLineId) {
      const l = await tanimsizLineFor(db, z.string().uuid().parse(raw.statementLineId));
      if (l.custody_account_id !== c.custody_account_id || !new D(l.amount).eq(amount) || l.value_date !== c.value_date) {
        throw new KafError("ekstre", "Seçilen ekstre satırının hesabı, tutarı ve valör tarihi katkıyla aynı olmalı.");
      }
      lineId = l.id;
      await db.query("update investment_contributions set statement_line_id = $2 where id = $1", [c.id, lineId]);
    }
    await approve(db, actor, "investment_contribution", c.id, c.created_by);
    const debit = lineId ? await systemAccountId(db, "2001") : (await ledgerAccountOfCustody(db, c.custody_account_id)).id;
    const e = await postEntry(db, {
      valueDate: c.value_date, kind: "ek_katki", description: `Ek katkı: ${inv.name}`, sourceType: "investment_contribution", sourceId: c.id, createdBy: actor.userId,
      lines: [
        { accountId: debit, quantity: amount, tl: amount },
        { accountId: inv.pool_account_id!, quantity: amount.negated(), tl: amount.negated() },
      ],
    });
    await db.query("update investment_contributions set status = 'uygulandi', journal_entry_id = $2, decided_at = $3 where id = $1", [c.id, e.id, now()]);
    if (lineId) await linkStatementLine(db, lineId, "investment_contribution", c.id, actor.userId, "Ek katkı olarak onaylandı", { consumedTanimsiz: true });
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "ek_katki_onaylandi", entityType: "investment", entityId: inv.id, newValue: { contribution_id: c.id, amount: toDb(amount) } });
    const u = await one<{ user_id: string }>(db, "select user_id from members where id = $1", [c.member_id]);
    await notify(db, u.user_id, { kind: "ek_katki", title: "Ek katkınız onaylandı", body: `${inv.name}: ${formatTl(amount)} TL. Hakkınız alım günü alt havuz birimi olarak yazılır.` });
  });
}

export async function cancelContribution(actor: Actor, id: string): Promise<void> {
  await withTx(async (db) => {
    const c = await maybeOne<{ created_by: string; investment_id: string }>(db, "select created_by, investment_id from investment_contributions where id = $1 and status = 'onay_bekliyor' for update", [id]);
    if (!c || c.created_by !== actor.userId) throw new KafError("bulunamadi", "Geri alınabilecek ek katkı bildirimi bulunamadı.");
    await db.query("update investment_contributions set status = 'iptal', decided_at = $2 where id = $1", [id, now()]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "ek_katki_geri_alindi", entityType: "investment", entityId: c.investment_id });
  });
}

async function contributionBalances(db: Db, investmentId: string) {
  return many<{ id: string; member_id: string; amount: string; refunded: string; pending_refund: string }>(
    db,
    `select c.id, c.member_id, c.amount::text,
            coalesce((select sum(r.amount) from investment_refunds r where r.contribution_id = c.id and r.status = 'uygulandi'), 0)::text as refunded,
            coalesce((select sum(r.amount) from investment_refunds r where r.contribution_id = c.id and r.status = 'onay_bekliyor'), 0)::text as pending_refund
       from investment_contributions c where c.investment_id = $1 and c.status = 'uygulandi' order by c.created_at`,
    [investmentId],
  );
}

/** Ek katkı iadesi (iptalde veya alımdan önce fazla toplananda). Çift onaylı para çıkışı; ödeme limiti uygulanır. */
export async function createRefund(actor: Actor, raw: { contributionId: string; cashAccountId: string; amount: string; valueDate: string; bankReference?: string }): Promise<string> {
  const amount = parseAmount(raw.amount, 2, "İade tutarı");
  const cashAccountId = z.string().uuid("TL hesabını seçin.").parse(raw.cashAccountId);
  checkDate(raw.valueDate, "İade tarihi");
  const ref = (raw.bankReference ?? "").trim().slice(0, 120) || null;
  return withTx(async (db) => {
    const a = await loadAuthority(db, actor.memberId);
    if (!hasCapability(a, "fon_yonetimi") && !hasCapability(a, "odeme_kontrolu")) throw new YetkiHatasi();
    await requireStepUp(db, actor);
    await requireOpenTlAccount(db, cashAccountId);
    const c = await maybeOne<{ id: string; investment_id: string }>(db, "select id, investment_id from investment_contributions where id = $1 and status = 'uygulandi'", [raw.contributionId]);
    if (!c) throw new KafError("bulunamadi", "Onaylanmış ek katkı bulunamadı.");
    const inv = await loadInvestment(db, c.investment_id);
    if (!["onaylandi", "iptal"].includes(inv.status)) throw new KafError("durum", "Alım yapılmış yatırımın ek katkısı iade edilmez; hak satışta ödenir.");
    const bal = (await contributionBalances(db, inv.id)).find((b) => b.id === c.id)!;
    const left = new D(bal.amount).minus(bal.refunded).minus(bal.pending_refund);
    if (amount.gt(left)) throw new KafError("tutar", `İade edilebilecek tutar ${formatTl(left)} TL.`);
    const r = await one<{ id: string }>(
      db,
      `insert into investment_refunds (contribution_id, cash_custody_account_id, amount, value_date, bank_reference, created_by, created_at)
       values ($1, $2, $3, $4, $5, $6, $7) returning id`,
      [c.id, cashAccountId, toDb(amount), raw.valueDate, ref, actor.userId, now()],
    );
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "ek_katki_iadesi_girildi", entityType: "investment", entityId: inv.id, newValue: { refund_id: r.id, amount: toDb(amount) } });
    await notifyHolders(db, "islem_dogrulama", { kind: "ek_katki", title: "Onay bekleyen ek katkı iadesi", body: `${inv.name}: ${formatTl(amount)} TL` }, actor.userId);
    return r.id;
  });
}

export async function decideRefund(actor: Actor, id: string, decision: "onay" | "red", rawReason?: string): Promise<void> {
  const reason = rejectReason(decision, rawReason);
  await withTx(async (db) => {
    await requireCapability(db, actor, "islem_dogrulama");
    if (decision === "onay") await requireStepUp(db, actor);
    await lockFinance(db);
    const r = await maybeOne<{ id: string; contribution_id: string; cash_custody_account_id: string; amount: string; value_date: string; created_by: string; investment_id: string; member_user_id: string }>(
      db,
      `select r.id, r.contribution_id, r.cash_custody_account_id, r.amount::text, r.value_date, r.created_by, c.investment_id, m.user_id as member_user_id
         from investment_refunds r join investment_contributions c on c.id = r.contribution_id join members m on m.id = c.member_id
        where r.id = $1 and r.status = 'onay_bekliyor' for update of r`,
      [id],
    );
    if (!r) throw new KafError("bulunamadi", "Onay bekleyen iade bulunamadı.");
    if ((r.created_by === actor.userId) && !(await tekKullanici(db))) throw new KafError("kendi_islemi", "Kendi girdiğiniz iadeyi onaylayamazsınız.");
    if ((r.member_user_id === actor.userId) && !(await tekKullanici(db))) throw new KafError("kendi_islemi", "Kendinize yapılan iadeyi onaylayamazsınız.");
    if (decision === "red") {
      await reject(db, actor, "investment_refund", r.id, r.created_by, reason!);
      await db.query("update investment_refunds set status = 'reddedildi', decided_at = $2 where id = $1", [r.id, now()]);
      await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "ek_katki_iadesi_reddedildi", entityType: "investment", entityId: r.investment_id, reason });
      return;
    }
    const inv = await loadInvestment(db, r.investment_id, true);
    const amount = new D(r.amount);
    await enforceLimit(db, "odeme", amount);
    const cash = await ledgerAccountOfCustody(db, r.cash_custody_account_id);
    const min = await accountMinBalanceFrom(db, cash.id, r.value_date);
    if (min.lt(amount)) throw new KafError("bakiye", `TL hesabında yeterli bakiye yok (kullanılabilir ${formatTl(min)} TL).`);
    await approve(db, actor, "investment_refund", r.id, r.created_by);
    const e = await postEntry(db, {
      valueDate: r.value_date, kind: "ek_katki", description: `Ek katkı iadesi: ${inv.name}`, sourceType: "investment_refund", sourceId: r.id, createdBy: actor.userId,
      lines: [
        { accountId: inv.pool_account_id!, quantity: amount, tl: amount },
        { accountId: cash.id, quantity: amount.negated(), tl: amount.negated() },
      ],
    });
    await db.query("update investment_refunds set status = 'uygulandi', journal_entry_id = $2, decided_at = $3 where id = $1", [r.id, e.id, now()]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "ek_katki_iade_edildi", entityType: "investment", entityId: inv.id, newValue: { refund_id: r.id, amount: toDb(amount) } });
    await notify(db, r.member_user_id, { kind: "ek_katki", title: "Ek katkı iadesi gönderildi", body: `${inv.name}: ${formatTl(amount)} TL hesabınıza gönderildi.`, email: true });
  });
}

// ---------------------------------------------------------------- Alım

export async function createPurchase(
  actor: Actor,
  raw: { investmentId: string; cashAccountId: string; cost: string; valueDate: string; note?: string; evidence?: { data: Buffer; originalName: string } | null },
): Promise<string> {
  const cost = parseAmount(raw.cost, 2, "Alış maliyeti");
  const cashAccountId = z.string().uuid("Ödemenin yapıldığı TL hesabını seçin.").parse(raw.cashAccountId);
  checkDate(raw.valueDate, "Alım tarihi");
  const note = (raw.note ?? "").trim().slice(0, 1000) || null;
  return withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    await requireStepUp(db, actor);
    await lockFinance(db);
    await checkNotFrozen(db, raw.valueDate);
    await requireOpenTlAccount(db, cashAccountId);
    const inv = await loadInvestment(db, raw.investmentId, true);
    if (inv.status !== "onaylandi") throw new KafError("durum", "Alım yalnızca üye oylamasıyla onaylanmış yatırım için yapılır.");
    const fundAmount = await fundShareFor(db, inv, cost);
    const fileId = raw.evidence ? await storeFile(db, actor.userId, { ...raw.evidence, purpose: "yatirim_belgesi" }) : null;
    const r = await one<{ id: string }>(
      db,
      `insert into investment_purchases (investment_id, cash_custody_account_id, cost, fund_amount, value_date, evidence_file_id, note, created_by, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
      [inv.id, cashAccountId, toDb(cost), toDb(fundAmount), raw.valueDate, fileId, note, actor.userId, now()],
    );
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "yatirim_alimi_girildi", entityType: "investment", entityId: inv.id, newValue: { purchase_id: r.id, cost: toDb(cost), fund_amount: toDb(fundAmount), value_date: raw.valueDate } });
    await notifyHolders(db, "islem_dogrulama", { kind: "yatirim", title: "Onay bekleyen yatırım alımı", body: `${inv.name}: ${formatTl(cost)} TL` }, actor.userId);
    return r.id;
  });
}

/**
 * Alımda fonun payı. Ortak modelde maliyetin tamamıdır. Ek katkı modelinde maliyet − net ek katkılar; bu, ilk
 * planlanan fon payını aşamaz (aşarsa üyelerin onayladığından fazla ortak para kullanılmış olur).
 */
async function fundShareFor(db: Db, inv: InvestmentRow, cost: Dec): Promise<Dec> {
  if (inv.model === "ortak") {
    if (cost.gt(inv.planned_cost)) throw new KafError("tutar", `Alış maliyeti, oylamada kabul edilen ${formatTl(inv.planned_cost)} TL'yi aşamaz.`);
    return cost;
  }
  if (await maybeOne(db, "select 1 from investment_contributions where investment_id = $1 and status = 'onay_bekliyor'", [inv.id])) {
    throw new KafError("bekleyen", "Onay bekleyen ek katkı var; alımdan önce sonuçlanmalı.");
  }
  if (await maybeOne(db, "select 1 from investment_refunds r join investment_contributions c on c.id = r.contribution_id where c.investment_id = $1 and r.status = 'onay_bekliyor'", [inv.id])) {
    throw new KafError("bekleyen", "Onay bekleyen ek katkı iadesi var; alımdan önce sonuçlanmalı.");
  }
  const net = (await contributionBalances(db, inv.id)).reduce((a, b) => a.plus(b.amount).minus(b.refunded), ZERO);
  const fund = cost.minus(net);
  if (fund.isNegative()) throw new KafError("tutar", `Toplanan ek katkı (${formatTl(net)} TL) maliyeti aşıyor; fazlası alımdan önce iade edilmeli.`);
  if (fund.gt(inv.planned_fund_amount)) {
    throw new KafError("tutar", `Fonun payı ${formatTl(fund)} TL olur; oylamada kabul edilen ${formatTl(inv.planned_fund_amount)} TL'yi aşamaz. Yatırım küçültülmeli, süre uzatılmalı veya iptal edilmeli.`);
  }
  return fund;
}

export async function decidePurchase(actor: Actor, id: string, decision: "onay" | "red", rawReason?: string): Promise<void> {
  const reason = rejectReason(decision, rawReason);
  await withTx(async (db) => {
    await requireCapability(db, actor, "islem_dogrulama");
    if (decision === "onay") await requireStepUp(db, actor);
    await lockFinance(db);
    const p = await maybeOne<{ id: string; investment_id: string; cash_custody_account_id: string; cost: string; fund_amount: string; value_date: string; created_by: string }>(
      db,
      "select id, investment_id, cash_custody_account_id, cost::text, fund_amount::text, value_date, created_by from investment_purchases where id = $1 and status = 'onay_bekliyor' for update",
      [id],
    );
    if (!p) throw new KafError("bulunamadi", "Onay bekleyen alım bulunamadı.");
    if ((p.created_by === actor.userId) && !(await tekKullanici(db))) throw new KafError("kendi_islemi", "Kendi girdiğiniz alımı onaylayamazsınız.");
    if (decision === "red") {
      await reject(db, actor, "investment_purchase", p.id, p.created_by, reason!);
      await db.query("update investment_purchases set status = 'reddedildi', decided_at = $2 where id = $1", [p.id, now()]);
      await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "yatirim_alimi_reddedildi", entityType: "investment", entityId: p.investment_id, reason });
      return;
    }
    const inv = await loadInvestment(db, p.investment_id, true);
    if (inv.status !== "onaylandi") throw new KafError("durum", "Yatırım alıma uygun değil.");
    const cost = new D(p.cost);
    const fund = await fundShareFor(db, inv, cost);
    if (!fund.eq(p.fund_amount)) throw new KafError("degisti", "Ek katkılar alım girildikten sonra değişti; alım reddedilip yeniden girilmeli.");
    const cash = await ledgerAccountOfCustody(db, p.cash_custody_account_id);
    const min = await accountMinBalanceFrom(db, cash.id, p.value_date);
    if (min.lt(cost)) throw new KafError("bakiye", `TL hesabında yeterli bakiye yok (gereken ${formatTl(cost)} TL, kullanılabilir ${formatTl(min)} TL).`);
    await approve(db, actor, "investment_purchase", p.id, p.created_by);
    const e = await postEntry(db, {
      valueDate: p.value_date, kind: "yatirim", description: `Yatırım alımı: ${inv.name}`, sourceType: "investment_purchase", sourceId: p.id, createdBy: actor.userId,
      lines: [
        { accountId: inv.ledger_account_id, quantity: cost, tl: cost },
        { accountId: cash.id, quantity: cost.negated(), tl: cost.negated() },
      ],
    });
    if (inv.model === "ek_katki") {
      const at = now();
      const perMember = new Map<string, Dec>();
      for (const b of await contributionBalances(db, inv.id)) {
        const net = new D(b.amount).minus(b.refunded);
        if (net.gt(0)) perMember.set(b.member_id, (perMember.get(b.member_id) ?? ZERO).plus(net));
      }
      // Alt havuz birim fiyatı 1 TL: birim = TL tutarı.
      if (fund.gt(0)) await db.query("insert into investment_pool_units (investment_id, member_id, units, purchase_id, created_at) values ($1, null, $2, $3, $4)", [inv.id, toDb(fund), p.id, at]);
      for (const [memberId, units] of perMember) {
        await db.query("insert into investment_pool_units (investment_id, member_id, units, purchase_id, created_at) values ($1, $2, $3, $4, $5)", [inv.id, memberId, toDb(units), p.id, at]);
      }
      const liability = await poolLiability(db, inv);
      const claims = poolClaims(await poolHolders(db, inv.id), cost).reduce((a, c) => a.plus(c.amount), ZERO);
      if (!liability.eq(claims)) throw new Error(`Alt havuz tutarsız: yükümlülük ${liability.toFixed()} / hak ${claims.toFixed()}`);
    }
    await db.query("update investment_purchases set status = 'uygulandi', journal_entry_id = $2, decided_at = $3 where id = $1", [p.id, e.id, now()]);
    await db.query("update investments set status = 'alindi' where id = $1", [inv.id]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "yatirim_alindi", entityType: "investment", entityId: inv.id, newValue: { purchase_id: p.id, cost: toDb(cost), fund_amount: p.fund_amount, journal_entry_no: e.entryNo } });
  });
}

// ---------------------------------------------------------------- Yatırım giderleri

/**
 * Yatırıma ait gider onaylanırken (giderler modülünden çağrılır) yazılacak defter satırları. Maliyete eklenen masraf
 * yatırımın defter değerini artırır; gider yazılan masraf 5105'e gider. Ek katkılı yatırımda üyelerin hakkı yeniden
 * hesaplanır: masrafı fon öder, her ortak payı kadar üstlenir.
 */
export async function investmentExpenseLines(db: Db, investmentId: string, treatment: "maliyet" | "gider", amount: Dec, cashLedgerAccountId: string): Promise<LineInput[]> {
  const inv = await loadInvestment(db, investmentId, true);
  if (inv.status !== "alindi") throw new KafError("durum", "Yatırım gideri yalnızca alınmış (elde tutulan) yatırım için yazılır.");
  const expenseAccount = await systemAccountId(db, "5105");
  const book = await accountQuantity(db, inv.ledger_account_id);
  const debit = treatment === "maliyet" ? inv.ledger_account_id : expenseAccount;
  const newBook = treatment === "maliyet" ? book.plus(amount) : book;
  const adj = await poolAdjustmentLines(db, inv, newBook, (await advancedCosts(db, inv.id)).plus(amount), expenseAccount);
  return mergeLines([
    { accountId: debit, quantity: amount, tl: amount },
    { accountId: cashLedgerAccountId, quantity: amount.negated(), tl: amount.negated() },
    ...adj,
  ]);
}

// ---------------------------------------------------------------- Değer tespiti

export async function createValuation(
  actor: Actor,
  raw: { investmentId: string; date: string; value: string; basis: string; evidence?: { data: Buffer; originalName: string } | null },
): Promise<string> {
  checkDate(raw.date, "Değer tespiti tarihi");
  const value = parseAmount(raw.value, 2, "Güncel değer");
  const basis = z.string().trim().min(3, "Dayanağı yazın (ekspertiz raporu vb.).").max(1000).parse(raw.basis);
  return withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    await requireStepUp(db, actor);
    await checkNotFrozen(db, raw.date);
    const inv = await loadInvestment(db, raw.investmentId);
    if (inv.status !== "alindi") throw new KafError("durum", "Değer tespiti elde tutulan yatırım için yapılır.");
    const fileId = raw.evidence ? await storeFile(db, actor.userId, { ...raw.evidence, purpose: "yatirim_belgesi" }) : null;
    const r = await one<{ id: string }>(
      db,
      `insert into investment_valuations (investment_id, valuation_date, value, basis, evidence_file_id, created_by, created_at) values ($1, $2, $3, $4, $5, $6, $7) returning id`,
      [inv.id, raw.date, toDb(value), basis, fileId, actor.userId, now()],
    );
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "yatirim_degeri_girildi", entityType: "investment", entityId: inv.id, newValue: { valuation_id: r.id, value: toDb(value), date: raw.date }, reason: basis });
    await notifyHolders(db, "islem_dogrulama", { kind: "yatirim", title: "Onay bekleyen değer tespiti", body: `${inv.name}: ${formatTl(value)} TL` }, actor.userId);
    return r.id;
  });
}

export async function decideValuation(actor: Actor, id: string, decision: "onay" | "red", rawReason?: string): Promise<void> {
  const reason = rejectReason(decision, rawReason);
  await withTx(async (db) => {
    await requireCapability(db, actor, "islem_dogrulama");
    if (decision === "onay") await requireStepUp(db, actor);
    await lockFinance(db);
    const v = await maybeOne<{ id: string; investment_id: string; valuation_date: string; value: string; created_by: string }>(
      db, "select id, investment_id, valuation_date, value::text, created_by from investment_valuations where id = $1 and status = 'onay_bekliyor' for update", [id],
    );
    if (!v) throw new KafError("bulunamadi", "Onay bekleyen değer tespiti bulunamadı.");
    if ((v.created_by === actor.userId) && !(await tekKullanici(db))) throw new KafError("kendi_islemi", "Kendi girdiğiniz değeri onaylayamazsınız.");
    if (decision === "red") {
      await reject(db, actor, "investment_valuation", v.id, v.created_by, reason!);
      await db.query("update investment_valuations set status = 'reddedildi', decided_at = $2 where id = $1", [v.id, now()]);
      await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "yatirim_degeri_reddedildi", entityType: "investment", entityId: v.investment_id, reason });
      return;
    }
    const inv = await loadInvestment(db, v.investment_id, true);
    if (inv.status !== "alindi") throw new KafError("durum", "Yatırım elde tutulmuyor.");
    await checkNotFrozen(db, v.valuation_date);
    const value = new D(v.value);
    const book = await accountQuantity(db, inv.ledger_account_id);
    const delta = value.minus(book);
    if (delta.isZero()) throw new KafError("degisiklik_yok", "Girilen değer, yatırımın defter değeriyle aynı; kayda gerek yok. Reddedebilirsiniz.");
    const adj = await poolAdjustmentLines(db, inv, value, await advancedCosts(db, inv.id), await systemAccountId(db, delta.isPositive() ? "4003" : "5107"));
    const lines: LineInput[] = [{ accountId: inv.ledger_account_id, quantity: delta, tl: delta }, ...adj];
    const rest = lines.reduce((a, l) => a.plus(l.tl), ZERO).negated();
    if (!rest.isZero()) lines.push({ accountId: await systemAccountId(db, rest.isNegative() ? "4003" : "5107"), quantity: rest, tl: rest });
    await approve(db, actor, "investment_valuation", v.id, v.created_by);
    const e = await postEntry(db, {
      valueDate: v.valuation_date, kind: "yatirim", description: `Değer tespiti: ${inv.name}`, sourceType: "investment_valuation", sourceId: v.id, createdBy: actor.userId,
      lines: mergeLines(lines),
    });
    await db.query("update investment_valuations set status = 'uygulandi', journal_entry_id = $2, decided_at = $3 where id = $1", [v.id, e.id, now()]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "yatirim_degeri_onaylandi", entityType: "investment", entityId: inv.id, oldValue: { book_value: toDb(book) }, newValue: { value: toDb(value), journal_entry_no: e.entryNo } });
  });
}

// ---------------------------------------------------------------- Satış

export async function createDisposal(
  actor: Actor,
  raw: { investmentId: string; cashAccountId: string; saleDate: string; proceeds: string; costs?: string; note?: string; evidence?: { data: Buffer; originalName: string } | null },
): Promise<string> {
  checkDate(raw.saleDate, "Satış tarihi");
  const proceeds = parseAmount(raw.proceeds, 2, "Satış bedeli");
  const costs = /^0*([.,]0*)?$/.test((raw.costs ?? "").trim()) ? ZERO : parseAmount(raw.costs!, 2, "Satış masrafı");
  if (costs.gt(proceeds)) throw new KafError("tutar", "Satış masrafı satış bedelini aşamaz.");
  const cashAccountId = z.string().uuid("Paranın girdiği TL hesabını seçin.").parse(raw.cashAccountId);
  const note = (raw.note ?? "").trim().slice(0, 1000) || null;
  return withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    await requireStepUp(db, actor);
    await checkNotFrozen(db, raw.saleDate);
    await requireOpenTlAccount(db, cashAccountId);
    const inv = await loadInvestment(db, raw.investmentId, true);
    if (inv.status !== "alindi") throw new KafError("durum", "Yalnızca elde tutulan yatırım satılır.");
    const fileId = raw.evidence ? await storeFile(db, actor.userId, { ...raw.evidence, purpose: "yatirim_belgesi" }) : null;
    const r = await one<{ id: string }>(
      db,
      `insert into investment_disposals (investment_id, cash_custody_account_id, sale_date, proceeds, costs, evidence_file_id, note, created_by, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
      [inv.id, cashAccountId, raw.saleDate, toDb(proceeds), toDb(costs), fileId, note, actor.userId, now()],
    );
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "yatirim_satisi_girildi", entityType: "investment", entityId: inv.id, newValue: { disposal_id: r.id, proceeds: toDb(proceeds), costs: toDb(costs), sale_date: raw.saleDate } });
    await notifyHolders(db, "islem_dogrulama", { kind: "yatirim", title: "Onay bekleyen yatırım satışı", body: `${inv.name}: ${formatTl(proceeds)} TL` }, actor.userId);
    return r.id;
  });
}

/**
 * Satış onayı. Net bedel (bedel − satış masrafı) fona girer; yatırımın defter değeri kapanır. Ortak modelde kâr/zarar
 * fonundur. Ek katkı modelinde fon önce yaptığı masrafları geri alır, kalan ortaklara havuz birimleriyle bölünür;
 * üyelerin payı o günün resmi NAV'ıyla KAF birimine dönüşmek üzere bekler (gelir ortak fona döner).
 */
export async function decideDisposal(actor: Actor, id: string, decision: "onay" | "red", rawReason?: string): Promise<void> {
  const reason = rejectReason(decision, rawReason);
  await withTx(async (db) => {
    await requireCapability(db, actor, "islem_dogrulama");
    if (decision === "onay") await requireStepUp(db, actor);
    await lockFinance(db);
    const d = await maybeOne<{ id: string; investment_id: string; cash_custody_account_id: string; sale_date: string; proceeds: string; costs: string; created_by: string }>(
      db,
      "select id, investment_id, cash_custody_account_id, sale_date, proceeds::text, costs::text, created_by from investment_disposals where id = $1 and status = 'onay_bekliyor' for update",
      [id],
    );
    if (!d) throw new KafError("bulunamadi", "Onay bekleyen satış bulunamadı.");
    if ((d.created_by === actor.userId) && !(await tekKullanici(db))) throw new KafError("kendi_islemi", "Kendi girdiğiniz satışı onaylayamazsınız.");
    if (decision === "red") {
      await reject(db, actor, "investment_disposal", d.id, d.created_by, reason!);
      await db.query("update investment_disposals set status = 'reddedildi', decided_at = $2 where id = $1", [d.id, now()]);
      await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "yatirim_satisi_reddedildi", entityType: "investment", entityId: d.investment_id, reason });
      return;
    }
    const inv = await loadInvestment(db, d.investment_id, true);
    if (inv.status !== "alindi") throw new KafError("durum", "Yatırım elde tutulmuyor.");
    await checkNotFrozen(db, d.sale_date);
    for (const [table, label] of [["investment_valuations", "değer tespiti"], ["expenses", "gider"]] as const) {
      if (await maybeOne(db, `select 1 from ${table} where investment_id = $1 and status = 'onay_bekliyor'`, [inv.id])) {
        throw new KafError("bekleyen", `Bu yatırımın onay bekleyen ${label} kaydı var; satıştan önce sonuçlanmalı.`);
      }
    }
    const net = new D(d.proceeds).minus(d.costs);
    const book = await accountQuantity(db, inv.ledger_account_id);
    const claims = inv.model === "ek_katki" ? poolClaims(await poolHolders(db, inv.id), net.minus(await advancedCosts(db, inv.id))).filter((c) => c.amount.gt(0)) : [];
    const membersShare = claims.reduce((a, c) => a.plus(c.amount), ZERO);
    const cash = await ledgerAccountOfCustody(db, d.cash_custody_account_id);
    const lines: LineInput[] = [];
    if (!net.isZero()) lines.push({ accountId: cash.id, quantity: net, tl: net });
    if (!book.isZero()) lines.push({ accountId: inv.ledger_account_id, quantity: book.negated(), tl: book.negated() });
    if (inv.model === "ek_katki") {
      const delta = (await poolLiability(db, inv)).minus(membersShare);
      if (!delta.isZero()) lines.push({ accountId: inv.pool_account_id!, quantity: delta, tl: delta });
    }
    const rest = lines.reduce((a, l) => a.plus(l.tl), ZERO).negated(); // negatif: fonun kârı (alacak)
    if (!rest.isZero()) lines.push({ accountId: await systemAccountId(db, rest.isNegative() ? "4002" : "5106"), quantity: rest, tl: rest });
    if (lines.length < 2) throw new KafError("tutar", "Satışın defter etkisi yok.");
    await approve(db, actor, "investment_disposal", d.id, d.created_by);
    const e = await postEntry(db, {
      valueDate: d.sale_date, kind: "yatirim_satis", description: `Yatırım satışı: ${inv.name}`, sourceType: "investment_disposal", sourceId: d.id, createdBy: actor.userId,
      lines,
    });
    const at = now();
    for (const c of claims) {
      await db.query(
        "insert into investment_settlements (disposal_id, member_id, amount, value_date, created_at) values ($1, $2, $3, $4, $5)",
        [d.id, c.memberId, toDb(c.amount), d.sale_date, at],
      );
    }
    await db.query(
      "update investment_disposals set status = 'uygulandi', journal_entry_id = $2, decided_at = $3, book_value = $4, gain = $5, members_share = $6 where id = $1",
      [d.id, e.id, at, toDb(book), toDb(rest.negated()), toDb(membersShare)],
    );
    await db.query("update investments set status = 'satildi', closed_at = $2 where id = $1", [inv.id, at]);
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: "yatirim_satildi", entityType: "investment", entityId: inv.id,
      newValue: { disposal_id: d.id, net: toDb(net), book_value: toDb(book), fund_gain: toDb(rest.negated()), members_share: toDb(membersShare), journal_entry_no: e.entryNo },
    });
    for (const c of claims) {
      const u = await one<{ user_id: string }>(db, "select user_id from members where id = $1", [c.memberId]);
      await notify(db, u.user_id, { kind: "ek_katki", title: `Yatırım satıldı: ${inv.name}`, body: `Ek katkı payınız ${formatTl(c.amount)} TL. ${d.sale_date} günü bitince o günün NAV'ıyla KAF birimine dönüşecek.`, email: true });
    }
  });
}

/** Satıştan doğan üye payını valör gününün resmi NAV'ıyla KAF birimine dönüştürür (katkıyla aynı kural). */
export async function unitizeSettlement(db: Db, settlementId: string, userId: string): Promise<{ status: "birime_donustu" } | { status: "bekliyor"; reason: string }> {
  await lockFinance(db);
  const s = await one<{ id: string; member_id: string; amount: string; value_date: string; status: string; pool_account_id: string; name: string; user_id: string }>(
    db,
    `select s.id, s.member_id, s.amount::text, s.value_date, s.status, i.pool_account_id, i.name, m.user_id
       from investment_settlements s join investment_disposals d on d.id = s.disposal_id join investments i on i.id = d.investment_id
       join members m on m.id = s.member_id where s.id = $1 for update of s`,
    [settlementId],
  );
  if (s.status !== "bekliyor") throw new KafError("durum", "Pay zaten birime dönüştü.");
  if (!dayHasEnded(s.value_date)) return { status: "bekliyor", reason: `${s.value_date} günü bitince, o günün resmi NAV'ıyla birime dönüşecek.` };
  await db.query("savepoint nav_dene");
  let snap;
  try {
    snap = await freezeNav(db, s.value_date, userId);
    await db.query("release savepoint nav_dene");
  } catch (e) {
    await db.query("rollback to savepoint nav_dene");
    if (e instanceof KafError) return { status: "bekliyor", reason: e.message };
    throw e;
  }
  const amount = new D(s.amount);
  const { units, remainder } = unitsForContribution(amount, new D(snap.nav), new D(snap.units_outstanding));
  const entry = await postEntry(db, {
    valueDate: s.value_date, kind: "katki", description: `Yatırım satış payı KAF birimine dönüştü: ${s.name}`, sourceType: "investment_settlement", sourceId: s.id, createdBy: userId,
    lines: [
      { accountId: s.pool_account_id, quantity: amount, tl: amount },
      { accountId: await systemAccountId(db, "3001"), quantity: amount.negated(), tl: amount.negated() },
    ],
  });
  const ut = await one<{ id: string }>(
    db,
    `insert into unit_transactions (member_id, effective_date, units_delta, nav_snapshot_id, journal_entry_id, kind, created_at) values ($1, $2, $3, $4, $5, 'ihrac', $6) returning id`,
    [s.member_id, s.value_date, toDb(units), snap.id, entry.id, now()],
  );
  await db.query(
    `insert into unit_lots (member_id, settlement_id, unit_transaction_id, acquired_date, amount_tl, units, nav_snapshot_id, rounding_remainder_tl, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [s.member_id, s.id, ut.id, s.value_date, toDb(amount), toDb(units), snap.id, toDb(remainder.toDecimalPlaces(18, D.ROUND_FLOOR)), now()],
  );
  await db.query("update investment_settlements set status = 'birime_donustu', journal_entry_id = $2 where id = $1", [s.id, entry.id]);
  await audit(db, { actorUserId: userId, actorIp: null, action: "birim_ihrac_edildi", entityType: "investment_settlement", entityId: s.id, newValue: { units: toDb(units), amount: toDb(amount), nav_date: s.value_date } });
  await notify(db, s.user_id, { kind: "birim", title: "Yatırım payınız birime dönüştü", body: `${s.name}: ${formatTl(amount)} TL, ${s.value_date} NAV'ıyla ${units.toDecimalPlaces(6, D.ROUND_FLOOR).toFixed(6)} KAF birimi.` });
  return { status: "birime_donustu" };
}

// ---------------------------------------------------------------- Listeleme

export interface InvestmentListRow {
  id: string;
  name: string;
  investment_type: InvestmentType;
  model: "ortak" | "ek_katki";
  description: string;
  status: string;
  planned_cost: string;
  planned_fund_amount: string;
  call_deadline: string | null;
  created_at: Date;
  created_by_name: string;
  proposal_id: string | null;
  proposal_status: string | null;
  book_value: string;
  pool_liability: string;
  contributions_total: string;
  evidence_file_id: string | null;
  cancel_reason: string | null;
}

export async function listInvestments(actor: Actor): Promise<InvestmentListRow[]> {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    return many<InvestmentListRow>(
      db,
      `select i.id, i.name, i.investment_type, i.model, i.description, i.status, i.planned_cost::text, i.planned_fund_amount::text, i.call_deadline,
              i.created_at, u.full_name as created_by_name, i.proposal_id, p.status as proposal_status, i.evidence_file_id, i.cancel_reason,
              trim_scale(coalesce((select sum(l.tl_amount) from journal_lines l where l.account_id = i.ledger_account_id), 0))::text as book_value,
              trim_scale(coalesce((select -sum(l.tl_amount) from journal_lines l where l.account_id = i.pool_account_id), 0))::text as pool_liability,
              trim_scale(coalesce((select sum(c.amount) from investment_contributions c where c.investment_id = i.id and c.status = 'uygulandi'), 0))::text as contributions_total
         from investments i join users u on u.id = i.created_by left join proposals p on p.id = i.proposal_id
        order by (i.status in ('satildi', 'iptal', 'reddedildi', 'sonucsuz')), i.created_at desc`,
    );
  });
}

/** Bir yatırımın ayrıntıları: katkılar, iadeler, alt havuz payları, alım, değer tespitleri, giderler, satış. */
export async function investmentDetail(actor: Actor, id: string) {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    const inv = await loadInvestment(db, id);
    const contributions = await many<{ id: string; member_name: string; member_id: string; amount: string; value_date: string; status: string; refunded: string; created_by: string; receipt_file_id: string | null; custody_account_id: string }>(
      db,
      `select c.id, u.full_name as member_name, c.member_id, c.amount::text, c.value_date, c.status, c.created_by, c.receipt_file_id, c.custody_account_id,
              coalesce((select sum(r.amount) from investment_refunds r where r.contribution_id = c.id and r.status = 'uygulandi'), 0)::text as refunded
         from investment_contributions c join members m on m.id = c.member_id join users u on u.id = m.user_id
        where c.investment_id = $1 order by c.created_at`,
      [id],
    );
    const refunds = await many<{ id: string; member_name: string; amount: string; value_date: string; status: string; created_by: string }>(
      db,
      `select r.id, u.full_name as member_name, r.amount::text, r.value_date, r.status, r.created_by
         from investment_refunds r join investment_contributions c on c.id = r.contribution_id join members m on m.id = c.member_id join users u on u.id = m.user_id
        where c.investment_id = $1 order by r.created_at`,
      [id],
    );
    const holders = await many<{ member_name: string | null; units: string }>(
      db,
      `select u.full_name as member_name, p.units::text from investment_pool_units p left join members m on m.id = p.member_id left join users u on u.id = m.user_id
        where p.investment_id = $1 order by p.member_id nulls first`,
      [id],
    );
    const totalUnits = holders.reduce((a, h) => a.plus(h.units), ZERO);
    const purchases = await many<{ id: string; cost: string; fund_amount: string; value_date: string; status: string; created_by: string; evidence_file_id: string | null }>(
      db, "select id, cost::text, fund_amount::text, value_date, status, created_by, evidence_file_id from investment_purchases where investment_id = $1 order by created_at", [id],
    );
    const valuations = await many<{ id: string; valuation_date: string; value: string; basis: string; status: string; created_by: string; evidence_file_id: string | null }>(
      db, "select id, valuation_date, value::text, basis, status, created_by, evidence_file_id from investment_valuations where investment_id = $1 order by created_at", [id],
    );
    const expenses = await many<{ id: string; expense_date: string; amount: string; treatment: string; description: string; status: string }>(
      db, "select id, expense_date, amount::text, treatment, description, status from expenses where investment_id = $1 order by created_at", [id],
    );
    const disposals = await many<{ id: string; sale_date: string; proceeds: string; costs: string; status: string; created_by: string; book_value: string | null; gain: string | null; members_share: string | null; evidence_file_id: string | null }>(
      db,
      "select id, sale_date, proceeds::text, costs::text, status, created_by, book_value::text, gain::text, members_share::text, evidence_file_id from investment_disposals where investment_id = $1 order by created_at",
      [id],
    );
    const settlements = await many<{ member_name: string; amount: string; value_date: string; status: string }>(
      db,
      `select u.full_name as member_name, s.amount::text, s.value_date, s.status from investment_settlements s join investment_disposals d on d.id = s.disposal_id
         join members m on m.id = s.member_id join users u on u.id = m.user_id where d.investment_id = $1 order by u.full_name`,
      [id],
    );
    return {
      investment: inv,
      contributions,
      refunds,
      holders: holders.map((h) => ({ ...h, share: totalUnits.isZero() ? "0" : new D(h.units).dividedBy(totalUnits).times(100).toDecimalPlaces(4, D.ROUND_HALF_EVEN).toFixed(4) })),
      purchases,
      valuations,
      expenses,
      disposals,
      settlements,
      advancedCosts: (await advancedCosts(db, id)).toFixed(),
    };
  });
}

