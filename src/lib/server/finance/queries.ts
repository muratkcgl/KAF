import { audit } from "../audit";
import { hasCapability, requireActiveMember, requireCapability } from "../authz/roles";
import { many, maybeOne, withDb, withTx } from "../db";
import { KafError, YetkiHatasi } from "../errors";
import type { Actor } from "../actor";
import { isIsoDate, todayIstanbul } from "./dates";
import { loadFileContent } from "./files";
import { lockFinance } from "./ledger";
import { D, ZERO, type Dec } from "./money";
import { freezeNav, getSnapshot, memberPositions, snapshotLines, valuate, type MemberPosition, type NavSnapshot, type Valuation } from "./nav";
import { pricingDayFor } from "./prices";
import { unitPrice } from "./units";

export interface FundView {
  today: string;
  pricingDay: string;
  /** Bugünün fiyatlarıyla, günün bütün hareketleri dahil değerleme. Fiyat eksikse tutarlar hesaplanmaz. */
  current: { valuation: Valuation; unitPrice: Dec; positions: MemberPosition[] } | null;
  missingPrices: string[];
  lastOfficial: NavSnapshot | null;
  me: { units: Dec; value: Dec | null; share: Dec | null };
}

/** Ana sayfa ve fon sayfası için fonun durumu. Bütün aktif üyeler görür (şeffaflık). */
export async function fundView(actor: Actor): Promise<FundView> {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    const today = todayIstanbul();
    const pricingDay = await pricingDayFor(db, today);
    const v = await valuate(db, today, "sonra");
    const lastOfficial = await maybeOne<NavSnapshot>(
      db,
      `select id, nav_date, nav::text, units_outstanding::text, unit_price::text, total_assets::text, total_liabilities::text, computed_at, checks
         from nav_snapshots order by nav_date desc limit 1`,
    );
    const myUnitsRow = await maybeOne<{ u: string }>(db, "select coalesce(sum(units_delta), 0)::text as u from unit_transactions where member_id = $1", [actor.memberId]);
    const myUnits = new D(myUnitsRow?.u ?? "0");
    let current: FundView["current"] = null;
    if (v.missingPrices.length === 0) {
      const positions = await memberPositions(db, v, "sonra");
      current = { valuation: v, unitPrice: unitPrice(v.nav, v.unitsOutstanding), positions };
    }
    const mine = current?.positions.find((p) => p.memberId === actor.memberId);
    return {
      today,
      pricingDay,
      current,
      missingPrices: v.missingPrices,
      lastOfficial,
      me: {
        units: myUnits,
        value: mine ? mine.displayValue : null,
        share: current && !current.valuation.unitsOutstanding.isZero() ? myUnits.div(current.valuation.unitsOutstanding) : current ? ZERO : null,
      },
    };
  });
}

export async function listSnapshots(actor: Actor, limit = 60): Promise<NavSnapshot[]> {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    return many<NavSnapshot>(
      db,
      `select id, nav_date, nav::text, units_outstanding::text, unit_price::text, total_assets::text, total_liabilities::text, computed_at, checks
         from nav_snapshots order by nav_date desc limit $1`,
      [limit],
    );
  });
}

export async function snapshotDetail(actor: Actor, date: string) {
  if (!isIsoDate(date)) return null;
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    const s = await getSnapshot(db, date);
    if (!s) return null;
    return { snapshot: s, lines: await snapshotLines(db, s.id) };
  });
}

/** Yöneticinin bir günün resmi NAV'ını elle kesinleştirmesi (ör. ay sonu kaydı için). */
export async function freezeNavFor(actor: Actor, date: string): Promise<NavSnapshot> {
  if (!isIsoDate(date)) throw new KafError("tarih", "Tarih geçersiz.");
  return withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    await lockFinance(db);
    const existed = await getSnapshot(db, date);
    const s = await freezeNav(db, date, actor.userId);
    if (!existed) {
      await audit(db, {
        actorUserId: actor.userId, actorIp: actor.ip, action: "nav_kesinlesti", entityType: "nav_snapshot", entityId: s.id,
        newValue: { nav_date: date, nav: s.nav, units_outstanding: s.units_outstanding },
      });
    }
    return s;
  });
}

/** Birim hareketleri: üye kendi hareketlerini, herkes özetini görür. */
export async function memberUnitHistory(actor: Actor, memberId: string) {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    // Tarihsel düzeltmeyle yazılan birimlerin NAV kaydı yoktur; onlar da listelenir.
    return many<{ effective_date: string; kind: string; units_delta: string; nav: string | null; units_outstanding: string | null; amount_tl: string | null }>(
      db,
      `select t.effective_date, t.kind, t.units_delta::text, s.nav::text, s.units_outstanding::text, l.amount_tl::text
         from unit_transactions t left join nav_snapshots s on s.id = t.nav_snapshot_id left join unit_lots l on l.unit_transaction_id = t.id
        where t.member_id = $1 order by t.effective_date desc, t.created_at desc limit 200`,
      [memberId],
    );
  });
}

/**
 * Dosya erişimi: fiyat ve işlem belgeleri bütün aktif üyelere açıktır (şeffaflık). Dekont ve
 * sahiplik belgesi kişisel bilgi içerebileceği için yalnızca yükleyen kişi ve yöneticiler görür.
 */
export async function readFileForActor(actor: Actor, fileId: string): Promise<{ data: Buffer; mime: string; name: string }> {
  if (!/^[0-9a-f-]{36}$/.test(fileId)) throw new KafError("bulunamadi", "Dosya bulunamadı.");
  const f = await withDb(async (db) => {
    const a = await requireActiveMember(db, actor);
    const row = await maybeOne<{ storage_key: string; mime_type: string; original_name: string; purpose: string; uploaded_by: string }>(
      db,
      "select storage_key, mime_type, original_name, purpose, uploaded_by from files where id = $1",
      [fileId],
    );
    if (!row) throw new KafError("bulunamadi", "Dosya bulunamadı.");
    const publicPurpose = row.purpose === "fiyat_belgesi" || row.purpose === "islem_belgesi" || row.purpose === "gider_belgesi";
    const isManager = a.role === "ana_yonetici" || a.role === "yardimci_yonetici";
    if (!publicPurpose && !isManager && row.uploaded_by !== actor.userId && !hasCapability(a, "fon_yonetimi")) throw new YetkiHatasi();
    return row;
  });
  return { data: await loadFileContent(f.storage_key), mime: f.mime_type, name: f.original_name };
}
