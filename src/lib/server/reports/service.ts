import { requireActiveMember } from "../authz/roles";
import { maybeOne, withDb } from "../db";
import { KafError } from "../errors";
import type { Actor } from "../actor";
import { isIsoDate, todayIstanbul } from "../finance/dates";
import { buildReport, type ReportData } from "./build";
import { isReportKind, rangeFor, reportModel, type ReportKind, type ReportModel } from "./model";

export interface ReportRequest {
  kind: string;
  month?: string;
  from?: string;
  to?: string;
  memberId?: string;
}

/** İstenen rapor (bütün aktif üyeler görebilir; şeffaflık). Bitiş tarihi bugünden ileri olamaz. */
export async function adhocReport(actor: Actor, req: ReportRequest): Promise<{ kind: ReportKind; data: ReportData; model: ReportModel }> {
  if (!isReportKind(req.kind)) throw new KafError("tur", "Rapor türünü seçin.");
  const kind = req.kind;
  const range = rangeFor(kind, req);
  if (!isIsoDate(range.from) || !isIsoDate(range.to) || range.from > range.to) throw new KafError("tarih", "Tarih aralığı geçersiz.");
  const today = todayIstanbul();
  const to = range.to > today ? today : range.to;
  if (range.from > today) throw new KafError("tarih", "Rapor başlangıcı gelecekte olamaz.");
  return withDb(async (db) => {
    await requireActiveMember(db, actor);
    let memberName: string | undefined;
    if (kind === "uye") {
      if (!req.memberId || !/^[0-9a-f-]{36}$/.test(req.memberId)) throw new KafError("uye", "Üye seçin.");
      const m = await maybeOne<{ full_name: string }>(db, "select u.full_name from members m join users u on u.id = m.user_id where m.id = $1", [req.memberId]);
      if (!m) throw new KafError("uye", "Üye bulunamadı.");
      memberName = m.full_name;
    }
    const data = await buildReport(db, range.from, to);
    return { kind, data, model: reportModel(data, kind, { memberId: req.memberId, memberName }) };
  });
}
