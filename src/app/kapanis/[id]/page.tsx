import { notFound } from "next/navigation";
import { ActionForm } from "@/components/ActionForm";
import { ReportView } from "@/components/ReportView";
import { StepUpBox } from "@/components/StepUpBox";
import { hasCapability } from "@/lib/server/authz/roles";
import { monthlyReportDetail } from "@/lib/server/reports/closing";
import { reportModel } from "@/lib/server/reports/model";
import { currentAuthority, requireActor } from "@/lib/web/auth";
import { formatDateTime } from "@/lib/web/format";
import { closePeriodAction, respondReportAction, withdrawReportAction } from "../../actions/reports";

export const metadata = { title: "Aylık rapor" };

const STATUS: Record<string, string> = { sunuldu: "Üye onayında", reddedildi: "Reddedildi", geri_cekildi: "Geri çekildi", onaylandi: "Onaylandı, dönem kapandı" };
const DECISION: Record<string, string> = { onay: "Onayladı", red: "Reddetti", sessiz_onay: "Süre içinde cevap vermedi, onaylamış sayıldı" };

export default async function MonthlyReportPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const actor = await requireActor();
  const authority = await currentAuthority();
  const r = await monthlyReportDetail(actor, id);
  if (!r) notFound();
  const canManage = hasCapability(authority, "fon_yonetimi");
  const mine = r.responses.find((x) => x.member_id === actor.memberId);
  const open = r.status === "sunuldu";
  const allApproved = r.responses.filter((x) => !x.removed_reason).every((x) => x.decision === "onay" || x.decision === "sessiz_onay");
  return (
    <main>
      <h1>{r.month} aylık raporu (sürüm {r.version})</h1>
      <p data-testid="rapor-durumu"><strong>{STATUS[r.status] ?? r.status}</strong>{r.withdraw_reason ? ` · Gerekçe: ${r.withdraw_reason}` : ""}</p>
      <p className="muted">
        Sunuldu {formatDateTime(r.submitted_at)} · son cevap günü {formatDateTime(r.respond_by)}
        {r.silence_counts ? " (süre içinde cevap vermeyen onaylamış sayılır)" : ""} · veri özeti (SHA-256) <span className="mono">{r.sha256.slice(0, 16)}…</span>
      </p>
      <p>
        <a className="btn" href={`/kapanis/${r.id}/pdf`}>Sunulan PDF</a>{" "}
        {r.archive_file_id && <a className="btn" href={`/kapanis/${r.id}/pdf?arsiv=1`} data-testid="arsiv-pdf">Arşiv PDF (onaylarla)</a>}
      </p>
      {open && (mine || canManage) && <StepUpBox actor={actor} />}
      {open && mine && !mine.decision && !mine.removed_reason && (
        <section className="kart">
          <h2>Cevabınız</h2>
          <p className="muted">Rakamları inceleyin. Onay veya ret değiştirilemez.</p>
          <div className="form-satir">
            <ActionForm action={respondReportAction.bind(null, r.id, "onay")} submitLabel="Raporu onaylıyorum" />
            <ActionForm action={respondReportAction.bind(null, r.id, "red")} submitLabel="Reddet" danger>
              <input name="reason" required minLength={3} maxLength={2000} placeholder="Ret gerekçesi" aria-label="Ret gerekçesi" />
            </ActionForm>
          </div>
        </section>
      )}
      {open && canManage && (
        <section className="kart">
          <h2>Yönetici</h2>
          {allApproved ? (
            <ActionForm action={closePeriodAction.bind(null, r.id)} submitLabel="Dönemi kapat ve arşivle">
              <p className="muted">Mutabakat denetimleri yeniden çalışır; rakamlar sunulan raporla aynı değilse veya bir denetim geçmezse kapanış reddedilir.</p>
            </ActionForm>
          ) : <p className="muted">Bütün üyeler onaylayınca dönem kapatılabilir.</p>}
          <ActionForm action={withdrawReportAction.bind(null, r.id)} submitLabel="Raporu geri çek" danger>
            <input name="reason" required minLength={3} placeholder="Gerekçe" aria-label="Geri çekme gerekçesi" />
          </ActionForm>
        </section>
      )}
      <section className="kart tablo-kap">
        <h2>Üye cevapları</h2>
        <table data-testid="cevaplar">
          <thead><tr><th>Üye</th><th>Cevap</th><th>Gerekçe</th><th>Zaman</th></tr></thead>
          <tbody>
            {r.responses.map((x) => (
              <tr key={x.member_id}>
                <td>{x.name}</td>
                <td>{x.removed_reason ? `Listeden çıkarıldı: ${x.removed_reason}` : x.decision ? DECISION[x.decision] : "Bekleniyor"}</td>
                <td>{x.reason ?? ""}</td>
                <td>{x.responded_at ? formatDateTime(x.responded_at) : "–"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <ReportView model={reportModel(r.data, "aylik")} />
    </main>
  );
}
