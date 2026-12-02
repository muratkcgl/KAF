import path from "node:path";
import PDFDocument from "pdfkit";
import type { ReportModel } from "./model";

/**
 * Rapor modelinden PDF (A4 yatay). Türkçe karakterler için DejaVu Sans gömülür (serbest lisans, assets/fonts).
 * Hücreler modeldeki metinle aynen yazılır; rakamlar ekrandakiyle aynıdır.
 */
const FONT = path.join(process.cwd(), "assets/fonts/DejaVuSans.ttf");
const BOLD = path.join(process.cwd(), "assets/fonts/DejaVuSans-Bold.ttf");

export interface PdfExtra {
  /** Raporun sonuna eklenecek ek bölümler (ör. aylık kapanışta üye onayları). */
  footerLines?: string[];
}

export async function renderPdf(m: ReportModel, extra: PdfExtra = {}): Promise<Buffer> {
  const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 36, info: { Title: m.title, Author: "KAF", Producer: "KAF" } });
  doc.registerFont("kaf", FONT);
  doc.registerFont("kaf-bold", BOLD);
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const left = doc.page.margins.left;
  const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const bottom = () => doc.page.height - doc.page.margins.bottom;

  doc.font("kaf-bold").fontSize(15).text(m.title, left, doc.y, { width });
  doc.font("kaf").fontSize(9).fillColor("#444").text(m.subtitle, { width }).fillColor("#000");
  doc.moveDown(0.6);

  for (const s of m.sections) {
    if (doc.y > bottom() - 60) doc.addPage();
    doc.font("kaf-bold").fontSize(11).text(s.title, left, doc.y, { width });
    doc.moveDown(0.2);
    const n = s.columns.length;
    // Sütun genişlikleri: metin sütunları daha geniş.
    const weights = s.columns.map((_, i) => (s.numeric[i] ? 1 : i === 0 ? 2.2 : 1.3));
    const total = weights.reduce((a, b) => a + b, 0);
    const widths = weights.map((w) => (w / total) * width);
    const drawRow = (cells: string[], bold: boolean) => {
      doc.font(bold ? "kaf-bold" : "kaf").fontSize(8);
      const heights = cells.map((c, i) => doc.heightOfString(c || " ", { width: widths[i]! - 6 }));
      const h = Math.max(...heights) + 4;
      if (doc.y + h > bottom()) {
        doc.addPage();
        if (!bold) drawRow(s.columns, true);
        doc.font("kaf").fontSize(8);
      }
      const y = doc.y;
      let x = left;
      for (let i = 0; i < n; i++) {
        doc.text(cells[i] ?? "", x + 3, y + 2, { width: widths[i]! - 6, align: s.numeric[i] ? "right" : "left" });
        x += widths[i]!;
      }
      doc.moveTo(left, y + h).lineTo(left + width, y + h).lineWidth(0.3).strokeColor("#bbb").stroke();
      doc.x = left;
      doc.y = y + h;
    };
    drawRow(s.columns, true);
    for (const r of s.rows) drawRow(r, false);
    if (s.note) {
      doc.moveDown(0.3);
      doc.font("kaf").fontSize(7.5).fillColor("#444").text(s.note, left, doc.y, { width }).fillColor("#000");
    }
    doc.moveDown(0.9);
  }
  if (extra.footerLines?.length) {
    if (doc.y > bottom() - 80) doc.addPage();
    doc.font("kaf-bold").fontSize(11).text("Üye onayları", left, doc.y, { width });
    doc.font("kaf").fontSize(8.5);
    for (const l of extra.footerLines) doc.text(l, left, doc.y, { width });
  }
  doc.moveDown(1);
  doc.font("kaf").fontSize(7).fillColor("#666").text(
    "KAF lisanslı bir yatırım fonu veya finansal kuruluş değildir; bu rapor üyeler arası bilgilendirme içindir. Hukuki ve vergisel konularda hukukçu ve mali müşavir görüşü alınmalıdır.",
    left, doc.y, { width },
  );
  doc.end();
  return done;
}
