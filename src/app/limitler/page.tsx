import { ActionForm } from "@/components/ActionForm";
import { StepUpBox } from "@/components/StepUpBox";
import { hasCapability } from "@/lib/server/authz/roles";
import { LIMIT_NAMES, limitOverview } from "@/lib/server/finance/limits";
import { formatTl } from "@/lib/server/finance/money";
import { currentAuthority, requireActor } from "@/lib/web/auth";
import { formatDateTime } from "@/lib/web/format";
import { isDesktopApp } from "@/lib/server/config";
import { setLimitAction } from "../actions/operations";

export const metadata = { title: "İşlem limitleri" };

export default async function LimitsPage() {
  const actor = await requireActor();
  const authority = await currentAuthority();
  const canSet = hasCapability(authority, "fon_yonetimi");
  const { current, history } = await limitOverview(actor);
  return (
    <main>
      <h1>İşlem başına üst limitler</h1>
      <p className="muted">
        Bir işlemin tutarı, onaylandığı anda geçerli limiti aşıyorsa işlem reddedilir; büyük işlemler bölünerek yapılır. Limit değişikliği gerekçe ister
        ve kaydedildikten en erken 24 saat sonra yürürlüğe girer; bu sürede eski limit geçerlidir ve değişiklik{" "}
        {isDesktopApp() ? "değişiklik geçmişine ve aşağıdaki listeye yazılır." : "bütün üyelere görünür."}
      </p>
      {canSet && <StepUpBox actor={actor} />}

      <section className="kart tablo-kap">
        <h2>Geçerli limitler</h2>
        <table data-testid="limitler">
          <thead><tr><th>İşlem türü</th><th className="sag">Geçerli limit (TL)</th><th>Bekleyen değişiklik</th></tr></thead>
          <tbody>
            {current.map((c) => (
              <tr key={c.type}>
                <td>{c.name}</td>
                <td className="sag">{c.current ? formatTl(c.current.max_amount) : "Tanımlı değil (limit yok)"}</td>
                <td>{c.pending.length === 0 ? "–" : c.pending.map((p) => <div key={p.effective_at.toISOString()}>{formatTl(p.max_amount)} TL, {formatDateTime(p.effective_at)} itibarıyla</div>)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {canSet && (
        <section className="kart">
          <h2>Limit değiştir</h2>
          <ActionForm action={setLimitAction} submitLabel="Değişikliği kaydet (24 saat sonra geçerli)">
            <div className="form-satir">
              <label>İşlem türü<select name="type" required>{Object.entries(LIMIT_NAMES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
              <label>Yeni limit (TL)<input name="amount" inputMode="decimal" required /></label>
            </div>
            <label>Gerekçe<input name="reason" required minLength={3} maxLength={500} /></label>
          </ActionForm>
        </section>
      )}

      <section className="kart tablo-kap">
        <h2>Geçmiş</h2>
        {history.length === 0 ? <p className="muted">Henüz limit tanımlanmadı.</p> : (
          <table>
            <thead><tr><th>Tür</th><th className="sag">Limit (TL)</th><th>Yürürlük</th><th>Gerekçe</th><th>Kaydeden</th></tr></thead>
            <tbody>
              {history.map((h) => (
                <tr key={`${h.tx_type}-${h.effective_at.toISOString()}`}>
                  <td>{LIMIT_NAMES[h.tx_type]}</td>
                  <td className="sag">{formatTl(h.max_amount)}</td>
                  <td>{formatDateTime(h.effective_at)}</td>
                  <td>{h.reason}</td>
                  <td>{h.set_by ?? "Kuruluş ayarı"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}
