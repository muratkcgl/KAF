import { D, formatTl } from "../finance/money";
import { addDays } from "../finance/dates";
import { KafError } from "../errors";
import type { ReportData } from "./build";

/**
 * Raporun gösterim modeli: başlık ve tablolar, hücreler biçimlenmiş metin. Ekran, PDF ve Excel aynı modelden üretilir;
 * böylece PDF'teki rakamlar ekrandakiyle birebir aynıdır (testte otomatik karşılaştırılır).
 */

export const REPORT_KINDS = {
  aylik: "Aylık rapor",
  uc_aylik: "Üç aylık rapor",
  alti_aylik: "Altı aylık rapor",
  yillik: "Yıllık rapor",
  ozel: "Özel tarih aralığı raporu",
  uye: "Üye bazlı rapor",
  varlik: "Varlık bazlı rapor",
  yatirim: "Yatırım bazlı rapor",
  performans: "Genel fon performans raporu",
  katki_cekim: "Katkı ve çekim raporu",
  kar_zarar: "Kâr/zarar raporu",
  banka: "Banka mutabakat raporu",
} as const;
export type ReportKind = keyof typeof REPORT_KINDS;

export function isReportKind(k: string): k is ReportKind {
  return Object.prototype.hasOwnProperty.call(REPORT_KINDS, k);
}

export interface ReportSection {
  title: string;
  columns: string[];
  /** Sağa yaslanacak (sayısal) sütunlar. */
  numeric: boolean[];
  rows: string[][];
  note?: string;
}

export interface ReportModel {
  title: string;
  subtitle: string;
  sections: ReportSection[];
}

const tl = (v: string | null | undefined) => (v === null || v === undefined ? "–" : formatTl(v));
const units = (v: string) => formatTl(v, 6);
const qty = (v: string) => formatTl(v, 4);
const price = (v: string | null) => (v === null ? "–" : formatTl(v, 4));
export const pct = (v: string | null, dp = 2) => (v === null ? "–" : `%${formatTl(new D(v).times(100), dp)}`);
const date = (v: string | null) => (v ? `${v.slice(8, 10)}.${v.slice(5, 7)}.${v.slice(0, 4)}` : "–");

const FLOW_NAMES: Record<string, string> = { katki: "Katkı", yatirim_payi: "Yatırım satış payı (birime dönüştü)", itfa: "Çekim (itfa)", duzeltme: "Tarihsel düzeltme" };
const CHECK_NAMES: Record<string, string> = { gecti: "Geçti", kaldi: "Kaldı", uyari: "Uyarı", henuz_yok: "Henüz yok" };
const INVESTMENT_TYPES: Record<string, string> = { arsa: "Arsa", gayrimenkul: "Gayrimenkul", is_yeri: "İş yeri", isletme_ortakligi: "İşletme ortaklığı", diger: "Diğer" };
const INVESTMENT_STATUS: Record<string, string> = { oylamada: "Oylamada", onaylandi: "Alım bekliyor", alindi: "Elde tutuluyor", satildi: "Satıldı", iptal: "İptal" };
const MEMBER_STATUS: Record<string, string> = { aktif: "Aktif", ayriliyor: "Ayrılıyor", ayrildi: "Ayrıldı", vefat_surecinde: "Vefat sürecinde", aday: "Aday" };

function summarySection(d: ReportData): ReportSection {
  return {
    title: "Özet",
    columns: ["", `Başlangıç (${date(d.opening.date)} gün sonu)`, `Bitiş (${date(d.closing.date)} gün sonu)`],
    numeric: [false, true, true],
    rows: [
      ["Toplam varlık (TL)", tl(d.opening.totalAssets), tl(d.closing.totalAssets)],
      ["Toplam yükümlülük (TL)", tl(d.opening.totalLiabilities), tl(d.closing.totalLiabilities)],
      ["Net varlık değeri, NAV (TL)", tl(d.opening.nav), tl(d.closing.nav)],
      ["Dolaşımdaki birim", units(d.opening.units), units(d.closing.units)],
      ["Birim değeri (TL)", price(d.opening.unitPrice), price(d.closing.unitPrice)],
    ],
    note: d.official
      ? `Son resmi NAV kaydı: ${date(d.official.date)}, NAV ${tl(d.official.nav)} TL, birim değeri ${price(d.official.unitPrice)} TL. Tutarlar gün sonu, günün bütün hareketleri dahil.`
      : "Henüz resmi NAV kaydı yok.",
  };
}

function bridgeSection(d: ReportData): ReportSection {
  const b = d.bridge;
  return {
    title: "NAV değişiminin kaynakları",
    columns: ["Kalem", "Tutar (TL)"],
    numeric: [false, true],
    rows: [
      ["Başlangıç NAV", tl(b.openingNav)],
      ["+ Katkılar (birime dönüşen)", tl(b.contributions)],
      ["− Çekimler (itfa)", tl(b.redemptions)],
      ["+ Diğer özkaynak hareketleri (düzeltme)", tl(b.otherEquity)],
      ["+ Gelirler", tl(b.income)],
      ["− Giderler", tl(b.expense)],
      ["+ Fiyat değişimi (altın, döviz ve diğer değerleme)", tl(b.valuation)],
      ["= Bitiş NAV", tl(b.closingNav)],
    ],
    note: b.balanced ? "Denklem kuruşu kuruşuna tutuyor." : "UYARI: Kalemlerin toplamı bitiş NAV'ına eşit değil; mutabakat incelenmeli.",
  };
}

function performanceSection(d: ReportData): ReportSection {
  return {
    title: "Fon performansı (zaman ağırlıklı, birim değeri değişimi)",
    columns: ["Süre", "Başlangıç", "Bitiş", "Başlangıç birim değeri", "Bitiş birim değeri", "Getiri"],
    numeric: [false, false, false, true, true, true],
    rows: d.performance.map((p) => [p.label, date(p.startDate), date(p.endDate), price(p.startPrice), price(p.endPrice), p.rate === null ? (p.note ?? "–") : pct(p.rate)]),
    note: "Resmi (kesinleşmiş) NAV kayıtlarıyla hesaplanır. Katkı ve çekimler birim değerini değiştirmediği için getiriyi etkilemez.",
  };
}

function pnlSection(d: ReportData): ReportSection {
  const income = d.pnl.filter((p) => p.kind === "gelir");
  const expense = d.pnl.filter((p) => p.kind === "gider");
  const rows = [
    ...income.map((p) => [`Gelir: ${p.code} ${p.name}`, tl(p.amount)]),
    ["Toplam gelir", tl(d.bridge.income)],
    ...expense.map((p) => [`Gider: ${p.code} ${p.name}`, tl(p.amount)]),
    ["Toplam gider", tl(d.bridge.expense)],
    ...d.valuationChanges.map((v) => [`Fiyat değişimi: ${v.code} ${v.name}`, tl(v.amount)]),
    ["Toplam fiyat değişimi", tl(d.bridge.valuation)],
    ["Dönem kâr/zararı", tl(new D(d.bridge.income).minus(d.bridge.expense).plus(d.bridge.valuation).toFixed())],
  ];
  return { title: "Kâr/zarar", columns: ["Kalem", "Tutar (TL)"], numeric: [false, true], rows, note: "Fiyat değişimi deftere yazılmaz; değerleme fiyatlarındaki değişimden hesaplanır." };
}

function flowsSection(d: ReportData, memberId?: string): ReportSection {
  const flows = memberId ? d.flows.filter((f) => f.memberId === memberId) : d.flows;
  const sum = (k: string[]) => flows.filter((f) => k.includes(f.kind)).reduce((a, f) => a.plus(f.amount ?? 0), new D(0)).toFixed();
  return {
    title: "Katkı ve çekimler",
    columns: ["Tarih", "Üye", "İşlem", "Tutar (TL)", "Birim"],
    numeric: [false, false, false, true, true],
    rows: [
      ...flows.map((f) => [date(f.date), f.member, FLOW_NAMES[f.kind] ?? f.kind, tl(f.amount), units(f.units)]),
      ["", "", "Toplam katkı", tl(sum(["katki", "yatirim_payi"])), ""],
      ["", "", "Toplam çekim", tl(sum(["itfa"])), ""],
    ],
    note: flows.length === 0 ? "Bu dönemde birim hareketi yok." : undefined,
  };
}

function membersSection(d: ReportData, memberId?: string): ReportSection {
  const list = memberId ? d.members.filter((m) => m.memberId === memberId) : d.members;
  const total = list.reduce((a, m) => a.plus(m.closingValue), new D(0)).toFixed();
  return {
    title: "Üyelerin payları",
    columns: ["Üye", "Durum", "Başlangıç birimi", "Bitiş birimi", "Ortaklık oranı", "Başlangıç değeri (TL)", "Bitiş değeri (TL)", "Katkı (TL)", "Çekim (TL)"],
    numeric: [false, false, true, true, true, true, true, true, true],
    rows: [
      ...list.map((m) => [m.name, MEMBER_STATUS[m.status] ?? m.status, units(m.openingUnits), units(m.closingUnits), pct(m.share, 4), tl(m.openingValue), tl(m.closingValue), tl(m.contributed), tl(m.withdrawn)]),
      ...(memberId ? [] : [["Toplam", "", "", units(d.closing.units), "", "", tl(total), "", ""]]),
    ],
    note: "Değer = NAV × üye birimi / toplam birim. Kuruşa yuvarlamada en büyük kalan yöntemi kullanılır; üye değerlerinin toplamı NAV'a eşittir. Üyeler ada göre sıralıdır.",
  };
}

function assetsSection(d: ReportData): ReportSection {
  return {
    title: "Varlık dağılımı (bitiş günü)",
    columns: ["Hesap", "Varlık türü", "Miktar", "Değerleme fiyatı (TL)", "Değer (TL)", "Pay"],
    numeric: [false, false, true, true, true, true],
    rows: [
      ...d.assets.map((a) => [`${a.code} ${a.name}`, a.assetType, qty(a.quantity), price(a.price), tl(a.value), pct(a.share)]),
      ["Toplam varlık", "", "", "", tl(d.closing.totalAssets), ""],
    ],
  };
}

function investmentsSection(d: ReportData): ReportSection {
  return {
    title: "Yatırımlar",
    columns: ["Yatırım", "Tür", "Ortaklık", "Durum (bugün)", "Defter değeri (TL)", "Ek katkı hakları (TL)"],
    numeric: [false, false, false, false, true, true],
    rows: d.investments.map((i) => [i.name, INVESTMENT_TYPES[i.type] ?? i.type, i.model === "ortak" ? "Ortak fon" : "Ek katkılı", INVESTMENT_STATUS[i.status] ?? i.status, tl(i.bookValue), tl(i.poolLiability)]),
    note: d.investments.length === 0 ? "Yatırım yok." : "Defter değeri bitiş gününe kadarki alım, masraf ve onaylı değer tespitlerini içerir.",
  };
}

function bankSection(d: ReportData): ReportSection {
  return {
    title: "Banka mutabakatı",
    columns: ["Hesap", "Son ekstre günü", "Banka bakiyesi (TL)", "O günkü defter bakiyesi (TL)", "Fark (TL)", "Bitiş günü defter bakiyesi (TL)"],
    numeric: [false, false, true, true, true, true],
    rows: d.bank.map((b) => [b.account, date(b.statementDate), tl(b.bankBalance), tl(b.ledgerAtStatement), tl(b.difference), tl(b.ledgerAtEnd)]),
    note: d.bank.length === 0 ? "TL hesabı yok." : undefined,
  };
}

function checksSection(d: ReportData): ReportSection {
  return {
    title: "Mutabakat denetimleri (bitiş günü)",
    columns: ["Denetim", "Sonuç", "Ayrıntı"],
    numeric: [false, false, false],
    rows: d.checks.map((c) => [c.label, CHECK_NAMES[c.status] ?? c.status, c.detail ?? ""]),
    note: "Aylık kapanış yalnızca bütün denetimler geçtiyse yapılır.",
  };
}

export function reportModel(d: ReportData, kind: ReportKind, opts: { memberId?: string; memberName?: string } = {}): ReportModel {
  const subtitle = `${date(d.from)} – ${date(d.to)} · hazırlanma ${new Date(d.generatedAt).toLocaleString("tr-TR", { timeZone: "Europe/Istanbul" })}`;
  const full = [summarySection(d), performanceSection(d), bridgeSection(d), pnlSection(d), membersSection(d), flowsSection(d), assetsSection(d), investmentsSection(d), bankSection(d), checksSection(d)];
  const byKind: Record<ReportKind, ReportSection[]> = {
    aylik: full, uc_aylik: full, alti_aylik: full, yillik: full, ozel: full,
    uye: [membersSection(d, opts.memberId), flowsSection(d, opts.memberId)],
    varlik: [assetsSection(d), { ...pnlSection(d), title: "Varlıkların fiyat değişimi", rows: [...d.valuationChanges.map((v) => [`${v.code} ${v.name}`, tl(v.amount)]), ["Toplam", tl(d.bridge.valuation)]] }],
    yatirim: [investmentsSection(d)],
    performans: [summarySection(d), performanceSection(d), bridgeSection(d)],
    katki_cekim: [flowsSection(d)],
    kar_zarar: [pnlSection(d), bridgeSection(d)],
    banka: [bankSection(d), checksSection(d)],
  };
  const title = `KAF – ${REPORT_KINDS[kind]}${kind === "uye" && opts.memberName ? `: ${opts.memberName}` : ""}`;
  return { title, subtitle, sections: byKind[kind] };
}

/** Rapor türü ve dayanak tarihinden tarih aralığı. */
export function rangeFor(kind: ReportKind, raw: { month?: string; from?: string; to?: string }): { from: string; to: string } {
  const month = raw.month && /^\d{4}-\d{2}$/.test(raw.month) ? raw.month : null;
  const span = (months: number, alignTo: number) => {
    if (!month) throw new KafError("tarih", "Ay seçin.");
    const y = Number(month.slice(0, 4));
    const m = Number(month.slice(5, 7));
    const startMonth = Math.floor((m - 1) / alignTo) * alignTo + 1;
    const from = `${y}-${String(startMonth).padStart(2, "0")}-01`;
    const end = new Date(Date.UTC(y, startMonth - 1 + months, 1));
    return { from, to: addDays(end.toISOString().slice(0, 10), -1) };
  };
  switch (kind) {
    case "aylik": return span(1, 1);
    case "uc_aylik": return span(3, 3);
    case "alti_aylik": return span(6, 6);
    case "yillik": return span(12, 12);
    default:
      if (!raw.from || !raw.to) throw new KafError("tarih", "Başlangıç ve bitiş tarihini seçin.");
      return { from: raw.from, to: raw.to };
  }
}

/** Modeldeki bütün sayısal hücreler (PDF karşılaştırması için). */
export function numericCells(m: ReportModel): string[] {
  return m.sections.flatMap((s) => s.rows.flatMap((r) => r.filter((c, i) => s.numeric[i] && /\d/.test(c))));
}
