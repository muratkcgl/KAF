import ExcelJS from "exceljs";
import type { ReportModel } from "./model";

/**
 * Rapor modelinden Excel. Her bölüm ayrı sayfadır. Hücreler ekrandaki biçimlenmiş metinle aynıdır; ayrıca para
 * sütunlarında hesaplama yapılabilsin diye "TL" ile biten sütunlara sayısal değer de yazılır (kuruş hassasiyetinde).
 */
export async function renderXlsx(m: ReportModel): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "KAF";
  const used = new Set<string>();
  for (const s of m.sections) {
    let name = s.title.replace(/[\\/?*[\]:]/g, " ").slice(0, 31).trim();
    for (let i = 2; used.has(name); i++) name = `${s.title.slice(0, 27).trim()} ${i}`;
    used.add(name);
    const ws = wb.addWorksheet(name);
    ws.addRow([m.title]).font = { bold: true, size: 13 };
    ws.addRow([m.subtitle]);
    ws.addRow([]);
    const header = ws.addRow(s.columns);
    header.font = { bold: true };
    for (const r of s.rows) {
      const row = ws.addRow(r.map((c, i) => (s.numeric[i] && /\(TL\)$/.test(s.columns[i] ?? "") ? toNumberOrText(c) : c)));
      r.forEach((_, i) => {
        if (s.numeric[i]) {
          const cell = row.getCell(i + 1);
          cell.alignment = { horizontal: "right" };
          if (typeof cell.value === "number") cell.numFmt = "#,##0.00";
        }
      });
    }
    if (s.note) {
      ws.addRow([]);
      ws.addRow([s.note]).font = { italic: true, size: 9 };
    }
    ws.columns.forEach((c, i) => { c.width = i === 0 ? 40 : 20; });
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** "1.234,56" → 1234.56 (kuruş düzeyinde ikili kayan sayı hatası oluşmaz; değer metinden okunur). */
function toNumberOrText(c: string): number | string {
  if (!/^-?[\d.]+,\d{2}$/.test(c)) return c;
  return Number(c.replace(/\./g, "").replace(",", "."));
}
