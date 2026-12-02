import Link from "next/link";
import { ActionForm } from "@/components/ActionForm";
import { StepUpBox } from "@/components/StepUpBox";
import { hasCapability } from "@/lib/server/authz/roles";
import { lastEndedMonth, listMonthlyReports } from "@/lib/server/reports/closing";
import { REPORT_RESPONSE_DAYS, SILENCE_COUNTS_AS_APPROVAL } from "@/lib/server/reports/settings";
import { currentAuthority, requireActor } from "@/lib/web/auth";
import { formatDateTime } from "@/lib/web/format";
import { submitMonthlyReportAction } from "../actions/reports";

export const metadata = { title: "Aylık kapanış" };

const REPORT_STATUS_NAMES: Record<string, string> = {
  sunuldu: "Üye onayında", reddedildi: "Reddedildi", geri_cekildi: "Geri çekildi", onaylandi: "Onaylandı, dönem kapandı",
};

export default async function ClosingPage() {
  const actor = await requireActor();
  const authority = await currentAuthority();
  const canManage = hasCapability(authority, "fon_yonetimi");
  const rows = await listMonthlyReports(actor);
  return (
    <main>
      <h1>Aylık kapanış</h1>
      <p className="muted">
        Ana yönetici ay bittikten sonra aylık raporu sunar; rapor bütün üyelere gider. Her üye raporu inceleyip onaylar veya gerekçesiyle
        reddeder. Bir ret raporu geri gönderir; yönetici düzeltip yeni sürüm sunar (eski sürümler ve ret gerekçeleri saklanır). Cevap süresi{" "}
        {REPORT_RESPONSE_DAYS} gündür{SILENCE_COUNTS_AS_APPROVAL ? "; süre içinde cevap vermeyen üye onaylamış sayılır" : ""}. Bütün üyeler onaylamadan
        ve bütün mutabakat denetimleri geçmeden dönem kapanmaz. Onaylanan rapor PDF olarak arşivlenir; kapanmış aya kayıt eklenemez.
      </p>
      <StepUpBox actor={actor} />
      {canManage && (
        <section className="kart">
          <h2>Aylık raporu sun</h2>
          <ActionForm action={submitMonthlyReportAction} submitLabel="Raporu üyelere sun">
            <label>Ay<input name="month" type="month" required defaultValue={lastEndedMonth()} /></label>
            <p className="muted">Sunmadan önce ay sonu NAV&apos;ı kesinleşir ve mutabakat denetimleri çalışır; uyarı varsa rapor sunulmaz.</p>
          </ActionForm>
        </section>
      )}
      <section className="kart tablo-kap">
        <h2>Raporlar</h2>
        {rows.length === 0 ? <p className="muted">Henüz aylık rapor sunulmadı.</p> : (
          <table data-testid="aylik-raporlar">
            <thead><tr><th>Ay</th><th>Sürüm</th><th>Durum</th><th>Onay</th><th>Son gün</th><th>Sizin cevabınız</th><th></th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>{r.month}</td>
                  <td>{r.version}</td>
                  <td>{REPORT_STATUS_NAMES[r.status] ?? r.status}</td>
                  <td>{r.approved}/{r.responders}{r.rejected ? `, ${r.rejected} ret` : ""}</td>
                  <td>{formatDateTime(r.respond_by)}</td>
                  <td>{r.my_decision ? { onay: "Onayladınız", red: "Reddettiniz", sessiz_onay: "Onaylamış sayıldınız" }[r.my_decision] : r.status === "sunuldu" && r.i_can_respond ? <strong>Cevabınız bekleniyor</strong> : "–"}</td>
                  <td><Link href={`/kapanis/${r.id}`}>Aç</Link></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}
