import { ActionForm } from "@/components/ActionForm";
import { hasCapability } from "@/lib/server/authz/roles";
import { now } from "@/lib/server/clock";
import { formatTl } from "@/lib/server/finance/money";
import { listMarketHolidays, listPrices, priceStatuses, PRICED_ASSETS } from "@/lib/server/finance/prices";
import { currentAuthority, requireActor } from "@/lib/web/auth";
import { ASSET_NAMES, PRICE_STATUS_NAMES, formatDateTime, formatQty } from "@/lib/web/format";
import { addHolidayAction, approvePriceAction, enterPriceAction, rejectPriceAction } from "../actions/finance";

export const metadata = { title: "Fiyatlar" };

function istanbulLocalInput(d: Date): string {
  const p = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(d);
  return p.replace(" ", "T");
}

export default async function PricesPage() {
  const actor = await requireActor();
  const authority = await currentAuthority();
  const [status, prices, holidays] = await Promise.all([priceStatuses(actor), listPrices(actor, 150), listMarketHolidays()]);
  const canEnter = hasCapability(authority, "manuel_fiyat_girisi");
  const canApprove = hasCapability(authority, "islem_dogrulama");
  const pending = prices.filter((p) => p.status === "onay_bekliyor");
  return (
    <main>
      <h1>Fiyatlar</h1>

      <section className="kart tablo-kap">
        <h2>Değerleme fiyatlarının durumu</h2>
        <p className="muted">
          Değerlemede bankanın <strong>alış</strong> fiyatı kullanılır. Fiyatı bir yetkili kaynağı ve ekran görüntüsüyle girer, başka bir
          yetkili onaylar. Fiyat yoksa tahmin yapılmaz; NAV o gün için kesinleşmez. Hafta sonu ve tatilde son işlem gününün fiyatı
          geçerlidir (şu anki fiyat günü: <strong>{status.pricingDay}</strong>).
        </p>
        <table data-testid="fiyat-durumu">
          <thead><tr><th>Varlık</th><th className="sag">Son onaylı alış</th><th>Fiyat günü</th><th>Durum</th></tr></thead>
          <tbody>
            {status.rows.map((r) => (
              <tr key={r.asset_type}>
                <td>{ASSET_NAMES[r.asset_type]}</td>
                <td className="sag">{r.latest ? `${formatQty(r.latest.value)} TL` : "–"}</td>
                <td>{r.latest?.price_date ?? "–"}</td>
                <td>{r.stale ? <span className="rozet rozet-uyari">Güncel değil</span> : <span className="rozet">Güncel</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="muted">Otomatik kaynak (TCMB gösterge kuru) henüz bağlanmadı; bağlansa da yalnızca karşılaştırma için kullanılacak.</p>
      </section>

      {canEnter && (
        <section className="kart">
          <h2>Banka alış fiyatı gir</h2>
          <ActionForm action={enterPriceAction} submitLabel="Fiyatı kaydet">
            <div className="form-satir">
              <label>
                Varlık
                <select name="assetType" required>
                  {PRICED_ASSETS.map((a) => <option key={a} value={a}>{ASSET_NAMES[a]}</option>)}
                </select>
              </label>
              <label>
                Alış fiyatı (1 birim için TL)
                <input name="value" inputMode="decimal" required placeholder="ör. 4123,45" pattern="[0-9]+([.,][0-9]{1,6})?" />
              </label>
              <label>
                Fiyatın görüldüğü an (İstanbul)
                <input name="validAt" type="datetime-local" required defaultValue={istanbulLocalInput(now())} />
              </label>
            </div>
            <label>
              Kaynak ve gerekçe
              <input name="reason" required minLength={3} maxLength={500} placeholder="ör. X Bankası mobil uygulama, altın alış" />
            </label>
            <label>
              Ekran görüntüsü veya belge (zorunlu)
              <input name="evidence" type="file" required accept="application/pdf,image/jpeg,image/png" />
            </label>
          </ActionForm>
        </section>
      )}

      {canApprove && (
        <section className="kart tablo-kap">
          <h2>Onay bekleyen fiyatlar {pending.length > 0 && <span className="rozet rozet-uyari">{pending.length}</span>}</h2>
          {pending.length === 0 ? <p className="muted">Bekleyen fiyat yok.</p> : (
            <table>
              <thead><tr><th>Varlık</th><th className="sag">Fiyat</th><th>An</th><th>Giren / kaynak</th><th>Belge</th><th></th></tr></thead>
              <tbody>
                {pending.map((p) => (
                  <tr key={p.id}>
                    <td>{ASSET_NAMES[p.asset_type]}</td>
                    <td className="sag">{formatQty(p.value)}</td>
                    <td>{formatDateTime(p.valid_at)}</td>
                    <td>{p.entered_by_name}<br /><span className="muted">{p.reason}</span></td>
                    <td>{p.evidence_file_id && <a href={`/dosya/${p.evidence_file_id}`} target="_blank" rel="noopener">Aç</a>}</td>
                    <td>
                      <ActionForm action={approvePriceAction.bind(null, p.id)} submitLabel="Onayla" />
                      <ActionForm action={rejectPriceAction.bind(null, p.id)} submitLabel="Reddet" danger>
                        <input name="reason" required minLength={3} placeholder="Ret gerekçesi" aria-label="Ret gerekçesi" />
                      </ActionForm>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}

      <section className="kart tablo-kap">
        <h2>Fiyat geçmişi</h2>
        {prices.length === 0 ? <p className="muted">Henüz fiyat girilmedi.</p> : (
          <table>
            <thead><tr><th>Varlık</th><th className="sag">Fiyat</th><th>Fiyat günü</th><th>Giren</th><th>Onaylayan</th><th>Durum</th><th>Belge</th></tr></thead>
            <tbody>
              {prices.map((p) => (
                <tr key={p.id}>
                  <td>{ASSET_NAMES[p.asset_type]}{p.price_kind === "gosterge" && <span className="muted"> (gösterge)</span>}</td>
                  <td className="sag">{formatTl(p.value, 4)}</td>
                  <td>{p.price_date}</td>
                  <td>{p.entered_by_name ?? p.source_id}</td>
                  <td>{p.approver_name ?? "–"}</td>
                  <td>{PRICE_STATUS_NAMES[p.status] ?? p.status}</td>
                  <td>{p.evidence_file_id && <a href={`/dosya/${p.evidence_file_id}`} target="_blank" rel="noopener">Aç</a>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="kart">
        <h2>Piyasa tatilleri</h2>
        {holidays.length === 0 ? <p className="muted">Tanımlı tatil yok (hafta sonları kendiliğinden kapalı sayılır).</p> : (
          <ul>{holidays.map((h) => <li key={h.day}>{h.day}: {h.description}</li>)}</ul>
        )}
        {hasCapability(authority, "fon_yonetimi") && (
          <ActionForm action={addHolidayAction} submitLabel="Tatil ekle" className="form-satir">
            <label>Gün<input name="day" type="date" required /></label>
            <label>Açıklama<input name="description" required minLength={2} maxLength={200} placeholder="ör. Kurban Bayramı" /></label>
          </ActionForm>
        )}
      </section>
    </main>
  );
}
