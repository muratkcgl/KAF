import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { parseCsv, parseStatement, parseStatementDate, parseStatementNumber } from "../src/lib/server/finance/statement-parse";
import { XLSX_MIME, sniffStatementMime } from "../src/lib/server/finance/files";

const n = (v: string) => parseStatementNumber(v)?.toFixed();

describe("Ekstre: tutar ve tarih okuma", () => {
  it("Türkçe ve İngilizce biçimler, eksi işareti, parantez ve sonda eksi", () => {
    expect(n("1.234,56")).toBe("1234.56");
    expect(n("-1.234,56")).toBe("-1234.56");
    expect(n("1,234.56")).toBe("1234.56");
    expect(n("(1.234,56)")).toBe("-1234.56");
    expect(n("1.234,56-")).toBe("-1234.56");
    expect(n("1.234.567")).toBe("1234567");
    expect(n("12.5")).toBe("12.5");
    expect(n("250,00 TL")).toBe("250");
    expect(n("+75,10")).toBe("75.1");
    expect(parseStatementNumber("")).toBeNull();
    expect(() => parseStatementNumber("12a")).toThrow(/okunamadı/);
  });

  it("tarih: gg.aa.yyyy, gg/aa/yyyy, ISO ve saatli; geçersiz gün reddedilir", () => {
    expect(parseStatementDate("05.11.2026")).toBe("2026-11-05");
    expect(parseStatementDate("5/11/2026 14:32")).toBe("2026-11-05");
    expect(parseStatementDate("2026-11-05T10:00:00")).toBe("2026-11-05");
    expect(parseStatementDate("31.02.2026")).toBeNull();
    expect(parseStatementDate(new Date(Date.UTC(2026, 10, 5)))).toBe("2026-11-05");
  });

  it("CSV: ayırıcı tahmini ve tırnak içindeki ayırıcı", () => {
    expect(parseCsv('a;b;c\n1;"x;y";3\n')).toEqual([["a", "b", "c"], ["1", "x;y", "3"]]);
    expect(parseCsv("a,b\r\n1,2")).toEqual([["a", "b"], ["1", "2"]]);
  });
});

describe("Ekstre: dosya okuma", () => {
  it("Tek tutar sütunlu CSV; başlık üstündeki banka bilgileri ve özet satırı atlanır", async () => {
    const csv = [
      "Hesap No;TR00 0000 ****",
      "Dönem;01.11.2026 - 30.11.2026",
      "",
      "İşlem Tarihi;Valör;Açıklama;Tutar;Bakiye",
      "03.11.2026;03.11.2026;FAST KAF-ABCD-EFGH A KUZEN;5.000,00;5.000,00",
      "04.11.2026;04.11.2026;EFT MASRAFI;-7,50;4.992,50",
      ";;Dönem toplamı;4.992,50;",
    ].join("\n");
    const r = await parseStatement(Buffer.from(csv, "utf8"), "text/csv");
    expect(r.lines).toHaveLength(2);
    expect(r.lines[0]!).toMatchObject({ bookingDate: "2026-11-03", valueDate: "2026-11-03", description: "FAST KAF-ABCD-EFGH A KUZEN" });
    expect(r.lines[0]!.amount.toFixed()).toBe("5000");
    expect(r.lines[1]!.amount.toFixed()).toBe("-7.5");
    expect(r.lines[1]!.balance!.toFixed()).toBe("4992.5");
    expect(r.skipped).toEqual([{ row: 7, reason: "Özet satırı" }]);
  });

  it("Borç ve Alacak sütunlu, Windows-1254 kodlu, yeniden eskiye sıralı CSV kronolojik okunur", async () => {
    const csv = ["Tarih;Açıklama;Borç;Alacak;Bakiye", "05.11.2026;ÖDEME ŞİRKETİ;100,00;;900,00", "02.11.2026;GELEN HAVALE İĞDE;;1.000,00;1.000,00"].join("\r\n");
    // Windows-1254: Ö=0xD6, Ş=0xDE, İ=0xDD, Ğ=0xD0, ç=0xE7
    const enc = Buffer.from([...csv].map((ch) => ({ "Ö": 0xd6, "Ş": 0xde, "İ": 0xdd, "Ğ": 0xd0, "ç": 0xe7, "Ç": 0xc7, "ı": 0xfd } as Record<string, number>)[ch] ?? ch.charCodeAt(0)));
    const r = await parseStatement(enc, "text/csv");
    expect(r.lines.map((l) => l.bookingDate)).toEqual(["2026-11-02", "2026-11-05"]);
    expect(r.lines[0]!.amount.toFixed()).toBe("1000");
    expect(r.lines[1]!.amount.toFixed()).toBe("-100");
    expect(r.lines[1]!.description).toBe("ÖDEME ŞİRKETİ");
    expect(r.lines[0]!.description).toBe("GELEN HAVALE İĞDE");
  });

  it("Okunamayan hareket satırı varsa dosyanın tamamı reddedilir", async () => {
    const csv = "Tarih;Açıklama;Tutar\n03.11.2026;A;100,00\nbozuk;B;200,00\n04.11.2026;C;12x\n";
    await expect(parseStatement(Buffer.from(csv), "text/csv")).rejects.toThrow(/okunamayan 2 satır/);
  });

  it("Kuruştan küçük tutar reddedilir; başlıksız dosya anlaşılır bir hatayla reddedilir", async () => {
    await expect(parseStatement(Buffer.from("Tarih;Tutar\n03.11.2026;1,005\n"), "text/csv")).rejects.toThrow(/ikiden fazla ondalık/);
    await expect(parseStatement(Buffer.from("a;b\n1;2\n"), "text/csv")).rejects.toThrow(/başlık satırı bulunamadı/);
  });

  it("Excel (.xlsx): tarih hücreleri ve sayı hücreleri okunur", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Hareketler");
    ws.addRow(["Müşteri", "MASKELİ"]);
    ws.addRow(["Tarih", "Açıklama", "Tutar", "Bakiye"]);
    ws.addRow([new Date(Date.UTC(2026, 10, 3)), "KAF-ABCD-EFGH", 5000, 5000]);
    ws.addRow([new Date(Date.UTC(2026, 10, 4)), "Masraf", -7.5, 4992.5]);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    expect(sniffStatementMime(buf)).toBe(XLSX_MIME);
    const r = await parseStatement(buf, XLSX_MIME);
    expect(r.lines.map((l) => [l.bookingDate, l.amount.toFixed(), l.balance!.toFixed()])).toEqual([["2026-11-03", "5000", "5000"], ["2026-11-04", "-7.5", "4992.5"]]);
  });
});
