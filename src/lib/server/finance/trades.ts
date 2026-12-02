import { tekKullanici } from "../desktop/mode";
import { z } from "zod";
import { audit } from "../audit";
import { requireStepUp } from "../auth/session";
import { requireActiveMember, requireCapability } from "../authz/roles";
import { now } from "../clock";
import { many, maybeOne, one, withDb, withTx, type Db } from "../db";
import { KafError } from "../errors";
import type { Actor } from "../actor";
import { consentKeys, requireConsentIfDelegate } from "../governance/delegation";
import { isIsoDate, todayIstanbul } from "./dates";
import { storeFile } from "./files";
import { accountMinBalanceFrom, lastFrozenNavDate, ledgerAccountOfCustody, lockFinance, postEntry, systemAccountId, type LineInput } from "./ledger";
import { D, formatTl, parseAmount, toDb, ZERO } from "./money";
import { notifyHolders } from "./deposits";
import { enforceLimit } from "./limits";

export type TradeSide = "alim" | "satim";

interface TradeRow {
  id: string;
  side: TradeSide;
  asset_custody_account_id: string;
  cash_custody_account_id: string;
  quantity: string;
  gross_amount: string;
  fee_amount: string;
  value_date: string;
  created_by: string;
  status: string;
  physical_gold_type_id: string | null;
}

async function accountInfo(db: Db, id: string) {
  return maybeOne<{ id: string; name: string; asset_type: string; input_decimals: number; closed_at: Date | null }>(
    db,
    `select c.id, c.name, c.asset_type, t.input_decimals, c.closed_at from custody_accounts c join asset_types t on t.code = c.asset_type where c.id = $1`,
    [id],
  );
}

/**
 * Altın/döviz alım veya satımını kaydeder. Kayıt deftere hemen yazılmaz: oluşturan dışında bir
 * "işlem doğrulama" yetkilisi onaylayınca yazılır (çift onay). Bankanın işlem dekontu zorunludur.
 */
export async function createTrade(
  actor: Actor,
  raw: {
    side: string;
    assetAccountId: string;
    cashAccountId: string;
    quantity: string;
    grossAmount: string;
    feeAmount?: string;
    valueDate: string;
    note?: string;
    /** Fiziki altın hesabında zorunlu: işlem gören altın türü. */
    physicalTypeId?: string | null;
    evidence: { data: Buffer; originalName: string } | null;
  },
): Promise<string> {
  const side = z.enum(["alim", "satim"], { message: "İşlem yönünü seçin." }).parse(raw.side);
  const assetAccountId = z.string().uuid("Altın/döviz hesabını seçin.").parse(raw.assetAccountId);
  const cashAccountId = z.string().uuid("TL hesabını seçin.").parse(raw.cashAccountId);
  const gross = parseAmount(raw.grossAmount, 2, "İşlem tutarı");
  const fee = raw.feeAmount && raw.feeAmount.trim() !== "" && raw.feeAmount.trim() !== "0" ? parseAmount(raw.feeAmount, 2, "Masraf") : ZERO;
  if (!isIsoDate(raw.valueDate)) throw new KafError("tarih", "İşlem tarihini girin.");
  if (raw.valueDate > todayIstanbul()) throw new KafError("tarih", "İleri tarihli işlem girilemez.");
  const note = z.string().trim().max(1000).optional().parse(raw.note);
  if (!raw.evidence) throw new KafError("belge", "Bankanın işlem dekontunu veya ekran görüntüsünü ekleyin.");
  return withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    await requireStepUp(db, actor);
    const asset = await accountInfo(db, assetAccountId);
    const cash = await accountInfo(db, cashAccountId);
    if (!asset || asset.closed_at || asset.asset_type === "TRY") throw new KafError("hesap", "Açık bir altın veya döviz hesabı seçin.");
    if (!cash || cash.closed_at || cash.asset_type !== "TRY") throw new KafError("hesap", "Açık bir TL hesabı seçin.");
    let physicalTypeId: string | null = null;
    let decimals = asset.input_decimals;
    if (asset.asset_type === "XAU_FIZIKI") {
      physicalTypeId = z.string().uuid("Fiziki altın türünü seçin.").parse(raw.physicalTypeId ?? "");
      const pt = await maybeOne<{ input_decimals: number }>(db, "select input_decimals from physical_gold_types where id = $1 and closed_at is null", [physicalTypeId]);
      if (!pt) throw new KafError("tur", "Geçerli bir fiziki altın türü seçin.");
      decimals = pt.input_decimals;
    } else if (raw.physicalTypeId) {
      throw new KafError("tur", "Altın türü yalnızca fiziki altın hesabında seçilir.");
    }
    const quantity = parseAmount(raw.quantity, decimals, "Miktar");
    await enforceLimit(db, "alim_satim", gross);
    const last = await lastFrozenNavDate(db);
    if (last && raw.valueDate <= last) {
      throw new KafError("nav_kesin", `${last} tarihine kadar NAV kesinleşti. İşlem tarihi bu tarihten sonra olmalı.`);
    }
    const fileId = await storeFile(db, actor.userId, { ...raw.evidence!, purpose: "islem_belgesi" });
    const t = await one<{ id: string }>(
      db,
      `insert into trades (side, asset_custody_account_id, cash_custody_account_id, quantity, gross_amount, fee_amount, value_date, note, evidence_file_id, created_by, created_at, physical_gold_type_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning id`,
      [side, asset.id, cash.id, toDb(quantity), toDb(gross), toDb(fee), raw.valueDate, note || null, fileId, actor.userId, now(), physicalTypeId],
    );
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: "alim_satim_girildi", entityType: "trade", entityId: t.id,
      newValue: { side, asset_account: asset.name, cash_account: cash.name, quantity: toDb(quantity), gross: toDb(gross), fee: toDb(fee), value_date: raw.valueDate, evidence_file_id: fileId },
    });
    await notifyHolders(db, "islem_dogrulama", {
      kind: "alim_satim",
      title: side === "alim" ? "Onay bekleyen alım" : "Onay bekleyen satım",
      body: `${asset.name}: ${quantity.toFixed()} ${asset.asset_type}, ${formatTl(gross)} TL. İkinci onay gerekiyor.`,
    }, actor.userId);
    return t.id;
  });
}

/** Kayıttan defter satırlarını üretir. Alımda TL hesabından masraf dahil tutar çıkar; satımda masraf düşülmüş tutar girer. */
export function tradeLines(
  side: TradeSide,
  ids: { asset: string; cash: string; fee: string },
  quantity: InstanceType<typeof D>,
  gross: InstanceType<typeof D>,
  fee: InstanceType<typeof D>,
): LineInput[] {
  const price = gross.div(quantity).toDecimalPlaces(18, D.ROUND_HALF_EVEN); // bilgi amaçlı birim fiyat
  const lines: LineInput[] =
    side === "alim"
      ? [
          { accountId: ids.asset, quantity, tl: gross, price },
          { accountId: ids.cash, quantity: gross.plus(fee).negated(), tl: gross.plus(fee).negated() },
        ]
      : [
          { accountId: ids.asset, quantity: quantity.negated(), tl: gross.negated(), price },
          { accountId: ids.cash, quantity: gross.minus(fee), tl: gross.minus(fee) },
        ];
  if (!fee.isZero()) lines.push({ accountId: ids.fee, quantity: fee, tl: fee });
  return lines;
}

/**
 * İkinci yetkilinin onayı: bakiye yeterliyse deftere yazar. Veritabanı da onay kaydı olmadan
 * "uygulandi" durumuna geçişi reddeder.
 */
export async function approveTrade(actor: Actor, tradeId: string): Promise<void> {
  await withTx(async (db) => {
    await requireCapability(db, actor, "islem_dogrulama");
    await requireStepUp(db, actor);
    await lockFinance(db);
    const t = await maybeOne<TradeRow>(
      db,
      `select id, side, asset_custody_account_id, cash_custody_account_id, quantity::text, gross_amount::text, fee_amount::text, value_date, created_by, status,
              physical_gold_type_id from trades where id = $1 for update`,
      [tradeId],
    );
    if (!t || t.status !== "onay_bekliyor") throw new KafError("bulunamadi", "Onay bekleyen işlem bulunamadı.");
    if ((t.created_by === actor.userId) && !(await tekKullanici(db))) throw new KafError("kendi_islemi", "Kendi girdiğiniz işlemi onaylayamazsınız.");
    const quantity = new D(t.quantity);
    const gross = new D(t.gross_amount);
    const fee = new D(t.fee_amount);
    await enforceLimit(db, "alim_satim", gross);
    const asset = await ledgerAccountOfCustody(db, t.asset_custody_account_id, t.physical_gold_type_id);
    const cash = await ledgerAccountOfCustody(db, t.cash_custody_account_id);
    // Hesap hiçbir gün eksiye düşemez: işlem tarihinden bugüne en düşük bakiye yeterli olmalı.
    if (t.side === "alim") {
      const need = gross.plus(fee);
      const min = await accountMinBalanceFrom(db, cash.id, t.value_date);
      if (min.lt(need)) throw new KafError("bakiye", `TL hesabında yeterli bakiye yok (gereken ${formatTl(need)} TL, kullanılabilir ${formatTl(min)} TL).`);
    } else {
      const min = await accountMinBalanceFrom(db, asset.id, t.value_date);
      if (min.lt(quantity)) throw new KafError("bakiye", `Hesapta satılacak kadar varlık yok (gereken ${quantity.toFixed()}, mevcut ${min.toFixed()}).`);
      if (gross.lt(fee)) throw new KafError("tutar", "Masraf işlem tutarından büyük olamaz.");
    }
    await requireConsentIfDelegate(db, actor, consentKeys.approval("trade", t.id));
    await db.query(
      "insert into approvals (subject_type, subject_id, subject_created_by, approver_id, decision, decided_at) values ('trade', $1, $2, $3, 'onay', $4)",
      [t.id, t.created_by, actor.userId, now()],
    );
    const entry = await postEntry(db, {
      valueDate: t.value_date,
      kind: t.side,
      description: t.side === "alim" ? "Varlık alımı" : "Varlık satımı",
      sourceType: "trade",
      sourceId: t.id,
      createdBy: actor.userId,
      lines: tradeLines(t.side, { asset: asset.id, cash: cash.id, fee: await systemAccountId(db, "5001") }, quantity, gross, fee),
    });
    await db.query("update trades set status = 'uygulandi', journal_entry_id = $2, decided_at = $3 where id = $1", [t.id, entry.id, now()]);
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: "alim_satim_onaylandi", entityType: "trade", entityId: t.id,
      oldValue: { status: "onay_bekliyor" }, newValue: { status: "uygulandi", journal_entry_no: entry.entryNo },
    });
  });
}

export async function rejectTrade(actor: Actor, tradeId: string, rawReason: string): Promise<void> {
  const reason = z.string().trim().min(3, "Ret gerekçesi yazın.").max(500).parse(rawReason);
  await withTx(async (db) => {
    await requireCapability(db, actor, "islem_dogrulama");
    const t = await maybeOne<{ id: string; created_by: string }>(db, "select id, created_by from trades where id = $1 and status = 'onay_bekliyor' for update", [tradeId]);
    if (!t) throw new KafError("bulunamadi", "Onay bekleyen işlem bulunamadı.");
    if ((t.created_by === actor.userId) && !(await tekKullanici(db))) throw new KafError("kendi_islemi", "Kendi işleminizi reddedemezsiniz; iptal edebilirsiniz.");
    await db.query(
      "insert into approvals (subject_type, subject_id, subject_created_by, approver_id, decision, reason, decided_at) values ('trade', $1, $2, $3, 'red', $4, $5)",
      [t.id, t.created_by, actor.userId, reason, now()],
    );
    await db.query("update trades set status = 'reddedildi', decided_at = $2 where id = $1", [t.id, now()]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "alim_satim_reddedildi", entityType: "trade", entityId: t.id, oldValue: { status: "onay_bekliyor" }, newValue: { status: "reddedildi" }, reason });
  });
}

/** Oluşturan kişi, onaylanmadan önce kendi kaydını iptal edebilir (kayıt silinmez). */
export async function cancelTrade(actor: Actor, tradeId: string): Promise<void> {
  await withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    const t = await maybeOne<{ id: string; created_by: string }>(db, "select id, created_by from trades where id = $1 and status = 'onay_bekliyor' for update", [tradeId]);
    if (!t) throw new KafError("bulunamadi", "Onay bekleyen işlem bulunamadı.");
    if (t.created_by !== actor.userId) throw new KafError("yetki", "Yalnızca işlemi giren kişi iptal edebilir.");
    await db.query("update trades set status = 'iptal', decided_at = $2 where id = $1", [t.id, now()]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "alim_satim_iptal", entityType: "trade", entityId: t.id, oldValue: { status: "onay_bekliyor" }, newValue: { status: "iptal" } });
  });
}

export interface TradeListRow {
  id: string;
  side: TradeSide;
  asset_account: string;
  asset_type: string;
  cash_account: string;
  quantity: string;
  gross_amount: string;
  fee_amount: string;
  value_date: string;
  note: string | null;
  evidence_file_id: string | null;
  status: string;
  created_by: string;
  created_by_name: string;
  created_at: Date;
  decided_by_name: string | null;
  decision_reason: string | null;
  physical_type_name: string | null;
  physical_unit: string | null;
}

/** Bütün üyeler alım-satımları görür (şeffaflık). */
export async function listTrades(actor: Actor): Promise<TradeListRow[]> {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    return many<TradeListRow>(
      db,
      `select t.id, t.side, a.name as asset_account, a.asset_type, c.name as cash_account, t.quantity::text, t.gross_amount::text, t.fee_amount::text,
              t.value_date, t.note, t.evidence_file_id, t.status, t.created_by, u.full_name as created_by_name, t.created_at,
              du.full_name as decided_by_name, ap.reason as decision_reason, pt.name as physical_type_name, pt.unit as physical_unit
         from trades t join custody_accounts a on a.id = t.asset_custody_account_id join custody_accounts c on c.id = t.cash_custody_account_id
         join users u on u.id = t.created_by left join physical_gold_types pt on pt.id = t.physical_gold_type_id
         left join approvals ap on ap.subject_type = 'trade' and ap.subject_id = t.id
         left join users du on du.id = ap.approver_id
        order by t.created_at desc limit 300`,
    );
  });
}
