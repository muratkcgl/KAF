import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, many, one, withDb } from "../src/lib/server/db";
import { advanceClockForTests, resetClockForTests } from "../src/lib/server/clock";
import { addDays, isWeekend, todayIstanbul } from "../src/lib/server/finance/dates";
import { createExpense, decideExpense } from "../src/lib/server/finance/expenses";
import { importStatement } from "../src/lib/server/finance/statements";
import { confirmDeposit, createDepositNotice, rejectDeposit } from "../src/lib/server/finance/deposits";
import { processPending } from "../src/lib/server/finance/pending";
import { grantPermission } from "../src/lib/server/members/admin";
import { D } from "../src/lib/server/finance/money";
import { buildReport, monthEnd } from "../src/lib/server/reports/build";
import { closePeriod, listMonthlyReports, monthlyReportDetail, monthlyReportPdf, respondToReport, submitMonthlyReport, withdrawReport } from "../src/lib/server/reports/closing";
import { numericCells, rangeFor, reportModel } from "../src/lib/server/reports/model";
import { renderPdf } from "../src/lib/server/reports/pdf";
import { renderXlsx } from "../src/lib/server/reports/excel";
import { memberPanel } from "../src/lib/server/reports/member";
import { lotPerformance, remainingLots, timeWeightedReturn, xirr } from "../src/lib/server/reports/returns";
import { freshDatabase, login } from "./support/fixtures";
import { deposit, evidence, setupFund, stepUp, type Fund, type Person } from "./support/finance";
import { numbersIn, pdfText } from "./support/pdf";

const d = (v: string | number) => new D(v);

describe("Getiri hesapları (saf fonksiyonlar)", () => {
  it("XIRR: 100 TL bir yılda 110 TL olursa yıllık %10; iki katkılı örnek beklenen orana yakınsar", () => {
    const r = xirr([{ date: "2025-01-01", amount: d(-100) }, { date: "2026-01-01", amount: d(110) }])!;
    expect(r.toDecimalPlaces(6).toFixed(6)).toBe("0.100000");
    // −1000 (t=0), −1000 (t=0,5 yıl), +2200 (t=1 yıl): r ≈ %6,6.
    const r2 = xirr([{ date: "2025-01-01", amount: d(-1000) }, { date: "2025-07-02", amount: d(-1000) }, { date: "2026-01-01", amount: d(2200) }])!;
    const npv = [[-1000, 0], [-1000, 182 / 365], [2200, 1]].reduce((a, [amt, t]) => a + amt! / Math.pow(1 + r2.toNumber(), t!), 0);
    expect(Math.abs(npv)).toBeLessThan(1e-6);
    expect(xirr([{ date: "2025-01-01", amount: d(-100) }])).toBeNull();
    expect(xirr([{ date: "2025-01-01", amount: d(-100) }, { date: "2025-06-01", amount: d(-5) }])).toBeNull();
  });

  it("zaman ağırlıklı getiri birim değeri oranıdır; edinimler ilk giren ilk çıkar ile azalır", () => {
    expect(timeWeightedReturn(d(1000), d(1200)).toFixed()).toBe("0.2");
    const lots = remainingLots(
      [{ id: "b", date: "2026-02-01", amount: d(15000), units: d(12), source: "katki" }, { id: "a", date: "2026-01-01", amount: d(10000), units: d(10), source: "katki" }],
      [{ date: "2026-03-01", units: d(13) }],
    );
    expect(lots.map((l) => [l.id, l.remainingUnits.toFixed()])).toEqual([["a", "0"], ["b", "9"]]);
    const p = lotPerformance(lots[1]!, d(30000), d(20));
    expect([p.value.toFixed(), p.cost.toFixed(), p.gain.toFixed()]).toEqual(["13500", "11250", "2250"]);
  });

  it("rapor türlerinin tarih aralıkları", () => {
    expect(rangeFor("aylik", { month: "2026-02" })).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(rangeFor("uc_aylik", { month: "2026-05" })).toEqual({ from: "2026-04-01", to: "2026-06-30" });
    expect(rangeFor("alti_aylik", { month: "2026-08" })).toEqual({ from: "2026-07-01", to: "2026-12-31" });
    expect(rangeFor("yillik", { month: "2024-03" })).toEqual({ from: "2024-01-01", to: "2024-12-31" });
    expect(monthEnd("2024-02-01")).toBe("2024-02-29");
  });
});

// ---------------------------------------------------------------- Senaryo 15: aylık kapanış

let fund: Fund;
let A: Person, B: Person, C: Person;
let everyone: Person[];
/** Raporlanan ay: iki ay önceki ay (tamamen geçmişte). */
const today = todayIstanbul();
const month = (() => { const t = new Date(`${today.slice(0, 7)}-01T00:00:00Z`); t.setUTCMonth(t.getUTCMonth() - 2); return t.toISOString().slice(0, 7); })();
const first = `${month}-01`;
const end = monthEnd(first);
const weekdays = (() => { const out: string[] = []; for (let x = first; x <= end; x = addDays(x, 1)) if (!isWeekend(x)) out.push(x); return out; })();
const day1 = weekdays[1]!;
const day2 = weekdays[5]!;
const tr = (iso: string) => iso.split("-").reverse().join(".");
function csv(rows: [string, string, string, string][], name = "ekstre.csv") {
  const body = ["İşlem Tarihi;Açıklama;Tutar;Bakiye", ...rows.map((r) => `${tr(r[0])};${r[1]};${r[2]};${r[3]}`)].join("\n");
  return { data: Buffer.from(body, "utf8"), originalName: name };
}
async function relogin(p: Person) {
  p.actor = (await login(p.user)).actor;
}
async function reportOf(id: string) {
  return (await listMonthlyReports(fund.admin.actor)).find((r) => r.id === id)!;
}
async function periodStatus() {
  return withDb(async (db) => (await one<{ status: string }>(db, "select status from periods where month = $1", [first])).status);
}

let refA = "";
let refB = "";

beforeAll(async () => {
  await freshDatabase();
  fund = await setupFund(["A Kuzen", "B Kuzen", "C Kuzen"]);
  [A, B, C] = fund.members as [Person, Person, Person];
  everyone = [fund.admin, fund.deputy, A, B, C];
  await stepUp(fund.admin);
  await grantPermission(fund.admin.actor, fund.deputy.user.memberId, { permission: "ekstre_inceleme", validUntil: null, reason: "Test için görev yetkisi" });
  refA = (await deposit(fund, A, "100000", day1)).reference;
  refB = (await deposit(fund, B, "100000", day1)).reference;
  await stepUp(fund.admin);
  await processPending(fund.admin.actor);
  await stepUp(fund.admin);
  const e = await createExpense(fund.admin.actor, { date: day2, amount: "1000", accountCode: "5101", cashAccountId: fund.tryAccount, description: "Hesap işletim ücreti" });
  await stepUp(fund.deputy);
  await decideExpense(fund.deputy.actor, e, "onay");
});
afterAll(async () => {
  resetClockForTests();
  await closePool();
});

describe("Senaryo 15: aylık kapanış", () => {
  it("rapor verisi defterle tutarlı: NAV değişimi kalemlerle kuruşu kuruşuna açıklanır, üye değerleri toplamı NAV'dır", async () => {
    const r = await withDb((db) => buildReport(db, first, end));
    expect(r.opening.nav).toBe("0");
    expect(d(r.closing.nav).toFixed()).toBe("199000");
    expect(r.bridge).toMatchObject({ contributions: "200000", redemptions: "0", expense: "1000", income: "0", valuation: "0", balanced: true });
    expect(r.members.reduce((a, m) => a.plus(m.closingValue), d(0)).toFixed()).toBe("199000");
    expect(r.members.map((m) => m.name)).toEqual(["A Kuzen", "B Kuzen"]);
    expect(r.flows.filter((f) => f.kind === "katki")).toHaveLength(2);
    expect(r.pnl).toEqual([{ code: "5101", name: "Banka ve EFT masrafları", kind: "gider", amount: "1000" }]);
    // Performans resmi NAV kayıtlarıyla hesaplanır: ay sonu NAV'ı henüz kesinleşmediği için son resmi kayıt katkı günüdür.
    expect(r.performance.find((p) => p.label === "Dönem")).toMatchObject({ endDate: day1, rate: "0" });
  });

  it("mutabakat bozukken (ekstre yok = uyarı) rapor sunulamaz ve dönem kapanışa geçmez", async () => {
    await stepUp(fund.admin);
    await expect(submitMonthlyReport(fund.admin.actor, month)).rejects.toThrow(/Mutabakat tamam değil.*Banka bakiyeleri/);
    expect(await periodStatus()).toBe("acik");
    await stepUp(A);
    await expect(submitMonthlyReport(A.actor, month)).rejects.toThrow(/yetki/i);
  });

  let v1: string;
  it("ekstre yüklenince rapor sunulur; dönem kapanışta olur ve o aya kayıt yazılamaz", async () => {
    await stepUp(fund.deputy);
    const imp = await importStatement(fund.deputy.actor, {
      custodyAccountId: fund.tryAccount,
      file: csv([[day1, `FAST ${refA} A KUZEN`, "100.000,00", "100.000,00"], [day1, `FAST ${refB} B KUZEN`, "100.000,00", "200.000,00"], [day2, "HESAP ISLETIM UCRETI", "-1.000,00", "199.000,00"]]),
    });
    expect(imp).toMatchObject({ matched: 3, review: 0, tanimsiz: 0 });
    await stepUp(fund.admin);
    v1 = await submitMonthlyReport(fund.admin.actor, month);
    expect(await periodStatus()).toBe("kapanista");
    const r = await reportOf(v1);
    expect(r).toMatchObject({ version: 1, status: "sunuldu", responders: 5, approved: 0, silence_counts: true });
    expect(Math.round((r.respond_by.getTime() - r.submitted_at.getTime()) / 86_400_000)).toBe(14);
    // Sunuşta ay sonu NAV'ı kesinleşti: dönem getirisi 1.000 → 995 TL birim değeri, −%0,5.
    const data = (await monthlyReportDetail(A.actor, v1))!.data;
    expect(data.official).toMatchObject({ date: end, unitPrice: "995" });
    expect(d(data.performance.find((p) => p.label === "Dönem")!.rate!).toFixed()).toBe("-0.005");
    await stepUp(fund.admin);
    await expect(submitMonthlyReport(fund.admin.actor, month)).rejects.toThrow(/zaten üye onayında/);
    // Kapanıştaki aya katkı onaylanamaz (uygulama anlaşılır mesaj verir, veritabanı da reddeder).
    const n = await createDepositNotice(C.actor, { custodyAccountId: fund.tryAccount, amount: "5000", date: day2, receipt: evidence("dekont.png") });
    await stepUp(fund.admin);
    await expect(confirmDeposit(fund.admin.actor, n.id, { valueDate: day2, actualAmount: "5000" })).rejects.toThrow(/kapanışta/);
    await expect(withDb((db) => db.query(
      "insert into journal_entries (value_date, kind, description, period_month, created_by) values ($1, 'gider', 'x', $2, $3)", [day2, first, fund.admin.user.userId],
    ))).rejects.toThrow(/kapanista durumunda/);
    await expect(withDb((db) => db.query(
      "insert into nav_snapshots (nav_date, computed_by, total_assets, total_liabilities, nav, units_outstanding, unit_price, checks) values ($1, $2, 0, 0, 0, 0, 1000, '[]')", [day2, fund.admin.user.userId],
    ))).rejects.toThrow(/kapanista durumunda|duplicate/);
    await expect(withDb((db) => db.query("update periods set status = 'kapali' where month = $1", [first]))).rejects.toThrow(/kapali|onayladığı rapor/);
  });

  it("bir üye gerekçesiyle reddederse rapor reddedilir, dönem yeniden açılır, gerekçe saklanır", async () => {
    await stepUp(A);
    expect(await respondToReport(A.actor, v1, "onay")).toBe("onay");
    await stepUp(A);
    await expect(respondToReport(A.actor, v1, "red", "Değiştirmek istiyorum")).rejects.toThrow(/değiştirilemez/);
    await stepUp(B);
    await expect(respondToReport(B.actor, v1, "red", "")).rejects.toThrow(/gerekçe/i);
    await stepUp(B);
    await respondToReport(B.actor, v1, "red", "Banka masrafı dekontunu göremedim; açıklama eklensin.");
    expect((await reportOf(v1)).status).toBe("reddedildi");
    expect(await periodStatus()).toBe("acik");
    const det = (await monthlyReportDetail(A.actor, v1))!;
    expect(det.responses.find((x) => x.name === "B Kuzen")).toMatchObject({ decision: "red", reason: "Banka masrafı dekontunu göremedim; açıklama eklensin." });
    await stepUp(C);
    await expect(respondToReport(C.actor, v1, "onay")).rejects.toThrow(/cevaba açık değil/);
    await expect(withDb((db) => db.query("update report_responses set reason = 'x'"))).rejects.toThrow(/yasak|permission denied/);
    // Bekleyen katkı bildirimi (ayın içinden) yeni sürümü engeller; reddedilince yol açılır.
    await stepUp(fund.admin);
    await expect(submitMonthlyReport(fund.admin.actor, month)).rejects.toThrow(/birime dönüşmemiş katkı bildirimi/);
    const pending = await withDb((db) => one<{ id: string }>(db, "select id from deposit_notices where status = 'bildirildi'"));
    await stepUp(fund.admin);
    await rejectDeposit(fund.admin.actor, pending.id, "Ekstrede bu ay için böyle bir giriş yok");
  });

  let v2: string;
  it("yeniden sunulan sürümü herkes onaylamadan dönem kapanmaz; süre dolunca cevapsız üye onaylamış sayılır", async () => {
    await stepUp(fund.admin);
    v2 = await submitMonthlyReport(fund.admin.actor, month);
    expect((await reportOf(v2)).version).toBe(2);
    for (const p of [fund.admin, fund.deputy, A, B]) {
      await stepUp(p);
      await respondToReport(p.actor, v2, "onay");
    }
    await stepUp(fund.admin);
    await expect(closePeriod(fund.admin.actor, v2)).rejects.toThrow(/Bütün üyelerin onayı olmadan.*C Kuzen/);
    advanceClockForTests(15 * 86_400_000);
    for (const p of everyone) await relogin(p);
    await stepUp(C);
    await expect(respondToReport(C.actor, v2, "red", "Geç kaldım ama itiraz ediyorum")).rejects.toThrow(/cevaba açık değil|süresi doldu/);
    const det = (await monthlyReportDetail(A.actor, v2))!;
    expect(det.responses.find((x) => x.name === "C Kuzen")!.decision).toBe("sessiz_onay");
  });

  it("kapanış anında mutabakat bozuksa kapanış sunucuda reddedilir", async () => {
    // Aynı günün satırı (mükerrer), farklı bakiyeyle: banka bakiyesi defterle tutmaz.
    await stepUp(fund.deputy);
    await importStatement(fund.deputy.actor, { custodyAccountId: fund.tryAccount, file: csv([[day2, "HESAP ISLETIM UCRETI", "-1.000,00", "198.000,00"]], "hatali.csv") });
    await stepUp(fund.admin);
    await expect(closePeriod(fund.admin.actor, v2)).rejects.toThrow(/Mutabakat bozuk, kapanış reddedildi/);
    expect(await periodStatus()).toBe("kapanista");
    // Banka düzeltilmiş ekstre gönderir: son yüklenen bakiye geçerli olur.
    await stepUp(fund.deputy);
    await importStatement(fund.deputy.actor, { custodyAccountId: fund.tryAccount, file: csv([[day2, "HESAP ISLETIM UCRETI", "-1.000,00", "199.000,00"]], "duzeltilmis.csv") });
  });

  it("herkes onaylayınca dönem kapanır, onay listesiyle PDF arşivlenir ve dönem kilitlenir", async () => {
    await stepUp(fund.admin);
    await closePeriod(fund.admin.actor, v2);
    expect(await periodStatus()).toBe("kapali");
    const r = await reportOf(v2);
    expect(r.status).toBe("onaylandi");
    const archive = await monthlyReportPdf(A.actor, v2, true);
    const text = await pdfText(archive.data);
    expect(text).toContain("A Kuzen: onayladı");
    expect(text).toContain("C Kuzen: süre içinde cevap vermedi, onaylamış sayıldı");
    expect(text).toContain((await monthlyReportDetail(A.actor, v2))!.sha256);
    // Kilit: dönem açılamaz, o aya kayıt yazılamaz, cevap eklenemez.
    await expect(withDb((db) => db.query("update periods set status = 'acik' where month = $1", [first]))).rejects.toThrow(/kapalı dönem/);
    await expect(withDb((db) => db.query("update monthly_reports set status = 'sunuldu', decided_at = null, archive_file_id = null where id = $1", [v2]))).rejects.toThrow(/karara bağlanmış/);
    await expect(withDb((db) => db.query(
      "insert into journal_entries (value_date, kind, description, period_month, created_by) values ($1, 'gider', 'x', $2, $3)", [day2, first, fund.admin.user.userId],
    ))).rejects.toThrow(/kapali durumunda/);
    await stepUp(fund.admin);
    await expect(withdrawReport(fund.admin.actor, v2, "Deneme")).rejects.toThrow(/bulunamadı/);
    await stepUp(fund.admin);
    await expect(submitMonthlyReport(fund.admin.actor, month)).rejects.toThrow(/zaten kapandı/);
    const reasons = await withDb((db) => many<{ reason: string }>(db, "select reason from report_responses where decision = 'red'"));
    expect(reasons).toHaveLength(1);
  });
});

describe("PDF ve Excel çıktısı ekrandaki rakamlarla aynıdır", () => {
  it("modeldeki her rakam PDF'te var; PDF'teki her rakam modelde var (bütün rapor türleri)", async () => {
    const data = await withDb((db) => buildReport(db, first, end));
    for (const kind of ["aylik", "uye", "varlik", "yatirim", "performans", "katki_cekim", "kar_zarar", "banka"] as const) {
      const model = reportModel(data, kind, { memberId: A.user.memberId, memberName: "A Kuzen" });
      const text = await pdfText(await renderPdf(model));
      const cells = numericCells(model);
      for (const c of cells) expect(text, `${kind}: ${c}`).toContain(c);
      const all = [model.subtitle, ...model.sections.flatMap((s) => [...s.rows.flat(), s.note ?? ""])].join("\n");
      for (const n of numbersIn(text)) expect(all, `${kind}: PDF'teki ${n}`).toContain(n);
    }
    const aylik = reportModel(data, "aylik");
    expect(numericCells(aylik)).toContain("199.000,00");
  });

  it("Excel çıktısı açılır ve tutarlar sayısal olarak doğru", async () => {
    const ExcelJS = (await import("exceljs")).default;
    const data = await withDb((db) => buildReport(db, first, end));
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await renderXlsx(reportModel(data, "aylik"))) as never);
    const ws = wb.getWorksheet("Üyelerin payları")!;
    const values = ws.getSheetValues().flat().filter((v) => typeof v === "number");
    expect(values).toContain(99500);
  });
});

describe("Üye paneli", () => {
  it("edinim bazında birim, NAV ve bugünkü değer; toplam kazanç ve XIRR; herkes herkesin panelini görür", async () => {
    const p = (await memberPanel(B.actor, A.user.memberId))!;
    expect(p.name).toBe("A Kuzen");
    expect(p.lots).toHaveLength(1);
    expect(p.lots[0]!.amount.toFixed()).toBe("100000");
    expect(p.lots[0]!.units.toFixed()).toBe("100");
    expect(p.lots[0]!.acquiredPrice.toFixed()).toBe("1000");
    expect(p.value!.toFixed()).toBe("99500");
    expect(p.gain!.toFixed()).toBe("-500");
    expect(p.gainRate!.toFixed()).toBe("-0.005");
    expect(p.xirr!.lt(0)).toBe(true);
    expect(p.monthly).toEqual([{ month, amount: d(100000), count: 1 }]);
    expect(p.assets.map((a) => [a.assetType, a.value.toFixed(), a.share.toFixed()])).toEqual([["TRY", "99500", "1"]]);
  });
});
