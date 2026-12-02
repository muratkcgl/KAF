import { tekKullanici } from "../desktop/mode";
import { z } from "zod";
import { audit } from "../audit";
import { requireActiveMember, requireCapability } from "../authz/roles";
import { now } from "../clock";
import { many, maybeOne, one, withDb, withTx, type Db } from "../db";
import { KafError } from "../errors";
import type { Actor } from "../actor";
import { consentKeys, requireConsentIfDelegate } from "../governance/delegation";
import { addDays, istanbulDate, isIsoDate, isWeekend, todayIstanbul } from "./dates";
import { storeFile } from "./files";
import { lockFinance } from "./ledger";
import { D, parseAmount, toDb, type Dec } from "./money";

export const PRICED_ASSETS = ["USD", "EUR", "XAU_BANKA", "XAU_YATIRIM", "XAU_HAS"] as const;

/** "2026-12-01T17:45" biçimindeki İstanbul saatini ana çevirir. */
export function parseIstanbulDateTime(s: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s)) throw new KafError("tarih", "Fiyatın tarih ve saatini girin.");
  const d = new Date(`${s}:00+03:00`);
  if (Number.isNaN(d.getTime())) throw new KafError("tarih", "Tarih geçersiz.");
  return d;
}

/**
 * Bankanın alış fiyatını (değerleme fiyatı) girer. Kaynak/gerekçe ve belge (ekran görüntüsü)
 * zorunludur. Fiyat, girenden farklı bir yetkili onaylayana kadar değerlemede kullanılmaz.
 */
export async function enterValuationPrice(
  actor: Actor,
  raw: { assetType: string; value: string; validAt: string; reason: string; evidence: { data: Buffer; originalName: string } | null },
): Promise<string> {
  const assetType = z.enum(PRICED_ASSETS).parse(raw.assetType);
  const value = parseAmount(raw.value, 6, "Fiyat");
  const validAt = parseIstanbulDateTime(raw.validAt);
  if (validAt.getTime() > now().getTime() + 5 * 60_000) throw new KafError("tarih", "Gelecek zamanlı fiyat girilemez.");
  const reason = z.string().trim().min(3, "Fiyatın kaynağını ve gerekçesini yazın.").max(500).parse(raw.reason);
  return withTx(async (db) => {
    await requireCapability(db, actor, "manuel_fiyat_girisi");
    // Masaüstünde ekran görüntüsü isteğe bağlı (kaynak notu zorunlu); çok kullanıcılı biçimde zorunlu.
    if (!raw.evidence && !(await tekKullanici(db))) throw new KafError("belge", "Fiyatın görüldüğü ekranın görüntüsünü veya belgesini ekleyin.");
    const fileId = raw.evidence ? await storeFile(db, actor.userId, { ...raw.evidence, purpose: "fiyat_belgesi" }) : null;
    const priceDate = istanbulDate(validAt);
    const prev = await maybeOne<{ id: string; value: string }>(
      db,
      `select id, value from prices where asset_type = $1 and price_kind = 'degerleme_alis' and price_date = $2 and status = 'onaylandi'
        order by valid_at desc limit 1`,
      [assetType, priceDate],
    );
    const p = await one<{ id: string }>(
      db,
      `insert into prices (asset_type, price_kind, value, valid_at, price_date, source_id, entered_by, entered_at, reason, evidence_file_id, supersedes_id, status)
       values ($1, 'degerleme_alis', $2, $3, $4, 'banka_ekrani', $5, $6, $7, $8, $9, 'onay_bekliyor') returning id`,
      [assetType, toDb(value), validAt, priceDate, actor.userId, now(), reason, fileId, prev?.id ?? null],
    );
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: "fiyat_girildi", entityType: "price", entityId: p.id,
      oldValue: prev ? { price_id: prev.id, value: prev.value } : undefined,
      newValue: { asset_type: assetType, value: toDb(value), valid_at: validAt.toISOString(), evidence_file_id: fileId },
      reason,
    });
    return p.id;
  });
}

export async function decidePrice(actor: Actor, priceId: string, decision: "onay" | "red", rawReason?: string): Promise<void> {
  const reason = decision === "red" ? z.string().trim().min(3, "Ret gerekçesi yazın.").max(500).parse(rawReason ?? "") : null;
  await withTx(async (db) => {
    await requireCapability(db, actor, "islem_dogrulama");
    await lockFinance(db);
    const p = await maybeOne<{ id: string; entered_by: string; asset_type: string; value: string; price_date: string }>(
      db,
      "select id, entered_by, asset_type, value::text, price_date from prices where id = $1 and status = 'onay_bekliyor' for update",
      [priceId],
    );
    if (!p) throw new KafError("bulunamadi", "Onay bekleyen fiyat bulunamadı.");
    if ((p.entered_by === actor.userId) && !(await tekKullanici(db))) throw new KafError("kendi_islemi", "Kendi girdiğiniz fiyatı onaylayamazsınız.");
    if (decision === "onay") await requireConsentIfDelegate(db, actor, consentKeys.approval("price", p.id));
    await db.query(
      "insert into approvals (subject_type, subject_id, subject_created_by, approver_id, decision, reason, decided_at) values ('price', $1, $2, $3, $4, $5, $6)",
      [p.id, p.entered_by, actor.userId, decision, reason, now()],
    );
    await db.query("update prices set status = $2, decided_at = $3 where id = $1", [p.id, decision === "onay" ? "onaylandi" : "reddedildi", now()]);
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: decision === "onay" ? "fiyat_onaylandi" : "fiyat_reddedildi",
      entityType: "price", entityId: p.id, newValue: { asset_type: p.asset_type, value: p.value, price_date: p.price_date }, reason,
    });
  });
}

/** TCMB gibi otomatik kaynaktan gelen gösterge fiyat. Değerlemede kullanılmaz, yalnızca karşılaştırma içindir. */
export async function recordIndicativePrice(db: Db, assetType: string, value: Dec, validAt: Date): Promise<void> {
  await db.query(
    `insert into prices (asset_type, price_kind, value, valid_at, price_date, source_id, entered_at, status, decided_at)
     values ($1, 'gosterge', $2, $3, $4, 'tcmb', $5, 'onaylandi', $5)`,
    [assetType, toDb(value), validAt, istanbulDate(validAt), now()],
  );
}

async function isTradingDay(db: Db, iso: string): Promise<boolean> {
  if (isWeekend(iso)) return false;
  return (await maybeOne(db, "select 1 from market_holidays where day = $1", [iso])) === null;
}

/** Karar 3: hafta sonu ve tatilde son işlem gününün kapanış fiyatı "o günün fiyatı" sayılır. */
export async function pricingDayFor(db: Db, iso: string): Promise<string> {
  let d = iso;
  for (let i = 0; i < 30; i++) {
    if (await isTradingDay(db, d)) return d;
    d = addDays(d, -1);
  }
  throw new KafError("tatil", "30 günden uzun kesintisiz tatil tanımlı; fiyat günü bulunamadı.");
}

export interface ValuationPrice {
  priceId: string;
  value: Dec;
  priceDate: string;
}

/** Değerleme fiyatı: o fiyat gününün onaylanmış son banka alış fiyatı. Yoksa null (tahmin yapılmaz). */
export async function valuationPriceFor(db: Db, assetType: string, iso: string): Promise<ValuationPrice | null> {
  if (assetType === "TRY") return { priceId: "", value: new D(1), priceDate: iso };
  const day = await pricingDayFor(db, iso);
  const p = await maybeOne<{ id: string; value: string }>(
    db,
    `select id, value::text from prices where asset_type = $1 and price_kind = 'degerleme_alis' and status = 'onaylandi' and price_date = $2
      order by valid_at desc, entered_at desc limit 1`,
    [assetType, day],
  );
  return p ? { priceId: p.id, value: new D(p.value), priceDate: day } : null;
}

export interface PriceRow {
  id: string;
  asset_type: string;
  price_kind: string;
  value: string;
  valid_at: Date;
  price_date: string;
  source_id: string;
  entered_by_name: string | null;
  reason: string | null;
  status: string;
  evidence_file_id: string | null;
  approver_name: string | null;
  supersedes_id: string | null;
}

export async function listPrices(actor: Actor, limit = 100): Promise<PriceRow[]> {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    return many<PriceRow>(
      db,
      `select p.id, p.asset_type, p.price_kind, p.value::text, p.valid_at, p.price_date, p.source_id, u.full_name as entered_by_name,
              p.reason, p.status, p.evidence_file_id, p.supersedes_id,
              (select u2.full_name from approvals a join users u2 on u2.id = a.approver_id
                where a.subject_type = 'price' and a.subject_id = p.id limit 1) as approver_name
         from prices p left join users u on u.id = p.entered_by
        order by p.entered_at desc limit $1`,
      [limit],
    );
  });
}

export interface PriceStatus {
  asset_type: string;
  latest: { value: string; price_date: string; valid_at: Date } | null;
  stale: boolean;
}

/** Her varlık için son onaylı değerleme fiyatı ve eskime durumu (son işlem gününe ait fiyat yoksa eski). */
export async function priceStatuses(actor: Actor): Promise<{ pricingDay: string; rows: PriceStatus[] }> {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    const pricingDay = await pricingDayFor(db, todayIstanbul());
    const rows: PriceStatus[] = [];
    for (const a of PRICED_ASSETS) {
      const p = await maybeOne<{ value: string; price_date: string; valid_at: Date }>(
        db,
        `select value::text, price_date, valid_at from prices where asset_type = $1 and price_kind = 'degerleme_alis' and status = 'onaylandi'
          order by price_date desc, valid_at desc limit 1`,
        [a],
      );
      rows.push({ asset_type: a, latest: p, stale: !p || p.price_date < pricingDay });
    }
    return { pricingDay, rows };
  });
}

export async function addMarketHoliday(actor: Actor, day: string, description: string): Promise<void> {
  if (!isIsoDate(day)) throw new KafError("tarih", "Tarih geçersiz.");
  const desc = z.string().trim().min(2, "Açıklama yazın.").max(200).parse(description);
  await withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    await lockFinance(db);
    const last = await maybeOne<{ d: string | null }>(db, "select max(nav_date) as d from nav_snapshots");
    if (last?.d && day <= last.d) throw new KafError("nav_kesin", "NAV'ı kesinleşmiş bir güne tatil eklenemez.");
    await db.query("insert into market_holidays (day, description, created_by) values ($1, $2, $3) on conflict do nothing", [day, desc, actor.userId]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "tatil_eklendi", entityType: "market_holiday", entityId: day, newValue: { description: desc } });
  });
}

export async function listMarketHolidays(): Promise<{ day: string; description: string }[]> {
  return withDb((db) => many(db, "select day, description from market_holidays order by day desc limit 60"));
}
