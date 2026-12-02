import { tekKullanici } from "../desktop/mode";
import { z } from "zod";
import { audit } from "../audit";
import { requireStepUp } from "../auth/session";
import { hasCapability, loadAuthority, requireActiveMember, requireCapability } from "../authz/roles";
import { now } from "../clock";
import { many, maybeOne, one, withDb, withTx, type Db } from "../db";
import { KafError, YetkiHatasi } from "../errors";
import type { Actor } from "../actor";
import { consentKeys, requireConsentIfDelegate } from "../governance/delegation";
import { addDays, isIsoDate, todayIstanbul } from "./dates";
import { lastFrozenNavDate, ledgerAccountOfCustody, lockFinance, postEntry, systemAccountId, type LineInput } from "./ledger";
import { D, ZERO, parseAmount, toDb, type Dec } from "./money";
import { valuationPriceFor } from "./prices";

// ---------------------------------------------------------------- Türler

export interface PhysicalTypeRow {
  id: string;
  name: string;
  unit: "adet" | "gram";
  pure_gram_per_unit: string;
  input_decimals: number;
  note: string | null;
  closed_at: Date | null;
  current_rate: string | null;
  current_rate_from: string | null;
  pending_rates: number;
}

/** Ana yönetici yeni bir fiziki altın türü tanımlar (Karar 10: türler ve oranlar yönetici tarafından girilir). */
export async function createPhysicalType(
  actor: Actor,
  raw: { name: string; unit: string; pureGramPerUnit: string; note?: string },
): Promise<string> {
  const name = z.string().trim().min(2, "Tür adı en az 2 karakter.").max(80).parse(raw.name);
  const unit = z.enum(["adet", "gram"], { message: "Birim seçin." }).parse(raw.unit);
  const pure = parseAmount(raw.pureGramPerUnit, 6, "Saf altın karşılığı");
  if (unit === "gram" && pure.gt(1)) throw new KafError("tutar", "Gram cinsinden türde 1 gramdaki saf altın 1 gramdan fazla olamaz (ör. 22 ayar için 0,916).");
  const note = z.string().trim().max(500).optional().parse(raw.note);
  return withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    await requireStepUp(db, actor);
    if (await maybeOne(db, "select 1 from physical_gold_types where lower(name) = lower($1)", [name])) throw new KafError("ayni_ad", "Bu adla bir tür zaten var.");
    const r = await one<{ id: string }>(
      db,
      `insert into physical_gold_types (name, unit, pure_gram_per_unit, input_decimals, note, created_by) values ($1, $2, $3, $4, $5, $6) returning id`,
      [name, unit, toDb(pure), unit === "adet" ? 0 : 3, note || null, actor.userId],
    );
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: "fiziki_altin_turu_eklendi", entityType: "physical_gold_type", entityId: r.id,
      newValue: { name, unit, pure_gram_per_unit: toDb(pure) },
    });
    return r.id;
  });
}

export async function listPhysicalTypes(actor: Actor): Promise<PhysicalTypeRow[]> {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    const today = todayIstanbul();
    return many<PhysicalTypeRow>(
      db,
      `select t.id, t.name, t.unit, t.pure_gram_per_unit::text, t.input_decimals, t.note, t.closed_at,
              r.rate::text as current_rate, r.effective_date as current_rate_from,
              (select count(*)::int from physical_gold_rates p where p.type_id = t.id and p.status = 'onay_bekliyor') as pending_rates
         from physical_gold_types t
         left join lateral (select rate, effective_date from physical_gold_rates where type_id = t.id and status = 'onaylandi' and effective_date <= $1
                             order by effective_date desc, entered_at desc limit 1) r on true
        order by t.closed_at nulls first, t.name`,
      [today],
    );
  });
}

// ---------------------------------------------------------------- Kesinti oranları

/** Oran yüzde olarak girilir (ör. "2,5" = %2,5). Başka bir yetkili onaylayınca geçerli olur. */
export async function enterPhysicalRate(actor: Actor, raw: { typeId: string; ratePercent: string; effectiveDate: string; reason: string }): Promise<string> {
  const typeId = z.string().uuid("Tür seçin.").parse(raw.typeId);
  const s = raw.ratePercent.trim().replace(",", ".");
  if (!/^\d{1,2}(\.\d{1,4})?$/.test(s)) throw new KafError("tutar", "Kesinti oranı 0 ile 99,9999 arasında bir yüzde olmalı (ör. 2,5).");
  const rate = new D(s).div(100);
  if (!isIsoDate(raw.effectiveDate)) throw new KafError("tarih", "Geçerlilik tarihini girin.");
  if (raw.effectiveDate > todayIstanbul()) throw new KafError("tarih", "Gelecek tarihli oran girilemez.");
  const reason = z.string().trim().min(3, "Gerekçe yazın.").max(500).parse(raw.reason);
  return withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    const last = await lastFrozenNavDate(db);
    if (last && raw.effectiveDate <= last) throw new KafError("nav_kesin", `${last} tarihine kadar NAV kesinleşti. Oranın geçerlilik tarihi bundan sonra olmalı.`);
    const t = await maybeOne<{ name: string }>(db, "select name from physical_gold_types where id = $1 and closed_at is null", [typeId]);
    if (!t) throw new KafError("bulunamadi", "Tür bulunamadı.");
    const r = await one<{ id: string }>(
      db,
      "insert into physical_gold_rates (type_id, rate, effective_date, reason, entered_by, entered_at) values ($1, $2, $3, $4, $5, $6) returning id",
      [typeId, toDb(rate), raw.effectiveDate, reason, actor.userId, now()],
    );
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: "kesinti_orani_girildi", entityType: "physical_gold_rate", entityId: r.id,
      newValue: { type: t.name, rate: toDb(rate), effective_date: raw.effectiveDate }, reason,
    });
    return r.id;
  });
}

export async function decidePhysicalRate(actor: Actor, rateId: string, decision: "onay" | "red", rawReason?: string): Promise<void> {
  const reason = decision === "red" ? z.string().trim().min(3, "Ret gerekçesi yazın.").max(500).parse(rawReason ?? "") : null;
  await withTx(async (db) => {
    await requireCapability(db, actor, "islem_dogrulama");
    await lockFinance(db);
    const r = await maybeOne<{ id: string; entered_by: string; rate: string; effective_date: string }>(
      db,
      "select id, entered_by, rate::text, effective_date from physical_gold_rates where id = $1 and status = 'onay_bekliyor' for update",
      [rateId],
    );
    if (!r) throw new KafError("bulunamadi", "Onay bekleyen oran bulunamadı.");
    if ((r.entered_by === actor.userId) && !(await tekKullanici(db))) throw new KafError("kendi_islemi", "Kendi girdiğiniz oranı onaylayamazsınız.");
    if (decision === "onay") {
      const last = await lastFrozenNavDate(db);
      if (last && r.effective_date <= last) throw new KafError("nav_kesin", "Bu oranın geçerlilik tarihine NAV kesinleşmiş; oran yeniden girilmeli.");
    }
    if (decision === "onay") await requireConsentIfDelegate(db, actor, consentKeys.approval("physical_rate", r.id));
    await db.query(
      "insert into approvals (subject_type, subject_id, subject_created_by, approver_id, decision, reason, decided_at) values ('physical_rate', $1, $2, $3, $4, $5, $6)",
      [r.id, r.entered_by, actor.userId, decision, reason, now()],
    );
    await db.query("update physical_gold_rates set status = $2, decided_at = $3 where id = $1", [r.id, decision === "onay" ? "onaylandi" : "reddedildi", now()]);
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: decision === "onay" ? "kesinti_orani_onaylandi" : "kesinti_orani_reddedildi",
      entityType: "physical_gold_rate", entityId: r.id, newValue: { rate: r.rate, effective_date: r.effective_date }, reason,
    });
  });
}

export async function listPendingRates(actor: Actor) {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    return many<{ id: string; type_name: string; rate: string; effective_date: string; reason: string; entered_by: string; entered_by_name: string; entered_at: Date }>(
      db,
      `select r.id, t.name as type_name, r.rate::text, r.effective_date, r.reason, r.entered_by, u.full_name as entered_by_name, r.entered_at
         from physical_gold_rates r join physical_gold_types t on t.id = r.type_id join users u on u.id = r.entered_by
        where r.status = 'onay_bekliyor' order by r.entered_at`,
    );
  });
}

// ---------------------------------------------------------------- Değerleme

/**
 * Fiziki altının bir birimindeki (1 adet / 1 gram) değer:
 * saf altın karşılığı × has altın gram alış fiyatı × (1 − tür kesinti oranı).
 * Has altın fiyatı veya onaylı oran yoksa null (tahmin yapılmaz).
 */
export async function physicalUnitPrice(db: Db, typeId: string, date: string): Promise<{ value: Dec; hasPriceId: string; rate: Dec } | { missing: string }> {
  const t = await one<{ pure: string; name: string }>(db, "select pure_gram_per_unit::text as pure, name from physical_gold_types where id = $1", [typeId]);
  const has = await valuationPriceFor(db, "XAU_HAS", date);
  if (!has) return { missing: "XAU_HAS" };
  const r = await maybeOne<{ rate: string }>(
    db,
    `select rate::text from physical_gold_rates where type_id = $1 and status = 'onaylandi' and effective_date <= $2
      order by effective_date desc, entered_at desc limit 1`,
    [typeId, date],
  );
  if (!r) return { missing: `Kesinti oranı: ${t.name}` };
  const rate = new D(r.rate);
  const value = new D(t.pure).times(has.value).times(new D(1).minus(rate)).toDecimalPlaces(18, D.ROUND_HALF_EVEN);
  return { value, hasPriceId: has.priceId, rate };
}

// ---------------------------------------------------------------- Sayım

async function physicalBalances(db: Db, custodyAccountId: string, upTo: string) {
  return many<{ type_id: string; name: string; q: string }>(
    db,
    `select la.physical_gold_type_id as type_id, t.name, coalesce(sum(l.quantity) filter (where e.value_date <= $2), 0)::text as q
       from ledger_accounts la join physical_gold_types t on t.id = la.physical_gold_type_id
       left join journal_lines l on l.account_id = la.id left join journal_entries e on e.id = l.entry_id
      where la.custody_account_id = $1 group by la.physical_gold_type_id, t.name order by t.name`,
    [custodyAccountId, upTo],
  );
}

/**
 * Fiziki sayım girişi. Sistem miktarı sunucuda defterden hesaplanır; fark varsa açıklama zorunludur.
 * Sayan: ana yönetici veya fiziki sayım yetkilisi. Onaylayan başka bir fiziki sayım yetkilisi olmalı.
 */
export async function createPhysicalCount(
  actor: Actor,
  raw: { custodyAccountId: string; countDate: string; note?: string; lines: { typeId: string; counted: string; explanation?: string }[] },
): Promise<string> {
  const custodyAccountId = z.string().uuid("Hesap seçin.").parse(raw.custodyAccountId);
  if (!isIsoDate(raw.countDate) || raw.countDate > todayIstanbul()) throw new KafError("tarih", "Sayım tarihi bugün veya geçmiş bir gün olmalı.");
  const note = z.string().trim().max(1000).optional().parse(raw.note);
  return withTx(async (db) => {
    const a = await loadAuthority(db, actor.memberId);
    if (!hasCapability(a, "fon_yonetimi") && !hasCapability(a, "fiziki_sayim_onayi")) throw new YetkiHatasi();
    await lockFinance(db);
    const acc = await maybeOne(db, "select 1 from custody_accounts where id = $1 and asset_type = 'XAU_FIZIKI' and closed_at is null", [custodyAccountId]);
    if (!acc) throw new KafError("hesap", "Açık bir fiziki altın hesabı seçin.");
    const balances = await physicalBalances(db, custodyAccountId, raw.countDate);
    const input = new Map(raw.lines.map((l) => [l.typeId, l]));
    const types = await many<{ id: string; name: string; input_decimals: number }>(db, "select id, name, input_decimals from physical_gold_types");
    const typeMap = new Map(types.map((t) => [t.id, t]));
    for (const id of input.keys()) if (!typeMap.has(id)) throw new KafError("tur", "Geçersiz altın türü.");
    const lines: { typeId: string; system: Dec; counted: Dec; explanation: string | null }[] = [];
    const ids = new Set([...balances.map((b) => b.type_id), ...input.keys()]);
    for (const typeId of ids) {
      const t = typeMap.get(typeId)!;
      const system = new D(balances.find((b) => b.type_id === typeId)?.q ?? "0");
      const l = input.get(typeId);
      if (!l || l.counted.trim() === "") throw new KafError("eksik", `${t.name} için sayılan miktarı girin (yoksa 0).`);
      const c = l.counted.trim().replace(",", ".");
      if (!/^\d{1,12}(\.\d+)?$/.test(c) || (c.split(".")[1] ?? "").length > t.input_decimals) {
        throw new KafError("tutar", `${t.name}: miktar en fazla ${t.input_decimals} ondalık içerebilir.`);
      }
      const counted = new D(c);
      const explanation = l.explanation?.trim() || null;
      if (!counted.eq(system) && (!explanation || explanation.length < 3)) throw new KafError("aciklama", `${t.name}: sistemdeki miktarla fark var; açıklama zorunlu.`);
      lines.push({ typeId, system, counted, explanation });
    }
    if (lines.length === 0) throw new KafError("eksik", "Sayılacak tür yok. En az bir tür ekleyin.");
    const r = await one<{ id: string }>(
      db,
      "insert into physical_counts (custody_account_id, count_date, note, counted_by, counted_at) values ($1, $2, $3, $4, $5) returning id",
      [custodyAccountId, raw.countDate, note || null, actor.userId, now()],
    );
    for (const l of lines) {
      await db.query(
        "insert into physical_count_lines (count_id, type_id, system_quantity, counted_quantity, explanation) values ($1, $2, $3, $4, $5)",
        [r.id, l.typeId, toDb(l.system), toDb(l.counted), l.explanation],
      );
    }
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: "fiziki_sayim_girildi", entityType: "physical_count", entityId: r.id,
      newValue: { count_date: raw.countDate, lines: lines.map((l) => ({ type_id: l.typeId, system: toDb(l.system), counted: toDb(l.counted) })) },
    });
    return r.id;
  });
}

/**
 * Sayımın ikinci onayı. Sayımdan sonra o güne kadar hareket yazıldıysa sayım geçersizdir. Fark varsa
 * sayım tarihli "sayım farkı" kaydı yazılır (miktar farkı × o günün birim değeri; karşılığı 5901).
 */
export async function decidePhysicalCount(actor: Actor, countId: string, decision: "onay" | "red", rawReason?: string): Promise<void> {
  const reason = decision === "red" ? z.string().trim().min(3, "Ret gerekçesi yazın.").max(500).parse(rawReason ?? "") : null;
  await withTx(async (db) => {
    await requireCapability(db, actor, "fiziki_sayim_onayi");
    if (decision === "onay") await requireStepUp(db, actor);
    await lockFinance(db);
    const c = await maybeOne<{ id: string; custody_account_id: string; count_date: string; counted_by: string }>(
      db,
      "select id, custody_account_id, count_date, counted_by from physical_counts where id = $1 and status = 'onay_bekliyor' for update",
      [countId],
    );
    if (!c) throw new KafError("bulunamadi", "Onay bekleyen sayım bulunamadı.");
    if ((c.counted_by === actor.userId) && !(await tekKullanici(db))) throw new KafError("kendi_islemi", "Kendi saydığınız sayımı onaylayamazsınız; ikinci kişi onaylamalı.");
    let entryId: string | null = null;
    if (decision === "onay") {
      const lines = await many<{ type_id: string; name: string; system_quantity: string; counted_quantity: string }>(
        db,
        `select l.type_id, t.name, l.system_quantity::text, l.counted_quantity::text from physical_count_lines l
           join physical_gold_types t on t.id = l.type_id where l.count_id = $1`,
        [c.id],
      );
      const now_ = await physicalBalances(db, c.custody_account_id, c.count_date);
      for (const l of lines) {
        const cur = new D(now_.find((b) => b.type_id === l.type_id)?.q ?? "0");
        if (!cur.eq(l.system_quantity)) throw new KafError("degisti", `Sayımdan sonra ${l.name} hesabına hareket yazıldı. Sayım reddedilip yeniden yapılmalı.`);
      }
      const diffs = lines.filter((l) => !new D(l.counted_quantity).eq(l.system_quantity));
      if (diffs.length) {
        const entryLines: LineInput[] = [];
        let total = ZERO;
        for (const l of diffs) {
          const p = await physicalUnitPrice(db, l.type_id, c.count_date);
          if ("missing" in p) throw new KafError("fiyat_eksik", `Sayım farkını değerlemek için ${c.count_date} tarihli ${p.missing === "XAU_HAS" ? "has altın fiyatı" : p.missing} gerekli.`);
          const q = new D(l.counted_quantity).minus(l.system_quantity);
          const tl = q.times(p.value).toDecimalPlaces(8, D.ROUND_HALF_EVEN);
          const acc = await ledgerAccountOfCustody(db, c.custody_account_id, l.type_id);
          entryLines.push({ accountId: acc.id, quantity: q, tl, price: p.value });
          total = total.plus(tl);
        }
        entryLines.push({ accountId: await systemAccountId(db, "5901"), quantity: total.negated(), tl: total.negated() });
        const e = await postEntry(db, {
          valueDate: c.count_date, kind: "sayim_farki", description: "Fiziki sayım farkı", sourceType: "physical_count", sourceId: c.id,
          createdBy: actor.userId, lines: entryLines,
        });
        entryId = e.id;
      }
    }
    if (decision === "onay") await requireConsentIfDelegate(db, actor, consentKeys.approval("physical_count", c.id));
    await db.query(
      "insert into approvals (subject_type, subject_id, subject_created_by, approver_id, decision, reason, decided_at) values ('physical_count', $1, $2, $3, $4, $5, $6)",
      [c.id, c.counted_by, actor.userId, decision, reason, now()],
    );
    await db.query("update physical_counts set status = $2, decided_at = $3, journal_entry_id = $4 where id = $1", [c.id, decision === "onay" ? "onaylandi" : "reddedildi", now(), entryId]);
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: decision === "onay" ? "fiziki_sayim_onaylandi" : "fiziki_sayim_reddedildi",
      entityType: "physical_count", entityId: c.id, newValue: { count_date: c.count_date, adjustment_entry: entryId }, reason,
    });
  });
}

export async function listPhysicalCounts(actor: Actor) {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    const counts = await many<{ id: string; account_name: string; count_date: string; status: string; counted_by: string; counted_by_name: string; note: string | null; approver_name: string | null }>(
      db,
      `select c.id, a.name as account_name, c.count_date, c.status, c.counted_by, u.full_name as counted_by_name, c.note,
              (select u2.full_name from approvals ap join users u2 on u2.id = ap.approver_id where ap.subject_type = 'physical_count' and ap.subject_id = c.id limit 1) as approver_name
         from physical_counts c join custody_accounts a on a.id = c.custody_account_id join users u on u.id = c.counted_by
        order by c.counted_at desc limit 100`,
    );
    const lines = await many<{ count_id: string; type_name: string; system_quantity: string; counted_quantity: string; explanation: string | null }>(
      db,
      `select l.count_id, t.name as type_name, l.system_quantity::text, l.counted_quantity::text, l.explanation
         from physical_count_lines l join physical_gold_types t on t.id = l.type_id where l.count_id = any($1::uuid[]) order by t.name`,
      [counts.map((c) => c.id)],
    );
    return counts.map((c) => ({ ...c, lines: lines.filter((l) => l.count_id === c.id) }));
  });
}

/** Mutabakat: fiziki altın bakiyesi olan her hesabın son 35 gün içinde onaylanmış sayımı olmalı (aylık çift kişilik sayım). */
export async function physicalCountCheck(db: Db, date: string): Promise<{ ok: boolean; detail?: string }> {
  const accounts = await many<{ id: string; name: string; q: string; last: string | null }>(
    db,
    `select c.id, c.name,
            coalesce((select sum(l.quantity) from journal_lines l join journal_entries e on e.id = l.entry_id join ledger_accounts la on la.id = l.account_id
                       where la.custody_account_id = c.id and e.value_date <= $1), 0)::text as q,
            (select max(count_date) from physical_counts pc where pc.custody_account_id = c.id and pc.status = 'onaylandi' and pc.count_date <= $1) as last
       from custody_accounts c where c.asset_type = 'XAU_FIZIKI'`,
    [date],
  );
  const late = accounts.filter((a) => !new D(a.q).isZero() && (!a.last || a.last < addDays(date, -35)));
  return late.length ? { ok: false, detail: `Son 35 günde onaylı sayımı olmayan: ${late.map((a) => a.name).join(", ")}` } : { ok: true };
}


export async function physicalHoldings(db: Db, custodyAccountId: string) {
  return physicalBalances(db, custodyAccountId, "9999-12-31");
}


/** Fiziki altın hesapları ve tür bazında defter miktarları (sayım formu için). */
export async function physicalOverview(actor: Actor) {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    const accounts = await many<{ id: string; name: string; location: string | null }>(
      db, "select id, name, location from custody_accounts where asset_type = 'XAU_FIZIKI' and closed_at is null order by name",
    );
    const out = [];
    for (const a of accounts) out.push({ ...a, balances: await physicalBalances(db, a.id, todayIstanbul()) });
    return out;
  });
}
