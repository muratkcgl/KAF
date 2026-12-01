import { ActionForm } from "@/components/ActionForm";
import { StepUpBox } from "@/components/StepUpBox";
import { hasCapability } from "@/lib/server/authz/roles";
import { todayIstanbul } from "@/lib/server/finance/dates";
import { D } from "@/lib/server/finance/money";
import { listPendingRates, listPhysicalCounts, listPhysicalTypes, physicalOverview } from "@/lib/server/finance/physical";
import { currentAuthority, requireActor } from "@/lib/web/auth";
import { COUNT_STATUS_NAMES, formatDateTime, formatQty } from "@/lib/web/format";
import { createCountAction, createPhysicalTypeAction, decideCountAction, decideRateAction, enterRateAction } from "../actions/operations";

export const metadata = { title: "Fiziki altın" };

const pct = (rate: string) => formatQty(new D(rate).times(100).toFixed(), 4);

export default async function PhysicalGoldPage() {
  const actor = await requireActor();
  const authority = await currentAuthority();
  const canManage = hasCapability(authority, "fon_yonetimi");
  const canVerify = hasCapability(authority, "islem_dogrulama");
  const canApproveCount = hasCapability(authority, "fiziki_sayim_onayi");
  const canCount = canManage || canApproveCount;
  const [types, pending, counts, accounts] = await Promise.all([listPhysicalTypes(actor), listPendingRates(actor), listPhysicalCounts(actor), physicalOverview(actor)]);
  const openTypes = types.filter((t) => !t.closed_at);
  const today = todayIstanbul();
  return (
    <main>
      <h1>Fiziki altın</h1>
      <p className="muted">
        Fiziki altın, türüne göre değerlenir: saf altın karşılığı × has altın gram alış fiyatı × (1 − türün kesinti oranı). Kesinti oranını yönetici
        girer, işlem doğrulama yetkisi olan başka biri onaylar; onaylı oran ve o günün has altın fiyatı yoksa değerleme eksik sayılır, tahmin yapılmaz.
        Her ay iki kişiyle sayım yapılır.
      </p>
      {(canManage || canVerify || canCount) && <StepUpBox actor={actor} />}

      <section className="kart tablo-kap">
        <h2>Türler</h2>
        {types.length === 0 ? <p className="muted">Henüz tür tanımlanmadı.</p> : (
          <table data-testid="turler">
            <thead><tr><th>Tür</th><th>Birim</th><th className="sag">Birimdeki saf altın (gr)</th><th className="sag">Geçerli kesinti</th><th>Not</th></tr></thead>
            <tbody>
              {types.map((t) => (
                <tr key={t.id}>
                  <td>{t.name}{t.closed_at && " (kapalı)"}</td>
                  <td>{t.unit === "adet" ? "Adet" : "Gram"}</td>
                  <td className="sag">{formatQty(t.pure_gram_per_unit)}</td>
                  <td className="sag">{t.current_rate ? `%${pct(t.current_rate)} (${t.current_rate_from})` : "Onaylı oran yok"}{t.pending_rates > 0 && <><br /><span className="muted">{t.pending_rates} oran onay bekliyor</span></>}</td>
                  <td>{t.note ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {canManage && (
          <details>
            <summary>Yeni tür ekle</summary>
            <ActionForm action={createPhysicalTypeAction} submitLabel="Türü ekle">
              <div className="form-satir">
                <label>Ad<input name="name" required minLength={2} maxLength={80} placeholder="ör. Çeyrek altın" /></label>
                <label>Birim<select name="unit"><option value="adet">Adet</option><option value="gram">Gram</option></select></label>
                <label>Bir birimdeki saf altın (gr)<input name="pureGramPerUnit" inputMode="decimal" required placeholder="çeyrek ≈ 1,6036; 22 ayar 1 gr = 0,916" /></label>
              </div>
              <label>Not<input name="note" maxLength={500} /></label>
            </ActionForm>
          </details>
        )}
      </section>

      <section className="kart tablo-kap">
        <h2>Kesinti oranları</h2>
        {canManage && openTypes.length > 0 && (
          <ActionForm action={enterRateAction} submitLabel="Oranı kaydet">
            <div className="form-satir">
              <label>Tür<select name="typeId" required>{openTypes.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
              <label>Kesinti (%)<input name="ratePercent" inputMode="decimal" required placeholder="ör. 2,5" /></label>
              <label>Geçerlilik tarihi<input name="effectiveDate" type="date" required defaultValue={today} max={today} /></label>
            </div>
            <label>Gerekçe / kaynak<input name="reason" required minLength={3} maxLength={500} placeholder="ör. kuyumcu bozdurma teklifi" /></label>
          </ActionForm>
        )}
        {pending.length === 0 ? <p className="muted">Onay bekleyen oran yok.</p> : (
          <table data-testid="bekleyen-oranlar">
            <thead><tr><th>Tür</th><th className="sag">Oran</th><th>Geçerlilik</th><th>Gerekçe</th><th>Giren</th><th></th></tr></thead>
            <tbody>
              {pending.map((r) => (
                <tr key={r.id}>
                  <td>{r.type_name}</td>
                  <td className="sag">%{pct(r.rate)}</td>
                  <td>{r.effective_date}</td>
                  <td>{r.reason}</td>
                  <td>{r.entered_by_name}<br /><span className="muted">{formatDateTime(r.entered_at)}</span></td>
                  <td>
                    {canVerify && r.entered_by !== actor.userId && (
                      <>
                        <ActionForm action={decideRateAction.bind(null, r.id, "onay")} submitLabel="Onayla" />
                        <ActionForm action={decideRateAction.bind(null, r.id, "red")} submitLabel="Reddet" danger>
                          <input name="reason" required minLength={3} placeholder="Ret gerekçesi" aria-label="Ret gerekçesi" />
                        </ActionForm>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="kart">
        <h2>Hesaplar ve sayım</h2>
        {accounts.length === 0 && <p className="muted">Fiziki altın hesabı yok. Hesaplar sayfasından &quot;Fiziki altın&quot; türünde hesap açılabilir.</p>}
        {accounts.map((a) => {
          const ids = [...new Set([...a.balances.map((b) => b.type_id), ...openTypes.map((t) => t.id)])];
          const name = (id: string) => types.find((t) => t.id === id)?.name ?? "";
          return (
            <div key={a.id}>
              <h3>{a.name}{a.location && <span className="muted"> · {a.location}</span>}</h3>
              <ul>
                {a.balances.length === 0 ? <li className="muted">Defterde altın yok.</li> : a.balances.map((b) => <li key={b.type_id}>{b.name}: {formatQty(b.q)}</li>)}
              </ul>
              {canCount && ids.length > 0 && (
                <details>
                  <summary>Sayım gir</summary>
                  <p className="muted">Sistemdeki miktar sunucuda defterden hesaplanır. Fark varsa açıklama zorunludur. Sayımı, sayan dışında bir fiziki sayım yetkilisi onaylar.</p>
                  <ActionForm action={createCountAction.bind(null, a.id, ids)} submitLabel="Sayımı kaydet">
                    <label>Sayım tarihi<input name="countDate" type="date" required defaultValue={today} max={today} /></label>
                    {ids.map((id) => (
                      <div className="form-satir" key={id}>
                        <label>{name(id)}: sayılan<input name={`counted_${id}`} inputMode="decimal" required placeholder="yoksa 0" /></label>
                        <label>Fark açıklaması<input name={`explanation_${id}`} maxLength={500} /></label>
                      </div>
                    ))}
                    <label>Not<input name="note" maxLength={1000} /></label>
                  </ActionForm>
                </details>
              )}
            </div>
          );
        })}
      </section>

      <section className="kart tablo-kap">
        <h2>Sayımlar</h2>
        {counts.length === 0 ? <p className="muted">Henüz sayım yok.</p> : (
          <table data-testid="sayimlar">
            <thead><tr><th>Tarih</th><th>Hesap</th><th>Satırlar (sistem → sayılan)</th><th>Sayan / onaylayan</th><th>Durum</th><th></th></tr></thead>
            <tbody>
              {counts.map((c) => (
                <tr key={c.id}>
                  <td>{c.count_date}</td>
                  <td>{c.account_name}</td>
                  <td>{c.lines.map((l) => <div key={l.type_name}>{l.type_name}: {formatQty(l.system_quantity)} → {formatQty(l.counted_quantity)}{l.explanation && <span className="muted"> ({l.explanation})</span>}</div>)}</td>
                  <td>{c.counted_by_name}<br /><span className="muted">{c.approver_name ?? "–"}</span></td>
                  <td>{COUNT_STATUS_NAMES[c.status] ?? c.status}</td>
                  <td>
                    {c.status === "onay_bekliyor" && canApproveCount && c.counted_by !== actor.userId && (
                      <>
                        <ActionForm action={decideCountAction.bind(null, c.id, "onay")} submitLabel="Onayla" />
                        <ActionForm action={decideCountAction.bind(null, c.id, "red")} submitLabel="Reddet" danger>
                          <input name="reason" required minLength={3} placeholder="Ret gerekçesi" aria-label="Ret gerekçesi" />
                        </ActionForm>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}
