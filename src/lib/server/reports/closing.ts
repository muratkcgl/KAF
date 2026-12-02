import { tekKullanici } from "../desktop/mode";
import { createHash } from "node:crypto";
import { z } from "zod";
import { audit } from "../audit";
import { requireStepUp } from "../auth/session";
import { requireActiveMember, requireCapability } from "../authz/roles";
import { now } from "../clock";
import { many, maybeOne, one, withDb, withTx, type Db } from "../db";
import { KafError, YetkiHatasi } from "../errors";
import { notify } from "../notify";
import type { Actor } from "../actor";
import { dayHasEnded, todayIstanbul } from "../finance/dates";
import { loadFileContent, storeFile } from "../finance/files";
import { lockFinance } from "../finance/ledger";
import { freezeNav } from "../finance/nav";
import { buildReport, canonicalJson, monthEnd, reportFingerprint, type ReportData } from "./build";
import { reportModel } from "./model";
import { renderPdf } from "./pdf";
import { REPORT_RESPONSE_DAYS, SILENCE_COUNTS_AS_APPROVAL } from "./settings";

/**
 * Aylık kapanış (talimat Madde 19, Madde 16 kararı):
 * 1. Ana yönetici ay bittikten sonra raporu sunar: ay sonu NAV'ı kesinleşir, bütün mutabakat denetimleri "geçti" olmalıdır
 *    (uyarı da engeller), rapor verisi ve PDF'i saklanır, dönem "kapanışta" olur (o aya yeni kayıt yazılamaz).
 * 2. Rapor, sunulduğu anda aktif olan bütün üyelere gider. Her üye onaylar veya gerekçesiyle reddeder.
 * 3. Bir ret raporu "reddedildi" yapar ve dönemi yeniden açar; yönetici inceleyip düzeltir ve yeni sürüm sunar.
 *    Ret gerekçeleri ve eski sürümler silinmez.
 * 4. Cevap süresi 14 gündür; süre dolunca cevap vermeyen üye onaylamış sayılır (kullanıcı kararı, 2026-12-01).
 * 5. Herkes onaylayınca ana yönetici dönemi kapatır: denetimler yeniden çalışır ve rakamların sunulan raporla aynı olduğu
 *    doğrulanır; onay listesiyle birlikte PDF arşivlenir; dönem kilitlenir. Kapalı döneme kayıt eklenemez.
 * Kurallar veritabanında da denetlenir (göç 0006).
 */

const DAY = 24 * 3600_000;
const MONTH = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Ay seçin (YYYY-AA).");

export interface MonthlyReportRow {
  id: string;
  month: string;
  version: number;
  status: "sunuldu" | "reddedildi" | "geri_cekildi" | "onaylandi";
  submitted_at: Date;
  submitted_by_name: string;
  respond_by: Date;
  silence_counts: boolean;
  decided_at: Date | null;
  withdraw_reason: string | null;
  pdf_file_id: string;
  archive_file_id: string | null;
  responders: number;
  approved: number;
  rejected: number;
  period_status: string;
  my_decision: string | null;
  i_can_respond: boolean;
}

function sha256(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

async function pendingWork(db: Db, end: string): Promise<string[]> {
  const r = await one<Record<string, number>>(
    db,
    `select
       (select count(*)::int from deposit_notices where status in ('bildirildi', 'onaylandi') and declared_date <= $1) as katki,
       (select count(*)::int from withdrawal_requests where status = 'onaylandi' and nav_date <= $1) as cekim,
       (select count(*)::int from payouts where status = 'onay_bekliyor' and value_date <= $1) as odeme,
       (select count(*)::int from expenses where status = 'onay_bekliyor' and expense_date <= $1) as gider,
       (select count(*)::int from incomes where status = 'onay_bekliyor' and income_date <= $1) as gelir,
       (select count(*)::int from investment_contributions where status = 'onay_bekliyor' and value_date <= $1) as ek_katki,
       (select count(*)::int from investment_refunds where status = 'onay_bekliyor' and value_date <= $1) as iade,
       (select count(*)::int from investment_settlements where status = 'bekliyor' and value_date <= $1) as yatirim_payi`,
    [end],
  );
  const names: Record<string, string> = {
    katki: "birime dönüşmemiş katkı bildirimi", cekim: "sonuçlanmamış çekim talebi", odeme: "onay bekleyen üye ödemesi", gider: "onay bekleyen gider",
    gelir: "onay bekleyen gelir", ek_katki: "onay bekleyen ek katkı", iade: "onay bekleyen ek katkı iadesi", yatirim_payi: "birime dönüşmemiş yatırım satış payı",
  };
  return Object.entries(r).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${names[k]}`);
}

function checksText(d: ReportData): string[] {
  return d.checks.filter((c) => c.status !== "gecti").map((c) => `${c.label}${c.detail ? ` (${c.detail})` : ""}`);
}

/** Ana yönetici bir ayın raporunu sunar (veya reddedilen/geri çekilen raporun yeni sürümünü). */
export async function submitMonthlyReport(actor: Actor, rawMonth: string): Promise<string> {
  const month = MONTH.parse(rawMonth);
  const first = `${month}-01`;
  const end = monthEnd(first);
  return withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    await requireStepUp(db, actor);
    await lockFinance(db);
    if (!dayHasEnded(end)) throw new KafError("ay_bitmedi", `${month} ayı henüz bitmedi; rapor ay bittikten sonra sunulur.`);
    await db.query("insert into periods (month) values ($1) on conflict do nothing", [first]);
    const period = await one<{ status: string }>(db, "select status from periods where month = $1 for update", [first]);
    if (period.status === "kapali") throw new KafError("donem_kapali", `${month} dönemi zaten kapandı.`);
    if (period.status === "kapanista") throw new KafError("sunuldu", `${month} raporu zaten üye onayında. Değişiklik gerekiyorsa önce geri çekin.`);
    const open = await many<{ month: string }>(db, "select to_char(month, 'YYYY-MM') as month from periods where month < $1 and status <> 'kapali' order by month", [first]);
    if (open.length) throw new KafError("onceki_ay", `Önce önceki aylar kapanmalı: ${open.map((o) => o.month).join(", ")}.`);
    const pending = await pendingWork(db, end);
    if (pending.length) throw new KafError("bekleyen_islem", `Ay sonuna kadar sonuçlanmamış işlemler var: ${pending.join("; ")}. Rapor bunlar sonuçlanınca sunulur.`);
    const snap = await freezeNav(db, end, actor.userId);
    const data = await buildReport(db, first, end);
    const problems = checksText(data);
    if (problems.length) throw new KafError("mutabakat", `Mutabakat tamam değil, rapor sunulamaz: ${problems.join("; ")}.`);
    if (!data.bridge.balanced) throw new KafError("mutabakat", "NAV değişiminin kaynakları bitiş NAV'ına eşit değil; rapor sunulamaz.");
    const json = canonicalJson(data);
    const version = (await one<{ v: number }>(db, "select coalesce(max(version), 0)::int + 1 as v from monthly_reports where month = $1", [first])).v;
    const single = await tekKullanici(db);
    const pdf = await renderPdf(reportModel(data, "aylik"), { footerLines: [`Sürüm ${version}. ${single ? "Kapanış için hazırlandı; dönem henüz kapanmadı." : "Üye onayına sunuldu; henüz onaylanmadı."}`] });
    const pdfId = await storeFile(db, actor.userId, { data: pdf, originalName: `KAF-aylik-rapor-${month}-s${version}.pdf`, purpose: "aylik_rapor" });
    const at = now();
    const respondBy = new Date(at.getTime() + REPORT_RESPONSE_DAYS * DAY);
    const r = await one<{ id: string }>(
      db,
      `insert into monthly_reports (month, version, data, data_sha256, nav_snapshot_id, pdf_file_id, submitted_by, submitted_at, respond_by, silence_counts)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning id`,
      [first, version, json, sha256(json), snap.id, pdfId, actor.userId, at, respondBy, SILENCE_COUNTS_AS_APPROVAL],
    );
    // Masaüstü biçiminde üyeler programa girmez: cevap listesi boş kalır, dönemi fon yöneticisi kapatır.
    const responders = single ? [] : await many<{ id: string; user_id: string }>(
      db, "select m.id, m.user_id from members m join users u on u.id = m.user_id where m.status = 'aktif' and u.status = 'aktif' order by m.id",
    );
    for (const m of responders) await db.query("insert into report_responders (report_id, member_id) values ($1, $2)", [r.id, m.id]);
    await db.query("update periods set status = 'kapanista' where month = $1", [first]);
    await audit(db, {
      actorUserId: actor.userId, actorIp: actor.ip, action: "aylik_rapor_sunuldu", entityType: "monthly_report", entityId: r.id,
      newValue: { month, version, nav: data.closing.nav, responders: responders.length, respond_by: respondBy.toISOString(), sha256: sha256(json).toString("hex") },
    });
    const deadline = respondBy.toLocaleDateString("tr-TR", { timeZone: "Europe/Istanbul" });
    for (const m of responders) {
      await notify(db, m.user_id, {
        kind: "aylik_rapor", title: `${month} aylık raporu onayınızı bekliyor`,
        body: `Raporu inceleyip onaylayın veya gerekçesiyle reddedin. Son gün ${deadline}; ${SILENCE_COUNTS_AS_APPROVAL ? "süre içinde cevap vermezseniz onaylamış sayılırsınız." : "herkes onaylamadan dönem kapanmaz."}`,
        email: true,
      });
    }
    return r.id;
  });
}

/** Süresi dolan raporlarda cevap vermeyen üyeleri "sessiz onay" olarak kaydeder (kural izin veriyorsa). */
export async function maintainReports(db: Db, userId: string): Promise<void> {
  const at = now();
  const due = await many<{ id: string; month: string }>(
    db, "select id, to_char(month, 'YYYY-MM') as month from monthly_reports where status = 'sunuldu' and silence_counts and respond_by <= $1", [at],
  );
  for (const r of due) {
    const silent = await many<{ member_id: string }>(
      db,
      `select v.member_id from report_responders v where v.report_id = $1 and v.removed_at is null
          and not exists (select 1 from report_responses x where x.report_id = v.report_id and x.member_id = v.member_id)`,
      [r.id],
    );
    for (const s of silent) {
      await db.query("insert into report_responses (report_id, member_id, decision, responded_at, recorded_by) values ($1, $2, 'sessiz_onay', $3, $4)", [r.id, s.member_id, at, userId]);
    }
    if (silent.length) {
      await audit(db, { actorUserId: userId, actorIp: null, action: "aylik_rapor_sessiz_onay", entityType: "monthly_report", entityId: r.id, newValue: { month: r.month, members: silent.length } });
      await notifyIfAllApproved(db, r.id);
    }
  }
}

async function notifyIfAllApproved(db: Db, reportId: string): Promise<void> {
  const r = await one<{ waiting: number; month: string; submitted_by: string }>(
    db,
    `select (select count(*)::int from report_responders v where v.report_id = r.id and v.removed_at is null
               and not exists (select 1 from report_responses x where x.report_id = v.report_id and x.member_id = v.member_id and x.decision in ('onay', 'sessiz_onay'))) as waiting,
            to_char(r.month, 'YYYY-MM') as month, r.submitted_by
       from monthly_reports r where r.id = $1`,
    [reportId],
  );
  if (r.waiting === 0) {
    await notify(db, r.submitted_by, { kind: "aylik_rapor", title: `${r.month} raporu bütün üyelerce onaylandı`, body: "Dönemi Raporlar ekranından kapatabilirsiniz.", email: true });
  }
}

/** Üye raporu onaylar veya gerekçesiyle reddeder. Cevap değiştirilemez. */
export async function respondToReport(actor: Actor, reportId: string, rawDecision: string, rawReason?: string): Promise<"onay" | "red"> {
  const decision = z.enum(["onay", "red"], { message: "Onay veya ret seçin." }).parse(rawDecision);
  const reason = decision === "red" ? z.string().trim().min(3, "Ret gerekçesini yazın.").max(2000).parse(rawReason ?? "") : null;
  return withTx(async (db) => {
    await requireActiveMember(db, actor);
    await requireStepUp(db, actor);
    await lockFinance(db);
    await maintainReports(db, actor.userId);
    const r = await maybeOne<{ id: string; status: string; month: string; respond_by: Date; submitted_by: string }>(
      db, "select id, status, to_char(month, 'YYYY-MM') as month, respond_by, submitted_by from monthly_reports where id = $1 for update", [reportId],
    );
    if (!r || r.status !== "sunuldu") throw new KafError("kapali", "Bu rapor cevaba açık değil.");
    if (now().getTime() > r.respond_by.getTime()) throw new KafError("sure", "Cevap süresi doldu.");
    if (!(await maybeOne(db, "select 1 from report_responders where report_id = $1 and member_id = $2 and removed_at is null", [reportId, actor.memberId]))) {
      throw new YetkiHatasi("Bu raporun cevap listesinde değilsiniz (liste rapor sunulduğunda belirlenir).");
    }
    if (await maybeOne(db, "select 1 from report_responses where report_id = $1 and member_id = $2", [reportId, actor.memberId])) {
      throw new KafError("cevaplandi", "Bu rapora cevap verdiniz; cevap değiştirilemez.");
    }
    const at = now();
    await db.query(
      "insert into report_responses (report_id, member_id, decision, reason, responded_at, recorded_by) values ($1, $2, $3, $4, $5, $6)",
      [reportId, actor.memberId, decision, reason, at, actor.userId],
    );
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: decision === "onay" ? "aylik_rapor_onaylandi" : "aylik_rapor_reddedildi", entityType: "monthly_report", entityId: reportId, reason });
    if (decision === "red") {
      await db.query("update monthly_reports set status = 'reddedildi', decided_at = $2 where id = $1", [reportId, at]);
      await db.query("update periods set status = 'acik' where month = $1::date", [`${r.month}-01`]);
      const all = await many<{ user_id: string }>(db, "select m.user_id from report_responders v join members m on m.id = v.member_id where v.report_id = $1", [reportId]);
      for (const u of all) {
        await notify(db, u.user_id, { kind: "aylik_rapor", title: `${r.month} raporu reddedildi`, body: `Gerekçe: ${reason}. Yönetici inceleyip yeniden sunacak.`, email: u.user_id === r.submitted_by });
      }
    } else {
      await notifyIfAllApproved(db, reportId);
    }
    return decision;
  });
}

/** Ana yönetici, sunduğu raporu düzeltme yapmak için geri çeker; dönem yeniden açılır. */
export async function withdrawReport(actor: Actor, reportId: string, rawReason: string): Promise<void> {
  const reason = z.string().trim().min(3, "Gerekçe yazın.").max(500).parse(rawReason);
  await withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    await requireStepUp(db, actor);
    await lockFinance(db);
    const r = await maybeOne<{ month: string }>(db, "select to_char(month, 'YYYY-MM') as month from monthly_reports where id = $1 and status = 'sunuldu' for update", [reportId]);
    if (!r) throw new KafError("bulunamadi", "Geri çekilebilecek rapor bulunamadı.");
    await db.query("update monthly_reports set status = 'geri_cekildi', decided_at = $2, withdraw_reason = $3 where id = $1", [reportId, now(), reason]);
    await db.query("update periods set status = 'acik' where month = $1::date", [`${r.month}-01`]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "aylik_rapor_geri_cekildi", entityType: "monthly_report", entityId: reportId, reason });
    const all = await many<{ user_id: string }>(db, "select m.user_id from report_responders v join members m on m.id = v.member_id where v.report_id = $1", [reportId]);
    for (const u of all) await notify(db, u.user_id, { kind: "aylik_rapor", title: `${r.month} raporu geri çekildi`, body: `Gerekçe: ${reason}. Düzeltilmiş rapor yeniden sunulacak.` });
  });
}

/**
 * Dönemi kapatır. Bütün üyeler onaylamış (veya süre sonunda onaylamış sayılmış) olmalı; mutabakat denetimleri
 * yeniden çalışır ve hepsi "geçti" olmalı; defterden yeniden üretilen rakamlar sunulan raporla aynı olmalı.
 */
export async function closePeriod(actor: Actor, reportId: string): Promise<void> {
  await withTx(async (db) => {
    await requireCapability(db, actor, "fon_yonetimi");
    await requireStepUp(db, actor);
    await lockFinance(db);
    await maintainReports(db, actor.userId);
    const r = await maybeOne<{ id: string; month: string; version: number; status: string; data: ReportData; data_sha256: Buffer }>(
      db, "select id, to_char(month, 'YYYY-MM') as month, version, status, data, data_sha256 from monthly_reports where id = $1 for update", [reportId],
    );
    if (!r || r.status !== "sunuldu") throw new KafError("durum", "Kapatılabilecek rapor bulunamadı.");
    const responses = await many<{ name: string; decision: string | null; responded_at: Date | null }>(
      db,
      `select u.full_name as name, x.decision, x.responded_at from report_responders v join members m on m.id = v.member_id join users u on u.id = m.user_id
         left join report_responses x on x.report_id = v.report_id and x.member_id = v.member_id
        where v.report_id = $1 and v.removed_at is null order by u.full_name`,
      [reportId],
    );
    const waiting = responses.filter((x) => x.decision !== "onay" && x.decision !== "sessiz_onay");
    if (waiting.length) throw new KafError("onay_eksik", `Bütün üyelerin onayı olmadan dönem kapanmaz. Bekleyen: ${waiting.map((w) => w.name).join(", ")}.`);
    const first = `${r.month}-01`;
    const fresh = await buildReport(db, first, monthEnd(first));
    const problems = checksText(fresh);
    if (problems.length) throw new KafError("mutabakat", `Mutabakat bozuk, kapanış reddedildi: ${problems.join("; ")}. Raporu geri çekip sorunu giderin ve yeniden sunun.`);
    if (!sha256(canonicalJson(r.data)).equals(r.data_sha256)) throw new KafError("butunluk", "Saklanan rapor verisinin özeti tutmuyor; kapanış yapılmadı.");
    if (reportFingerprint(fresh) !== reportFingerprint(r.data)) {
      throw new KafError("degisti", "Rapor sunulduktan sonra bu aya ait rakamlar değişti (ör. yeni ekstre). Raporu geri çekip yeniden sunun; üyeler yeni sürümü onaylamalı.");
    }
    const lines = responses.map((x) => `${x.name}: ${x.decision === "onay" ? "onayladı" : "süre içinde cevap vermedi, onaylamış sayıldı"} (${x.responded_at?.toLocaleString("tr-TR", { timeZone: "Europe/Istanbul" })})`);
    const at = now();
    if (!responses.length) {
      const who = await one<{ full_name: string }>(db, "select full_name from users where id = $1", [actor.userId]);
      lines.push(`Fon yöneticisi ${who.full_name} tarafından kapatıldı; rapor üyelere PDF olarak gönderilir.`);
    }
    lines.push(`Sürüm ${r.version}. Dönem ${at.toLocaleString("tr-TR", { timeZone: "Europe/Istanbul" })} tarihinde kapatıldı. Rapor verisinin SHA-256 özeti: ${r.data_sha256.toString("hex")}`);
    const pdf = await renderPdf(reportModel(r.data, "aylik"), { footerLines: lines });
    const archiveId = await storeFile(db, actor.userId, { data: pdf, originalName: `KAF-aylik-rapor-${r.month}-arsiv.pdf`, purpose: "aylik_rapor" });
    await db.query("update monthly_reports set status = 'onaylandi', decided_at = $2, archive_file_id = $3 where id = $1", [reportId, at, archiveId]);
    await db.query("update periods set status = 'kapali', closed_at = $2, closed_by = $3, report_id = $4 where month = $1::date", [first, at, actor.userId, reportId]);
    await audit(db, { actorUserId: actor.userId, actorIp: actor.ip, action: "donem_kapandi", entityType: "period", entityId: reportId, newValue: { month: r.month, version: r.version, archive_file_id: archiveId } });
    const all = await many<{ user_id: string }>(db, "select m.user_id from report_responders v join members m on m.id = v.member_id where v.report_id = $1", [reportId]);
    for (const u of all) await notify(db, u.user_id, { kind: "aylik_rapor", title: `${r.month} dönemi kapandı`, body: "Onaylanan rapor PDF olarak arşivlendi. Bu aya ait kayıtlar artık değiştirilemez." });
  });
}

/** Ayrılan veya vefat sürecine giren üye açık raporların cevap listesinden çıkarılır. */
export async function removeResponderFromOpenReports(db: Db, memberId: string, reason: string, userId: string): Promise<void> {
  const rows = await many<{ report_id: string }>(
    db,
    `update report_responders v set removed_at = $2, removed_reason = $3 from monthly_reports r
      where r.id = v.report_id and r.status = 'sunuldu' and v.member_id = $1 and v.removed_at is null
        and not exists (select 1 from report_responses x where x.report_id = v.report_id and x.member_id = v.member_id)
     returning v.report_id`,
    [memberId, now(), reason],
  );
  for (const r of rows) await notifyIfAllApproved(db, r.report_id);
  void userId;
}

export async function listMonthlyReports(actor: Actor): Promise<MonthlyReportRow[]> {
  await withTx(async (db) => {
    await requireActiveMember(db, actor);
    await lockFinance(db);
    await maintainReports(db, actor.userId);
  });
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    return many<MonthlyReportRow>(
      db,
      `select r.id, to_char(r.month, 'YYYY-MM') as month, r.version, r.status, r.submitted_at, u.full_name as submitted_by_name, r.respond_by, r.silence_counts,
              r.decided_at, r.withdraw_reason, r.pdf_file_id, r.archive_file_id, p.status as period_status,
              (select count(*)::int from report_responders v where v.report_id = r.id and v.removed_at is null) as responders,
              (select count(*)::int from report_responses x join report_responders v on v.report_id = x.report_id and v.member_id = x.member_id and v.removed_at is null
                where x.report_id = r.id and x.decision in ('onay', 'sessiz_onay')) as approved,
              (select count(*)::int from report_responses x where x.report_id = r.id and x.decision = 'red') as rejected,
              (select decision from report_responses x where x.report_id = r.id and x.member_id = $1) as my_decision,
              exists (select 1 from report_responders v where v.report_id = r.id and v.member_id = $1 and v.removed_at is null) as i_can_respond
         from monthly_reports r join users u on u.id = r.submitted_by join periods p on p.month = r.month
        order by r.month desc, r.version desc limit 120`,
      [actor.memberId],
    );
  });
}

export async function monthlyReportDetail(actor: Actor, reportId: string) {
  if (!/^[0-9a-f-]{36}$/.test(reportId)) return null;
  await withTx(async (db) => {
    await requireActiveMember(db, actor);
    await lockFinance(db);
    await maintainReports(db, actor.userId);
  });
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    const r = await maybeOne<{ id: string; month: string; version: number; status: string; data: ReportData; data_sha256: Buffer; respond_by: Date; submitted_at: Date; decided_at: Date | null; withdraw_reason: string | null; pdf_file_id: string; archive_file_id: string | null; silence_counts: boolean }>(
      db,
      `select id, to_char(month, 'YYYY-MM') as month, version, status, data, data_sha256, respond_by, submitted_at, decided_at, withdraw_reason, pdf_file_id, archive_file_id, silence_counts
         from monthly_reports where id = $1`,
      [reportId],
    );
    if (!r) return null;
    const responses = await many<{ member_id: string; name: string; decision: string | null; reason: string | null; responded_at: Date | null; removed_reason: string | null }>(
      db,
      `select v.member_id, u.full_name as name, x.decision, x.reason, x.responded_at, v.removed_reason
         from report_responders v join members m on m.id = v.member_id join users u on u.id = m.user_id
         left join report_responses x on x.report_id = v.report_id and x.member_id = v.member_id
        where v.report_id = $1 order by u.full_name`,
      [reportId],
    );
    return { ...r, sha256: r.data_sha256.toString("hex"), responses };
  });
}

/** Aylık rapor PDF'i (sunulan veya arşiv). Rapor PDF'leri bütün üyelere açıktır. */
export async function monthlyReportPdf(actor: Actor, reportId: string, archive: boolean): Promise<{ data: Buffer; name: string }> {
  const f = await withDb(async (db) => {
    await requireActiveMember(db, actor);
    return maybeOne<{ storage_key: string; original_name: string }>(
      db,
      `select f.storage_key, f.original_name from monthly_reports r join files f on f.id = case when $2 then r.archive_file_id else r.pdf_file_id end where r.id = $1`,
      [reportId, archive],
    );
  });
  if (!f) throw new KafError("bulunamadi", "Rapor dosyası bulunamadı.");
  return { data: await loadFileContent(f.storage_key), name: f.original_name };
}

/** Raporlanabilecek son ay: bitmiş en son ay. */
export function lastEndedMonth(): string {
  const t = todayIstanbul();
  const d = new Date(Date.UTC(Number(t.slice(0, 4)), Number(t.slice(5, 7)) - 2, 1));
  return d.toISOString().slice(0, 7);
}
