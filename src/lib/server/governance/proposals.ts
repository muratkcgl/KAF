import { z } from "zod";
import { audit } from "../audit";
import { requireStepUp } from "../auth/session";
import { hasCapability, requireActiveMember, requireCapability } from "../authz/roles";
import { now } from "../clock";
import { many, maybeOne, one, withDb, withTx, type Db } from "../db";
import { KafError, YetkiHatasi } from "../errors";
import { notify } from "../notify";
import type { Actor } from "../actor";
import { lockFinance } from "../finance/ledger";
import { applyCorrectionOutcome } from "./corrections";
import { VOTE_DAYS, REMINDER_DAYS } from "./settings";

/**
 * Oylama (Karar 15 ve kullanıcı kuralı): her üyenin bir oyu vardır, birim sayısı önemli değildir.
 * - Oy listesi teklif açıldığında aktif üyelerden alınır; sonradan değişmez. Vefat süreci veya ayrılık
 *   onayı ile listeden çıkarılan üye, gereken oy sayısından düşülür.
 * - "2/3" kuralı: listedeki herkes oy kullanır ve en az 2/3'ü evet der. Oy vermeyen varsa oylama tamamlanmaz;
 *   süre dolunca teklif "sonuçsuz" kapanır.
 * - "Salt çoğunluk" (geçici devir dönemindeki önemli işlemler, Karar 17): listenin yarısından fazlası evet.
 * Sonuç veritabanında da denetlenir.
 */

export type ProposalKind = "yatirim" | "dagitim" | "yonetici_degisikligi" | "kapanis" | "duzeltme" | "devir_onayi" | "diger";
export type ProposalStatus = "acik" | "kabul" | "red" | "sonucsuz" | "iptal";

export interface ProposalRow {
  id: string;
  kind: ProposalKind;
  title: string;
  body: string;
  rule: "iki_ucte_bir" | "salt_cogunluk";
  subject_member_id: string | null;
  subject_type: string | null;
  subject_id: string | null;
  opened_by: string;
  opened_at: Date;
  closes_at: Date;
  reminder_days: number;
  status: ProposalStatus;
  closed_at: Date | null;
  applied_at: Date | null;
}

const DAY = 24 * 3600_000;

/** Teklif açar ve aktif üyeleri oy listesine yazar. Çağıran yetkiyi denetlemiş olmalıdır. */
export async function openProposal(
  db: Db,
  p: { kind: ProposalKind; title: string; body: string; openedBy: string; subjectMemberId?: string | null; subjectType?: string | null; subjectId?: string | null; consentKey?: string | null },
): Promise<string> {
  const at = now();
  const rule = p.kind === "devir_onayi" ? "salt_cogunluk" : "iki_ucte_bir";
  const r = await one<{ id: string }>(
    db,
    `insert into proposals (kind, title, body, rule, subject_member_id, subject_type, subject_id, opened_by, opened_at, closes_at, reminder_days, consent_key)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning id`,
    [p.kind, p.title, p.body, rule, p.subjectMemberId ?? null, p.subjectType ?? null, p.subjectId ?? null, p.openedBy, at, new Date(at.getTime() + VOTE_DAYS * DAY), REMINDER_DAYS, p.consentKey ?? null],
  );
  const voters = await many<{ id: string; user_id: string }>(
    db,
    "select m.id, m.user_id from members m join users u on u.id = m.user_id where m.status = 'aktif' and u.status = 'aktif' order by m.id",
  );
  if (voters.length === 0) throw new KafError("oy_listesi", "Oy kullanabilecek aktif üye yok.");
  for (const v of voters) await db.query("insert into proposal_voters (proposal_id, member_id) values ($1, $2)", [r.id, v.id]);
  await audit(db, {
    actorUserId: p.openedBy, actorIp: null, action: "oylama_acildi", entityType: "proposal", entityId: r.id,
    newValue: { kind: p.kind, title: p.title, rule, voters: voters.length, closes_at: new Date(at.getTime() + VOTE_DAYS * DAY).toISOString() },
  });
  for (const v of voters) {
    await notify(db, v.user_id, { kind: "oylama", title: `Oylama: ${p.title}`, body: `Oyunuzu ${VOTE_DAYS} gün içinde kullanın. Herkes oy vermezse karar alınamaz.`, email: true });
  }
  return r.id;
}

const GENERAL_KINDS = ["dagitim", "kapanis", "diger", "yonetici_degisikligi"] as const;

/**
 * Genel teklif. Kazanç dağıtımı, fonun kapatılması ve diğer kararları ana yönetici açar; bunların sonucu kayda
 * geçer, uygulaması ayrı işlemlerle yapılır. Ana yönetici değişikliği teklifini her aktif üye açabilir (ana yönetici
 * kendi değişikliğini engelleyemesin diye); kabul edilince rol değişikliği otomatik uygulanır.
 */
export async function createProposal(actor: Actor, raw: { kind: string; title: string; body: string; newAdminMemberId?: string }): Promise<string> {
  const kind = z.enum(GENERAL_KINDS, { message: "Teklif türünü seçin." }).parse(raw.kind);
  const title = z.string().trim().min(3, "Başlık yazın.").max(200).parse(raw.title);
  const body = z.string().trim().min(3, "Açıklama yazın.").max(5000).parse(raw.body);
  return withTx(async (db) => {
    const a = await requireActiveMember(db, actor);
    if (a.memberStatus !== "aktif") throw new YetkiHatasi("Yalnızca aktif üyeler teklif açabilir.");
    await requireStepUp(db, actor);
    let subjectMemberId: string | null = null;
    if (kind === "yonetici_degisikligi") {
      subjectMemberId = z.string().uuid("Yeni ana yöneticiyi seçin.").parse(raw.newAdminMemberId ?? "");
      const t = await maybeOne<{ status: string; role: string }>(
        db, "select m.status, r.role from members m join member_roles r on r.member_id = m.id and r.valid_to is null where m.id = $1", [subjectMemberId],
      );
      if (!t || t.status !== "aktif") throw new KafError("uye", "Yeni ana yönetici aktif bir üye olmalı.");
      if (t.role === "ana_yonetici") throw new KafError("uye", "Bu üye zaten ana yönetici.");
      if (await maybeOne(db, "select 1 from proposals where kind = 'yonetici_degisikligi' and status = 'acik'")) {
        throw new KafError("acik_teklif", "Açık bir ana yönetici değişikliği oylaması var.");
      }
    } else if (!hasCapability(a, "fon_yonetimi") && !(await delegateActs(db, actor))) {
      throw new YetkiHatasi("Bu tür teklifi ana yönetici açar.");
    }
    return openProposal(db, { kind, title, body, openedBy: actor.userId, subjectMemberId });
  });
}

async function delegateActs(db: Db, actor: Actor): Promise<boolean> {
  const { activeDelegationFor } = await import("./delegation");
  return Boolean(await activeDelegationFor(db, actor.memberId));
}

/** Oy verir. Oy değiştirilemez. Son oyla sonuç belli olursa teklif hemen kapanır ve sonucu uygulanır. */
export async function castVote(actor: Actor, proposalId: string, rawChoice: string): Promise<ProposalStatus> {
  const choice = z.enum(["evet", "hayir"], { message: "Oyunuzu seçin." }).parse(rawChoice);
  return withTx(async (db) => {
    await requireActiveMember(db, actor);
    await requireStepUp(db, actor);
    await lockFinance(db);
    await closeExpired(db, actor.userId);
    const p = await maybeOne<{ id: string; status: string; closes_at: Date }>(db, "select id, status, closes_at from proposals where id = $1 for update", [proposalId]);
    if (!p || p.status !== "acik") throw new KafError("kapali", "Bu teklif oylamaya açık değil.");
    const voter = await maybeOne(db, "select 1 from proposal_voters where proposal_id = $1 and member_id = $2 and removed_at is null", [proposalId, actor.memberId]);
    if (!voter) throw new YetkiHatasi("Bu teklifin oy listesinde değilsiniz (liste teklif açıldığında belirlenir).");
    if (await maybeOne(db, "select 1 from votes where proposal_id = $1 and member_id = $2", [proposalId, actor.memberId])) {
      throw new KafError("oy_verildi", "Bu teklifte oyunuzu kullandınız; oy değiştirilemez.");
    }
    await db.query("insert into votes (proposal_id, member_id, user_id, choice, voted_at) values ($1, $2, $3, $4, $5)", [proposalId, actor.memberId, actor.userId, choice, now()]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "oy_kullanildi", entityType: "proposal", entityId: proposalId, newValue: { choice } });
    return evaluateProposal(db, proposalId, actor.userId);
  });
}

interface Tally { voters: number; voted: number; yes: number; no: number }

async function tally(db: Db, proposalId: string): Promise<Tally> {
  const r = await one<{ voters: number; voted: number; yes: number; no: number }>(
    db,
    `select (select count(*)::int from proposal_voters where proposal_id = $1 and removed_at is null) as voters,
            count(v.member_id)::int as voted,
            (count(*) filter (where v.choice = 'evet'))::int as yes,
            (count(*) filter (where v.choice = 'hayir'))::int as no
       from votes v join proposal_voters pv on pv.proposal_id = v.proposal_id and pv.member_id = v.member_id and pv.removed_at is null
      where v.proposal_id = $1`,
    [proposalId],
  );
  return r;
}

/** Saf karar fonksiyonu: oylama sonucu (henüz belli değilse null). */
export function decide(rule: "iki_ucte_bir" | "salt_cogunluk", t: Tally, expired: boolean): Exclude<ProposalStatus, "acik" | "iptal"> | null {
  if (t.voters === 0) return expired ? "sonucsuz" : null;
  if (rule === "salt_cogunluk") {
    if (t.yes * 2 > t.voters) return "kabul";
    if (t.no * 2 >= t.voters) return "red";
    return expired ? "sonucsuz" : null;
  }
  if (t.voted === t.voters) return t.yes * 3 >= t.voters * 2 ? "kabul" : "red";
  return expired ? "sonucsuz" : null;
}

export async function evaluateProposal(db: Db, proposalId: string, userId: string): Promise<ProposalStatus> {
  const p = await one<ProposalRow>(db, "select * from proposals where id = $1 for update", [proposalId]);
  if (p.status !== "acik") return p.status;
  const t = await tally(db, proposalId);
  const outcome = decide(p.rule, t, now().getTime() > p.closes_at.getTime());
  if (!outcome) return "acik";
  await db.query(
    "update proposals set status = $2, closed_at = $3, yes_count = $4, no_count = $5, voter_count = $6 where id = $1",
    [proposalId, outcome, now(), t.yes, t.no, t.voters],
  );
  await audit(db, { actorUserId: userId, actorIp: null, action: "oylama_sonuclandi", entityType: "proposal", entityId: proposalId, newValue: { outcome, ...t } });
  await applyOutcome(db, { ...p, status: outcome }, userId);
  const voters = await many<{ user_id: string }>(db, "select m.user_id from proposal_voters v join members m on m.id = v.member_id where v.proposal_id = $1", [proposalId]);
  const label = { kabul: "kabul edildi", red: "reddedildi", sonucsuz: "süre doldu, sonuçsuz kaldı" }[outcome];
  for (const v of voters) await notify(db, v.user_id, { kind: "oylama", title: `Oylama sonucu: ${p.title}`, body: `Teklif ${label} (${t.yes} evet, ${t.no} hayır, ${t.voters} oy hakkı).` });
  return outcome;
}

async function applyOutcome(db: Db, p: ProposalRow, userId: string): Promise<void> {
  if (p.kind === "yonetici_degisikligi" && p.status === "kabul") await applyAdminChange(db, p, userId);
  if (p.kind === "duzeltme") await applyCorrectionOutcome(db, p, userId);
  if (p.kind === "yatirim") {
    const { applyInvestmentOutcome } = await import("../finance/investments");
    await applyInvestmentOutcome(db, p, userId);
  }
  // devir_onayi: kabul edilen onay, ilgili işlem yapılırken veritabanında kullanılmış sayılır (applied_at).
}

/** Kabul edilen ana yönetici değişikliği: eski ana yönetici üye olur, yeni ana yönetici atanır (veritabanı oylamayı denetler). */
async function applyAdminChange(db: Db, p: ProposalRow, userId: string): Promise<void> {
  const at = now();
  const reason = `Üye oylamasıyla ana yönetici değişikliği: ${p.title}`;
  const old = await maybeOne<{ member_id: string; user_id: string }>(
    db, "select r.member_id, m.user_id from member_roles r join members m on m.id = r.member_id where r.role = 'ana_yonetici' and r.valid_to is null",
  );
  if (old) {
    await db.query("update member_roles set valid_to = $2, end_reason = $3 where member_id = $1 and valid_to is null", [old.member_id, at, reason]);
    await db.query("insert into member_roles (member_id, role, valid_from, reason, proposal_id) values ($1, 'uye', $2, $3, $4)", [old.member_id, at, reason, p.id]);
  }
  await db.query("update member_roles set valid_to = $2, end_reason = $3 where member_id = $1 and valid_to is null", [p.subject_member_id, at, reason]);
  await db.query("insert into member_roles (member_id, role, valid_from, reason, proposal_id) values ($1, 'ana_yonetici', $2, $3, $4)", [p.subject_member_id, at, reason, p.id]);
  await db.query(
    "update member_permissions set revoked_at = $2, revoked_by = $3, revoke_reason = $4 where member_id = $1 and revoked_at is null",
    [p.subject_member_id, at, userId, "Ana yönetici oldu (görev yetkileri role dahildir)"],
  );
  await db.query("update proposals set applied_at = $2 where id = $1", [p.id, at]);
  await audit(db, {
    actorUserId: userId, actorIp: null, action: "ana_yonetici_degisti", entityType: "member", entityId: p.subject_member_id!,
    oldValue: { main_admin_member_id: old?.member_id ?? null }, newValue: { main_admin_member_id: p.subject_member_id, proposal_id: p.id }, reason,
  });
}

/** Süresi dolan teklifleri kapatır ve zamanı gelen hatırlatmaları gönderir (sayfa açılışlarında çalışır). */
export async function maintainProposals(db: Db, userId: string | null): Promise<void> {
  await closeExpired(db, userId);
  const due = await many<{ id: string; title: string; closes_at: Date }>(
    db,
    `select p.id, p.title, p.closes_at from proposals p
      where p.status = 'acik'
        and coalesce((select max(sent_at) from proposal_reminders r where r.proposal_id = p.id), p.opened_at) <= $1::timestamptz - make_interval(days => p.reminder_days)`,
    [now()],
  );
  for (const p of due) {
    const pending = await many<{ user_id: string }>(
      db,
      `select m.user_id from proposal_voters v join members m on m.id = v.member_id
        where v.proposal_id = $1 and v.removed_at is null and not exists (select 1 from votes x where x.proposal_id = v.proposal_id and x.member_id = v.member_id)`,
      [p.id],
    );
    for (const u of pending) {
      await notify(db, u.user_id, { kind: "oylama", title: `Hatırlatma: ${p.title}`, body: `Oyunuzu bekliyoruz. Son gün: ${p.closes_at.toLocaleDateString("tr-TR", { timeZone: "Europe/Istanbul" })}.`, email: true });
    }
    await db.query("insert into proposal_reminders (proposal_id, sent_at, recipients) values ($1, $2, $3)", [p.id, now(), pending.length]);
  }
}

async function closeExpired(db: Db, userId: string | null): Promise<void> {
  const expired = await many<{ id: string; opened_by: string }>(db, "select id, opened_by from proposals where status = 'acik' and closes_at < $1 order by closes_at", [now()]);
  for (const p of expired) await evaluateProposal(db, p.id, userId ?? p.opened_by);
}

/** Oy listesinden çıkarma (vefat süreci, ayrılık onayı). Kalan oylarla sonuç belli olursa teklif kapanır. */
export async function removeVoterFromOpenProposals(db: Db, memberId: string, reason: string, userId: string): Promise<void> {
  const open = await many<{ proposal_id: string }>(
    db,
    `update proposal_voters v set removed_at = $2, removed_reason = $3
       from proposals p where p.id = v.proposal_id and p.status = 'acik' and v.member_id = $1 and v.removed_at is null
         and not exists (select 1 from votes x where x.proposal_id = v.proposal_id and x.member_id = v.member_id)
     returning v.proposal_id`,
    [memberId, now(), reason],
  );
  for (const o of open) await evaluateProposal(db, o.proposal_id, userId);
  // Konusu bu üye olan açık ana yönetici değişikliği teklifi geçersiz kalır.
  const subj = await many<{ id: string }>(
    db,
    "update proposals set status = 'iptal', closed_at = $2, cancel_reason = $3 where status = 'acik' and kind = 'yonetici_degisikligi' and subject_member_id = $1 returning id",
    [memberId, now(), `Aday üye artık aktif değil: ${reason}`],
  );
  for (const x of subj) {
    await audit(db, { actorUserId: userId, actorIp: null, action: "oylama_geri_cekildi", entityType: "proposal", entityId: x.id, reason: `Aday üye artık aktif değil: ${reason}` });
  }
}

/** Teklifi açan kişi, henüz oy kullanılmamışsa teklifi gerekçeyle geri çekebilir. */
export async function cancelProposal(actor: Actor, proposalId: string, rawReason: string): Promise<void> {
  const reason = z.string().trim().min(3, "Gerekçe yazın.").max(500).parse(rawReason);
  await withTx(async (db) => {
    const p = await maybeOne<ProposalRow>(db, "select * from proposals where id = $1 and status = 'acik' for update", [proposalId]);
    if (!p || p.opened_by !== actor.userId) throw new KafError("bulunamadi", "Geri çekilebilecek teklif bulunamadı.");
    if (await maybeOne(db, "select 1 from votes where proposal_id = $1", [proposalId])) throw new KafError("oy_var", "Oy kullanılmaya başlanan teklif geri çekilemez.");
    await db.query("update proposals set status = 'iptal', closed_at = $2, cancel_reason = $3 where id = $1", [proposalId, now(), reason]);
    await applyOutcome(db, { ...p, status: "iptal" }, actor.userId);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "oylama_geri_cekildi", entityType: "proposal", entityId: proposalId, reason });
  });
}

export interface ProposalListRow extends ProposalRow {
  opened_by_name: string;
  subject_member_name: string | null;
  voters: number;
  voted: number;
  yes_count: number | null;
  no_count: number | null;
  my_vote: string | null;
  i_can_vote: boolean;
}

export async function listProposals(actor: Actor): Promise<ProposalListRow[]> {
  await withTx(async (db) => {
    await requireActiveMember(db, actor);
    await lockFinance(db);
    await maintainProposals(db, actor.userId);
  });
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    return many<ProposalListRow>(
      db,
      `select p.*, u.full_name as opened_by_name, su.full_name as subject_member_name,
              (select count(*)::int from proposal_voters v where v.proposal_id = p.id and v.removed_at is null) as voters,
              (select count(*)::int from votes x join proposal_voters v on v.proposal_id = x.proposal_id and v.member_id = x.member_id and v.removed_at is null where x.proposal_id = p.id) as voted,
              (select choice from votes x where x.proposal_id = p.id and x.member_id = $1) as my_vote,
              exists (select 1 from proposal_voters v where v.proposal_id = p.id and v.member_id = $1 and v.removed_at is null) as i_can_vote
         from proposals p join users u on u.id = p.opened_by
         left join members sm on sm.id = p.subject_member_id left join users su on su.id = sm.user_id
        order by (p.status = 'acik') desc, p.opened_at desc limit 200`,
      [actor.memberId],
    );
  });
}

/**
 * Oy dökümü: oylama açıkken kimin oy kullandığı görünür ama ne oy verdiği görünmez (baskıyı önlemek için);
 * oylama kapanınca her oy, oy veren ve zamanıyla bütün üyelere açıktır.
 */
export async function proposalVotes(actor: Actor, proposalId: string) {
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    const p = await maybeOne<{ status: string }>(db, "select status from proposals where id = $1", [proposalId]);
    if (!p) throw new KafError("bulunamadi", "Teklif bulunamadı.");
    return many<{ member_name: string; removed_reason: string | null; choice: string | null; voted_at: Date | null }>(
      db,
      `select u.full_name as member_name, v.removed_reason,
              case when $2 = 'acik' then null else x.choice end as choice, x.voted_at
         from proposal_voters v join members m on m.id = v.member_id join users u on u.id = m.user_id
         left join votes x on x.proposal_id = v.proposal_id and x.member_id = v.member_id
        where v.proposal_id = $1 order by u.full_name`,
      [proposalId, p.status],
    );
  });
}

export { requireCapability };
