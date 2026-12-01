import ExcelJS from "exceljs";
import { KafError } from "../errors";
import { D, type Dec } from "./money";
import { XLSX_MIME } from "./files";

/**
 * Banka ekstresi okuyucu (CSV ve Excel). Bankaya özel şablon gerekmeden, Türk bankalarında yaygın
 * başlıkları tanır: İşlem tarihi / Tarih, Valör, Açıklama, Tutar veya Borç + Alacak, Bakiye.
 * Okunamayan bir hareket satırı sessizce atlanmaz: dosya satır numarasıyla reddedilir.
 */

export interface ParsedLine {
  row: number;
  bookingDate: string;
  valueDate: string;
  amount: Dec;
  description: string;
  balance: Dec | null;
}

export interface ParseResult {
  lines: ParsedLine[];
  skipped: { row: number; reason: string }[];
  columns: Record<string, string>;
}

type Cell = string | number | Date | null;

const lower = (s: string) => s.toLocaleLowerCase("tr-TR").replace(/\s+/g, " ").trim();

const HEADER_PATTERNS: Record<string, RegExp> = {
  booking: /^(işlem tarihi|islem tarihi|tarih|date|işlem zamanı|tarih\/saat)$/,
  value: /(valör|valor|value date)/,
  description: /(açıklama|aciklama|description|işlem açıklaması|detay)/,
  amount: /^(tutar|işlem tutarı|islem tutari|amount|tutar \(tl\)|işlem tutarı \(tl\))$/,
  debit: /^(borç|borc|çıkan|cikan|borç tutarı|debit)/,
  credit: /^(alacak|giren|alacak tutarı|credit)/,
  balance: /(bakiye|balance)/,
};

function findHeader(rows: Cell[][]): { index: number; cols: Record<string, number> } {
  for (let i = 0; i < Math.min(rows.length, 40); i++) {
    const cols: Record<string, number> = {};
    rows[i]!.forEach((c, j) => {
      if (typeof c !== "string") return;
      const h = lower(c);
      for (const [k, re] of Object.entries(HEADER_PATTERNS)) {
        if (cols[k] === undefined && re.test(h)) {
          // "İşlem tarihi" hem tarih hem valör kalıbına uymasın: valör yalnızca kendi kalıbıyla.
          if (k === "booking" && HEADER_PATTERNS.value!.test(h)) continue;
          cols[k] = j;
          break;
        }
      }
    });
    if (cols.booking !== undefined && (cols.amount !== undefined || (cols.debit !== undefined && cols.credit !== undefined))) {
      return { index: i, cols };
    }
  }
  throw new KafError("ekstre", "Ekstrede başlık satırı bulunamadı. Beklenen sütunlar: Tarih, Açıklama ve Tutar (veya Borç ve Alacak); isteğe bağlı Valör ve Bakiye.");
}

/** Türkçe ve İngilizce biçimli tutar: "1.234,56", "-1.234,56", "1,234.56", "(1.234,56)", "1.234,56-". */
export function parseStatementNumber(v: Cell): Dec | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return new D(v.toString()).toDecimalPlaces(8);
  if (v instanceof Date) return null;
  let s = v.replace(/\s|TL|TRY|₺/gi, "").trim();
  if (s === "" || s === "-") return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (s.endsWith("-")) { neg = true; s = s.slice(0, -1); }
  if (s.startsWith("-")) { neg = !neg; s = s.slice(1); }
  if (s.startsWith("+")) s = s.slice(1);
  if (!/^[0-9.,]+$/.test(s)) throw new KafError("ekstre", `Tutar okunamadı: "${v}"`);
  const lastDot = s.lastIndexOf(".");
  const lastComma = s.lastIndexOf(",");
  let normalized: string;
  if (lastDot >= 0 && lastComma >= 0) {
    normalized = lastComma > lastDot ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  } else if (lastComma >= 0) {
    normalized = (s.match(/,/g)!.length > 1 ? s.replace(/,/g, "") : s.replace(",", "."));
  } else if (lastDot >= 0) {
    const parts = s.split(".");
    // "1.234" ve "1.234.567": binlik ayırıcı. "12.5" / "12.50": ondalık.
    normalized = parts.length > 2 || parts[1]!.length === 3 ? s.replace(/\./g, "") : s;
  } else normalized = s;
  if (!/^\d+(\.\d+)?$/.test(normalized)) throw new KafError("ekstre", `Tutar okunamadı: "${v}"`);
  const d = new D(normalized);
  return neg ? d.negated() : d;
}

export function parseStatementDate(v: Cell): string | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return null;
    return `${v.getUTCFullYear()}-${String(v.getUTCMonth() + 1).padStart(2, "0")}-${String(v.getUTCDate()).padStart(2, "0")}`;
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})(?:[ T].*)?$/);
  let y: number, mo: number, d: number;
  if (m) { d = +m[1]!; mo = +m[2]!; y = +m[3]!; } else {
    m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T].*)?$/);
    if (!m) return null;
    y = +m[1]!; mo = +m[2]!; d = +m[3]!;
  }
  const iso = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const t = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === iso ? iso : null;
}

function decodeText(buf: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf).replace(/^﻿/, "");
  } catch {
    // Türk bankalarının bir kısmı Windows-1254 kodlamasıyla dışa aktarır.
    return new TextDecoder("windows-1254").decode(buf);
  }
}

export function parseCsv(text: string): string[][] {
  const firstLine = text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
  const delim = [";", "\t", ","].map((d) => ({ d, n: firstLine.split(d).length })).sort((a, b) => b.n - a.n)[0]!.d;
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === delim) { row.push(cur); cur = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cur); rows.push(row); row = []; cur = "";
    } else cur += ch;
  }
  if (cur !== "" || row.length) { row.push(cur); rows.push(row); }
  return rows;
}

async function readExcel(buf: Buffer): Promise<Cell[][]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  const ws = wb.worksheets[0];
  if (!ws) throw new KafError("ekstre", "Excel dosyasında sayfa yok.");
  const rows: Cell[][] = [];
  ws.eachRow({ includeEmpty: true }, (r) => {
    const vals: Cell[] = [];
    for (let c = 1; c <= ws.columnCount; c++) {
      const v = r.getCell(c).value as unknown;
      if (v === null || v === undefined) vals.push(null);
      else if (typeof v === "number" || typeof v === "string" || v instanceof Date) vals.push(v);
      else if (typeof v === "object" && v && "result" in v) vals.push((v as { result: Cell }).result ?? null);
      else if (typeof v === "object" && v && "richText" in v) vals.push((v as { richText: { text: string }[] }).richText.map((t) => t.text).join(""));
      else vals.push(String(v));
    }
    rows.push(vals);
  });
  return rows;
}

export async function parseStatement(buf: Buffer, mime: string): Promise<ParseResult> {
  const rows: Cell[][] = mime === XLSX_MIME ? await readExcel(buf) : parseCsv(decodeText(buf));
  const { index, cols } = findHeader(rows);
  const lines: ParsedLine[] = [];
  const skipped: { row: number; reason: string }[] = [];
  const errors: string[] = [];
  for (let i = index + 1; i < rows.length; i++) {
    const r = rows[i]!;
    const rowNo = i + 1;
    const nonEmpty = r.filter((c) => c !== null && String(c).trim() !== "");
    if (nonEmpty.length === 0) continue;
    try {
      const booking = parseStatementDate(r[cols.booking!] ?? null);
      let amount: Dec | null;
      if (cols.amount !== undefined) amount = parseStatementNumber(r[cols.amount] ?? null);
      else {
        const debit = parseStatementNumber(r[cols.debit!] ?? null);
        const credit = parseStatementNumber(r[cols.credit!] ?? null);
        amount = debit === null && credit === null ? null : (credit ?? new D(0)).minus(debit?.abs() ?? new D(0));
      }
      const desc = cols.description !== undefined ? String(r[cols.description] ?? "").trim() : "";
      if (!booking) {
        // Tarihsiz satır: toplam/devir gibi özet satırıysa bildirilir ve atlanır; hareket gibi görünüyorsa dosya reddedilir.
        const text = nonEmpty.map(String).join(" ").toLocaleLowerCase("tr-TR");
        if (/toplam|devir|bakiye|özet|ozet|sayfa/.test(text)) { skipped.push({ row: rowNo, reason: "Özet satırı" }); continue; }
        errors.push(`satır ${rowNo}: tarih okunamadı`);
        continue;
      }
      if (amount === null) { errors.push(`satır ${rowNo}: tutar boş`); continue; }
      if (amount.isZero()) { skipped.push({ row: rowNo, reason: "Tutarı sıfır olan satır" }); continue; }
      if (amount.decimalPlaces() > 2) { errors.push(`satır ${rowNo}: tutarda ikiden fazla ondalık`); continue; }
      const value = cols.value !== undefined ? parseStatementDate(r[cols.value] ?? null) ?? booking : booking;
      const balance = cols.balance !== undefined ? parseStatementNumber(r[cols.balance] ?? null) : null;
      lines.push({ row: rowNo, bookingDate: booking, valueDate: value, amount, description: desc.slice(0, 500), balance });
    } catch (e) {
      errors.push(`satır ${rowNo}: ${e instanceof Error ? e.message : "okunamadı"}`);
    }
  }
  if (errors.length) throw new KafError("ekstre", `Ekstrede okunamayan ${errors.length} satır var; hiçbir satır kaydedilmedi. ${errors.slice(0, 5).join("; ")}${errors.length > 5 ? " …" : ""}`);
  if (lines.length === 0) throw new KafError("ekstre", "Ekstrede hareket satırı bulunamadı.");
  // Bazı bankalar yeniden eskiye sıralar: kronolojik sıraya çevrilir (aynı gün içindeki sıra korunur).
  if (lines[0]!.bookingDate > lines[lines.length - 1]!.bookingDate) lines.reverse();
  const header = rows[index]!;
  const columns = Object.fromEntries(Object.entries(cols).map(([k, j]) => [k, String(header[j] ?? "")]));
  return { lines, skipped, columns };
}
