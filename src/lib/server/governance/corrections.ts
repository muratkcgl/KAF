import { z } from "zod";
import { audit } from "../audit";
import { requireStepUp } from "../auth/session";
import { requireActiveMember, requireCapability } from "../authz/roles";
import { now } from "../clock";
import { many, maybeOne, one, withDb, withTx, type Db } from "../db";
import { KafError } from "../errors";
import { notify } from "../notify";
import type { Actor } from "../actor";
import { isIsoDate, todayIstanbul } from "../finance/dates";
import { storeFile } from "../finance/files";
import { accountQuantity, lockFinance, postEntry, type LineInput } from "../finance/ledger";
import { D, ZERO, parseSignedAmount, toDb, type Dec } from "../finance/money";
import { openProposal, type ProposalRow } from "./proposals";

/**
 * Tarihsel düzeltme talebi. Kesinleşmiş bir döneme ait hata, eski kayıtlar değiştirilmeden, üye oylamasıyla
 * (herkes oy verir, en az 2/3 evet) kabul edilen yeni bir "düzeltme" kaydıyla giderilir.
 * Etki onay gününden itibarendir (önerilen seçenek; kullanıcı kararı bekleniyor): geçmiş NAV'lar ve verilmiş
 * birimler değişmez, düzeltme onaylandığı günün defterine ve (varsa) birim hareketine yazılır; raporda hangi
 * tarihe ait olduğu görünür.
 */

export interface CorrectionLineInput {
  accountCode: string;
  quantity?: string;
  tl: string;
}

export interface CorrectionUnitInput {
  memberId: string;
  units: string;
}

export async function createCorrection(
  actor: Actor,
  raw: { refersToDate: string; title: string; reason: string; lines: CorrectionLineInput[]; units: CorrectionUnitInput[]; evidence?: { data: Buffer; originalName: string } | null },
): Promise<string> {
  if (!isIsoDate(raw.refersToDate) || raw.refersToDate > todayIstanbul()) throw new KafError("tarih", "Düzeltilen tarih bugün veya geçmiş bir gün olmalı.");
  const title = z.string().trim().min(3, "Başlık yazın.").max(200).parse(raw.title);
  const reason = z.string().trim().min(10, "Gerekçeyi en az 10 karakterle açıklayın.").max(5000).parse(raw.reason);
  const lines = raw.lines.filter((l) => l.accountCode.trim() || l.tl.trim());
  const units = raw.units.filter((u) => u.memberId.trim() || u.units.trim());
  if (lines.length === 0 && units.length === 0) throw new KafError("bos", "Düzeltme en az bir defter satırı veya birim düzeltmesi içermeli.");
  if (lines.length === 1) throw new KafError("satir", "Defter düzeltmesi en az iki satır olmalı (borç ve alacak).");
  return withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    await requireStepUp(db, actor);
    const parsed: { accountId: string; quantity: Dec; tl: Dec; price: Dec | null }[] = [];
    for (const [i, l] of lines.entries()) {
      const acc = await maybeOne<{ id: string; asset_type: string; input_decimals: number }>(
        db,
        "select a.id, a.asset_type, t.input_decimals from ledger_accounts a join asset_types t on t.code = a.asset_type where a.code = $1",
        [l.accountCode.trim()],
      );
      if (!acc) throw new KafError("hesap", `${i + 1}. satır: "${l.accountCode}" kodlu defter hesabı yok.`);
      const tl = parseSignedAmount(l.tl, 2, `${i + 1}. satırın TL tutarı`);
      let quantity = tl;
      let price: Dec | null = null;
      if (acc.asset_type !== "TRY") {
        quantity = parseSignedAmount(l.quantity ?? "", Math.max(acc.input_decimals, 0), `${i + 1}. satırın miktarı`);
        if (quantity.isNegative() !== tl.isNegative()) throw new KafError("satir", `${i + 1}. satır: miktar ve TL tutarı aynı yönde (borç/alacak) olmalı.`);
        price = tl.dividedBy(quantity).toDecimalPlaces(8, D.ROUND_HALF_EVEN);
      }
      parsed.push({ accountId: acc.id, quantity, tl, price });
    }
    const sum = parsed.reduce((a, l) => a.plus(l.tl), ZERO);
    if (!sum.isZero()) throw new KafError("denge", `Düzeltme satırları dengede değil (borç − alacak = ${sum.toFixed()} TL).`);
    const unitRows: { memberId: string; units: Dec }[] = [];
    for (const u of units) {
      const memberId = z.string().uuid("Birim düzeltmesinde üyeyi seçin.").parse(u.memberId);
      if (unitRows.some((r) => r.memberId === memberId)) throw new KafError("uye", "Aynı üye için tek birim düzeltmesi girin.");
      if (!(await maybeOne(db, "select 1 from members where id = $1", [memberId]))) throw new KafError("uye", "Üye bulunamadı.");
      unitRows.push({ memberId, units: parseSignedAmount(u.units, 18, "Birim") });
    }
    const fileId = raw.evidence ? await storeFile(db, actor.userId, { ...raw.evidence, purpose: "duzeltme_belgesi" }) : null;
    const at = now();
    const c = await one<{ id: string }>(
      db,
      `insert into correction_requests (refers_to_date, title, reason, evidence_file_id, created_by, created_at) values ($1, $2, $3, $4, $5, $6) returning id`,
      [raw.refersToDate, title, reason, fileId, actor.userId, at],
    );
    for (const [i, l] of parsed.entries()) {
      await db.query(
        "insert into correction_lines (correction_id, line_no, account_id, quantity, tl_amount, price) values ($1, $2, $3, $4, $5, $6)",
        [c.id, i + 1, l.accountId, toDb(l.quantity), toDb(l.tl), l.price ? toDb(l.price) : null],
      );
    }
    for (const u of unitRows) {
      await db.query("insert into correction_unit_lines (correction_id, member_id, units_delta) values ($1, $2, $3)", [c.id, u.memberId, toDb(u.units)]);
    }
    const summary = [
      ...parsed.map((l, i) => `${lines[i]!.accountCode}: ${l.tl.isNegative() ? "alacak" : "borç"} ${l.tl.abs().toFixed(2)} TL`),
      ...unitRows.map((u) => `birim: ${u.units.toFixed()}`),
    ].join("; ");
    const proposalId = await openProposal(db, {
      kind: "duzeltme",
      title: `Tarihsel düzeltme: ${title}`,
      body: `${raw.refersToDate} tarihine ait düzeltme. Gerekçe: ${reason}\nDüzeltme: ${summary}\nKabul edilirse onay gününden itibaren geçerli olur; geçmiş NAV'lar değişmez.`,
      openedBy: actor.userId,
      subjectType: "correction",
      subjectId: c.id,
    });
    await db.query("update correction_requests set proposal_id = $2 where id = $1", [c.id, proposalId]);
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: "duzeltme_talebi_acildi", entityType: "correction", entityId: c.id,
      newValue: { refers_to_date: raw.refersToDate, title, lines: parsed.map((l) => ({ tl: toDb(l.tl), quantity: toDb(l.quantity) })), units: unitRows.map((u) => toDb(u.units)) },
      reason,
    });
    return c.id;
  });
}

/** Oylama sonucu düzeltmeye işlenir. Kabulde uygulama başarısız olursa (ör. bakiye yetersiz) talep oylamada kalır ve yeniden denenebilir. */
export async function applyCorrectionOutcome(db: Db, p: ProposalRow, userId: string): Promise<void> {
  const c = await maybeOne<{ id: string; status: string }>(db, "select id, status from correction_requests where proposal_id = $1 for update", [p.id]);
  if (!c || c.status !== "oylamada") return;
  if (p.status === "kabul") {
    await db.query("savepoint duzeltme_uygula");
    try {
      await applyCorrection(db, c.id, userId);
      await db.query("release savepoint duzeltme_uygula");
    } catch (e) {
      await db.query("rollback to savepoint duzeltme_uygula");
      if (!(e instanceof KafError)) throw e;
      await audit(db, { actorUserId: userId, actorIp: null, action: "duzeltme_uygulanamadi", entityType: "correction", entityId: c.id, reason: e.message });
    }
    return;
  }
  const status = p.status === "red" ? "reddedildi" : p.status === "sonucsuz" ? "sonucsuz" : "iptal";
  await db.query("update correction_requests set status = $2 where id = $1", [c.id, status]);
}

async function applyCorrection(db: Db, correctionId: string, userId: string): Promise<void> {
  await lockFinance(db);
  const c = await one<{ id: string; title: string; refers_to_date: string; created_by: string }>(
    db, "select id, title, refers_to_date, created_by from correction_requests where id = $1", [correctionId],
  );
  const lines = await many<{ account_id: string; kind: string; quantity: string; tl_amount: string; price: string | null }>(
    db,
    `select l.account_id, a.kind, l.quantity::text, l.tl_amount::text, l.price::text from correction_lines l join ledger_accounts a on a.id = l.account_id
      where l.correction_id = $1 order by l.line_no`,
    [correctionId],
  );
  const today = todayIstanbul();
  // Varlık hesabından çıkış, hesabı eksiye düşüremez.
  for (const l of lines) {
    const q = new D(l.quantity);
    if (l.kind === "varlik" && q.isNegative()) {
      const bal = await accountQuantity(db, l.account_id);
      if (bal.plus(q).isNegative()) throw new KafError("bakiye", "Düzeltme bir varlık hesabını eksiye düşürüyor; uygulanamadı.");
    }
  }
  let entryId: string | null = null;
  if (lines.length > 0) {
    const input: LineInput[] = lines.map((l) => ({ accountId: l.account_id, quantity: new D(l.quantity), tl: new D(l.tl_amount), price: l.price ? new D(l.price) : null }));
    const e = await postEntry(db, {
      valueDate: today, kind: "duzeltme", description: `Tarihsel düzeltme (${c.refers_to_date}): ${c.title}`.slice(0, 500),
      sourceType: "correction", sourceId: c.id, createdBy: userId, lines: input,
    });
    entryId = e.id;
  }
  const units = await many<{ member_id: string; units_delta: string }>(db, "select member_id, units_delta::text from correction_unit_lines where correction_id = $1", [correctionId]);
  for (const u of units) {
    const held = await one<{ u: string }>(db, "select coalesce(sum(units_delta), 0)::text as u from unit_transactions where member_id = $1", [u.member_id]);
    if (new D(held.u).plus(u.units_delta).isNegative()) throw new KafError("birim", "Birim düzeltmesi bir üyenin birimini eksiye düşürüyor; uygulanamadı.");
    await db.query(
      `insert into unit_transactions (member_id, effective_date, units_delta, journal_entry_id, kind, correction_id, created_at)
       values ($1, $2, $3, $4, 'duzeltme', $5, $6)`,
      [u.member_id, today, u.units_delta, entryId, correctionId, now()],
    );
  }
  await db.query("update correction_requests set status = 'uygulandi', journal_entry_id = $2, applied_at = $3 where id = $1", [correctionId, entryId, now()]);
  await audit(db, { actorUserId: userId, actorIp: null, action: "duzeltme_uygulandi", entityType: "correction", entityId: correctionId, newValue: { journal_entry_id: entryId, effective_date: today } });
  await notify(db, c.created_by, { kind: "duzeltme", title: "Düzeltme uygulandı", body: `"${c.title}" üye oylamasıyla kabul edildi ve ${today} tarihli kayıtla uygulandı.` });
}

/** Kabul edildiği hâlde uygulanamamış düzeltmeyi yeniden dener (ör. bakiye sorunu giderildikten sonra). */
export async function retryCorrection(actor: Actor, correctionId: string): Promise<void> {
  await withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    await requireStepUp(db, actor);
    const c = await maybeOne(
      db,
      "select 1 from correction_requests c join proposals p on p.id = c.proposal_id where c.id = $1 and c.status = 'oylamada' and p.status = 'kabul' for update of c",
      [correctionId],
    );
    if (!c) throw new KafError("bulunamadi", "Uygulanmayı bekleyen kabul edilmiş düzeltme bulunamadı.");
    await applyCorrection(db, correctionId, actor.userId);
  });
}

export interface CorrectionRow {
  id: string;
  refers_to_date: string;
  title: string;
  reason: string;
  status: string;
  created_by_name: string;
  created_at: Date;
  applied_at: Date | null;
  proposal_id: string | null;
  proposal_status: string | null;
  evidence_file_id: string | null;
  lines: { code: string; name: string; quantity: string; tl_amount: string }[];
  units: { member_name: string; units_delta: string }[];
}

export async function listCorrections(actor: Actor): Promise<CorrectionRow[]> {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    const rows = await many<Omit<CorrectionRow, "lines" | "units">>(
      db,
      `select c.id, c.refers_to_date, c.title, c.reason, c.status, u.full_name as created_by_name, c.created_at, c.applied_at, c.proposal_id,
              p.status as proposal_status, c.evidence_file_id
         from correction_requests c join users u on u.id = c.created_by left join proposals p on p.id = c.proposal_id
        order by c.created_at desc limit 100`,
    );
    const out: CorrectionRow[] = [];
    for (const r of rows) {
      const lines = await many<{ code: string; name: string; quantity: string; tl_amount: string }>(
        db,
        `select a.code, a.name, l.quantity::text, l.tl_amount::text from correction_lines l join ledger_accounts a on a.id = l.account_id where l.correction_id = $1 order by l.line_no`,
        [r.id],
      );
      const units = await many<{ member_name: string; units_delta: string }>(
        db,
        `select us.full_name as member_name, x.units_delta::text from correction_unit_lines x join members m on m.id = x.member_id join users us on us.id = m.user_id where x.correction_id = $1`,
        [r.id],
      );
      out.push({ ...r, lines, units });
    }
    return out;
  });
}

export async function ledgerAccountOptions(actor: Actor) {
  return withDb(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    return many<{ code: string; name: string; asset_type: string }>(db, "select code, name, asset_type from ledger_accounts order by code");
  });
}
