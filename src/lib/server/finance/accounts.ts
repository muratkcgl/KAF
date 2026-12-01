import { z } from "zod";
import { audit } from "../audit";
import { requireStepUp } from "../auth/session";
import { hasCapability, requireActiveMember, requireCapability } from "../authz/roles";
import { config } from "../config";
import { now } from "../clock";
import { many, maybeOne, one, withDb, withTx, type Db } from "../db";
import { KafError } from "../errors";
import type { Actor } from "../actor";
import { storeFile } from "./files";
import { D } from "./money";

const reason = z.string().trim().min(3, "Gerekçe yazın.").max(500);

export interface CustodyAccountRow {
  id: string;
  name: string;
  institution: string;
  asset_type: string;
  asset_name: string;
  unit: string;
  account_ref: string | null;
  location: string | null;
  closed_at: Date | null;
  ledger_code: string;
  balance: string;
  holders: string | null;
  arrangement: string | null;
  ownership_documented: boolean;
}

export async function listInstitutions(): Promise<{ id: string; name: string }[]> {
  return withDb((db) => many(db, "select id, name from institutions order by name"));
}

/** Banka/aracı kurum; yoksa oluşturur. */
async function ensureInstitution(db: Db, actor: Actor, name: string): Promise<string> {
  const clean = z.string().trim().min(2, "Kurum adı en az 2 karakter.").max(120).parse(name);
  const ex = await maybeOne<{ id: string }>(db, "select id from institutions where lower(name) = lower($1)", [clean]);
  if (ex) return ex.id;
  const r = await one<{ id: string }>(db, "insert into institutions (name, created_by) values ($1, $2) returning id", [clean, actor.userId]);
  await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "kurum_eklendi", entityType: "institution", entityId: r.id, newValue: { name: clean } });
  return r.id;
}

export async function createCustodyAccount(
  actor: Actor,
  raw: { name: string; institutionName: string; assetType: string; accountRef?: string; location?: string },
): Promise<string> {
  const input = z
    .object({
      name: z.string().trim().min(2, "Hesap adı en az 2 karakter.").max(120),
      institutionName: z.string(),
      assetType: z.enum(["TRY", "USD", "EUR", "XAU_BANKA", "XAU_YATIRIM", "XAU_FIZIKI"], { message: "Varlık türünü seçin." }),
      accountRef: z.string().trim().max(64).optional(),
      location: z.string().trim().max(200).optional(),
    })
    .parse(raw);
  if (input.assetType === "XAU_FIZIKI" && !input.location) throw new KafError("konum", "Fiziki altın hesabında altının durduğu yeri yazın (ör. banka kiralık kasası).");
  return withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    await requireStepUp(db, actor);
    const instId = await ensureInstitution(db, actor, input.institutionName);
    if (await maybeOne(db, "select 1 from custody_accounts where lower(name) = lower($1)", [input.name])) {
      throw new KafError("ayni_ad", "Bu adla bir hesap zaten var.");
    }
    const r = await one<{ id: string }>(
      db,
      `insert into custody_accounts (name, institution_id, asset_type, account_ref, location, created_by)
       values ($1, $2, $3, $4, $5, $6) returning id`,
      [input.name, instId, input.assetType, input.accountRef || null, input.location || null, actor.userId],
    );
    await audit(db, {
      actorUserId: actor.userId,
      actorIp: actor.ip,
      action: "hesap_acildi",
      entityType: "custody_account",
      entityId: r.id,
      newValue: { name: input.name, institution: input.institutionName, asset_type: input.assetType, account_ref: input.accountRef || null, location: input.location || null },
    });
    return r.id;
  });
}

export async function addAccountHolder(
  actor: Actor,
  raw: {
    custodyAccountId: string;
    holderType: string;
    memberId?: string | null;
    holderName: string;
    holderRole: string;
    note?: string;
    document?: { data: Buffer; originalName: string } | null;
  },
): Promise<string> {
  const input = z
    .object({
      custodyAccountId: z.string().uuid(),
      holderType: z.enum(["kisi", "tuzel_kisi"]),
      memberId: z.string().uuid().nullable().optional(),
      holderName: z.string().trim().min(2, "Sahip adı yazın.").max(160),
      holderRole: z.enum(["asil_sahip", "ortak_sahip", "yetkili_vekil"]),
      note: z.string().trim().max(1000).optional(),
    })
    .parse(raw);
  return withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    await requireStepUp(db, actor);
    if (!(await maybeOne(db, "select 1 from custody_accounts where id = $1 and closed_at is null", [input.custodyAccountId]))) {
      throw new KafError("bulunamadi", "Açık hesap bulunamadı.");
    }
    const fileId = raw.document ? await storeFile(db, actor.userId, { ...raw.document, purpose: "sahiplik_belgesi" }) : null;
    const r = await one<{ id: string }>(
      db,
      `insert into account_holders (custody_account_id, holder_type, member_id, holder_name, holder_role, document_file_id, note, valid_from, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
      [input.custodyAccountId, input.holderType, input.holderType === "kisi" ? (input.memberId ?? null) : null, input.holderName,
        input.holderRole, fileId, input.note || null, now(), actor.userId],
    );
    await audit(db, {
      actorUserId: actor.userId,
      actorIp: actor.ip,
      action: "hesap_sahibi_eklendi",
      entityType: "custody_account",
      entityId: input.custodyAccountId,
      newValue: { holder_id: r.id, holder_type: input.holderType, holder_name: input.holderName, role: input.holderRole, document_file_id: fileId },
    });
    return r.id;
  });
}

export async function endAccountHolder(actor: Actor, holderId: string, rawReason: string): Promise<void> {
  const why = reason.parse(rawReason);
  await withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    await requireStepUp(db, actor);
    const r = await maybeOne<{ custody_account_id: string; holder_name: string }>(
      db,
      "update account_holders set valid_to = $2, ended_by = $3, end_reason = $4 where id = $1 and valid_to is null returning custody_account_id, holder_name",
      [holderId, now(), actor.userId, why],
    );
    if (!r) throw new KafError("bulunamadi", "Geçerli sahiplik kaydı bulunamadı.");
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: "hesap_sahibi_sonlandirildi", entityType: "custody_account",
      entityId: r.custody_account_id, oldValue: { holder_id: holderId, holder_name: r.holder_name }, reason: why,
    });
  });
}

export async function setHoldingArrangement(
  actor: Actor,
  raw: { custodyAccountId: string; description: string; document?: { data: Buffer; originalName: string } | null },
): Promise<void> {
  const description = z.string().trim().min(5, "Saklama düzenini açıklayın.").max(2000).parse(raw.description);
  await withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    await requireStepUp(db, actor);
    const at = now();
    const old = await maybeOne<{ id: string; description: string }>(
      db,
      "update holding_arrangements set valid_to = $2, ended_by = $3, end_reason = 'Yeni düzenleme' where custody_account_id = $1 and valid_to is null returning id, description",
      [raw.custodyAccountId, at, actor.userId],
    );
    const fileId = raw.document ? await storeFile(db, actor.userId, { ...raw.document, purpose: "sahiplik_belgesi" }) : null;
    await db.query(
      "insert into holding_arrangements (custody_account_id, description, document_file_id, valid_from, created_by) values ($1, $2, $3, $4, $5)",
      [raw.custodyAccountId, description, fileId, at, actor.userId],
    );
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: "saklama_duzeni_belirlendi", entityType: "custody_account",
      entityId: raw.custodyAccountId, oldValue: old ? { description: old.description } : undefined, newValue: { description, document_file_id: fileId },
    });
  });
}

/**
 * Canlı ortamda, hukuki sahibi ve dayanak belgesi tanımlanmamış bir hesaba para girişi yazılamaz.
 * (Mimari belge, Bölüm 3 – hesap sahipliği tasarımı.)
 */
export async function requireOwnershipForInflow(db: Db, custodyAccountId: string): Promise<void> {
  if (config().KAF_ENV !== "canli") return;
  const ok = await maybeOne(
    db,
    "select 1 from account_holders where custody_account_id = $1 and valid_to is null and document_file_id is not null",
    [custodyAccountId],
  );
  if (!ok) throw new KafError("sahiplik", "Bu hesabın hukuki sahibi ve dayanak belgesi tanımlanmadan para girişi kaydedilemez.");
}

/** Bütün aktif üyeler fonun hesaplarını ve bakiyelerini görür; hesap numarası yalnızca yöneticilere tam gösterilir. */
export async function listCustodyAccounts(actor: Actor): Promise<CustodyAccountRow[]> {
  return withDb(async (db) => {
    const a = await requireActiveMember(db, actor);
    const rows = await many<CustodyAccountRow>(
      db,
      `select c.id, c.name, i.name as institution, c.asset_type, t.name as asset_name, t.unit, c.account_ref, c.location, c.closed_at,
              la.code as ledger_code,
              (select coalesce(sum(l.quantity), 0)::text from journal_lines l where l.account_id = la.id) as balance,
              (select string_agg(h.holder_name || ' (' || replace(h.holder_role, '_', ' ') || ')', ', ' order by h.valid_from)
                 from account_holders h where h.custody_account_id = c.id and h.valid_to is null) as holders,
              (select description from holding_arrangements ha where ha.custody_account_id = c.id and ha.valid_to is null) as arrangement,
              exists (select 1 from account_holders h where h.custody_account_id = c.id and h.valid_to is null and h.document_file_id is not null) as ownership_documented
         from custody_accounts c join institutions i on i.id = c.institution_id join asset_types t on t.code = c.asset_type
         join ledger_accounts la on la.custody_account_id = c.id
        order by c.closed_at nulls first, c.asset_type, c.name`,
    );
    const admin = hasCapability(a, "fon_yonetimi");
    return rows.map((r) => ({
      ...r,
      account_ref: admin || !r.account_ref ? r.account_ref : `•••• ${r.account_ref.slice(-4)}`,
      balance: new D(r.balance).toFixed(),
    }));
  });
}

export async function accountHolderHistory(actor: Actor, custodyAccountId: string) {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    return many<{ id: string; holder_name: string; holder_type: string; holder_role: string; valid_from: Date; valid_to: Date | null; end_reason: string | null; document_file_id: string | null; note: string | null }>(
      db,
      `select id, holder_name, holder_type, holder_role, valid_from, valid_to, end_reason, document_file_id, note
         from account_holders where custody_account_id = $1 order by valid_from desc`,
      [custodyAccountId],
    );
  });
}
