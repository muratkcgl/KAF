import { ActionForm } from "@/components/ActionForm";
import { todayIstanbul } from "@/lib/server/finance/dates";
import { formatTl } from "@/lib/server/finance/money";
import { listPrices, PRICED_ASSETS, priceStatuses } from "@/lib/server/finance/prices";
import { requirePageCapability } from "@/lib/web/auth";
import { ASSET_NAMES, formatDate, formatDateTime } from "@/lib/web/format";
import { enterPriceAction } from "../../actions/desktop";

export const metadata = { title: "Kur ve altın fiyatı" };

export default async function DesktopPricePage() {
  const { actor } = await requirePageCapability("manuel_fiyat_girisi");
  const [status, prices] = await Promise.all([priceStatuses(actor), listPrices(actor, 30)]);
  return (
    <main>
      <h1>Kur ve altın fiyatı</h1>
      <section className="kart">
        <h2>Fiyat gir</h2>
        <p className="muted">
          Bankanın <strong>alış</strong> fiyatını girin (fonun elindekini o an satsa alacağı fiyat). Fon değeri her gün için o günün
          17:30&apos;a kadar girilen son fiyatıyla hesaplanır. Fonda olmayan varlık için fiyat girmeniz gerekmez.
        </p>
        <ActionForm action={enterPriceAction} submitLabel="Fiyatı kaydet">
          <div className="form-satir">
            <label>
              Varlık
              <select name="assetType" required>
                {PRICED_ASSETS.map((a) => <option key={a} value={a}>{ASSET_NAMES[a] ?? a}</option>)}
              </select>
            </label>
            <label>
              Fiyat (TL)
              <input name="value" inputMode="decimal" required placeholder="ör. 3245,50" pattern="[0-9]+([.,][0-9]{1,6})?" />
            </label>
            <label>
              Gün
              <input name="date" type="date" required max={todayIstanbul()} defaultValue={todayIstanbul()} />
            </label>
            <label>
              Saat
              <input name="time" type="time" required defaultValue="17:30" />
            </label>
          </div>
          <div className="form-satir">
            <label>
              Kaynak (zorunlu, ör. &quot;Ziraat mobil, 17:25&quot;)
              <input name="reason" required minLength={3} maxLength={500} />
            </label>
            <label>
              Ekran görüntüsü (isteğe bağlı)
              <input name="evidence" type="file" accept="application/pdf,image/jpeg,image/png" />
            </label>
          </div>
        </ActionForm>
      </section>
      <section className="kart">
        <h2>Son fiyatlar</h2>
        <p className="muted">Değerleme günü: {formatDate(status.pricingDay)}</p>
        <table>
          <thead><tr><th>Varlık</th><th className="sag">Son fiyat (TL)</th><th>Günü</th><th>Durum</th></tr></thead>
          <tbody>
            {status.rows.map((r) => (
              <tr key={r.asset_type}>
                <td>{ASSET_NAMES[r.asset_type] ?? r.asset_type}</td>
                <td className="sag">{r.latest ? formatTl(r.latest.value, 4) : "–"}</td>
                <td>{r.latest ? formatDate(r.latest.price_date) : "–"}</td>
                <td>{r.latest ? (r.stale ? "Eski (fonda varsa güncelleyin)" : "Güncel") : "Hiç girilmedi"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <h3>Girilen fiyatlar</h3>
        <table>
          <thead><tr><th>Girildiği an</th><th>Varlık</th><th className="sag">Fiyat (TL)</th><th>Kaynak</th></tr></thead>
          <tbody>
            {prices.filter((p) => p.status === "onaylandi").map((p) => (
              <tr key={p.id}>
                <td>{formatDateTime(p.valid_at)}</td>
                <td>{ASSET_NAMES[p.asset_type] ?? p.asset_type}</td>
                <td className="sag">{formatTl(p.value, 4)}</td>
                <td>{p.reason ?? p.source_id}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </main>
  );
}
