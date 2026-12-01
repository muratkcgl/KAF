import Link from "next/link";
import { ActionForm } from "@/components/ActionForm";
import { hasCapability } from "@/lib/server/authz/roles";
import { addDays } from "@/lib/server/finance/dates";
import { formatTl, D } from "@/lib/server/finance/money";
import { fundView, listSnapshots } from "@/lib/server/finance/queries";
import { currentAuthority, requireActor } from "@/lib/web/auth";
import { ASSET_NAMES, formatDateTime, formatQty } from "@/lib/web/format";
import { freezeNavAction } from "../actions/finance";

export const metadata = { title: "Fon ve üye payları" };

export default async function FundPage() {
  const actor = await requireActor();
  const authority = await currentAuthority();
  const [view, snapshots] = await Promise.all([fundView(actor), listSnapshots(actor, 30)]);
  const cur = view.current;
  return (
    <main>
      <h1>Fon ve üye payları</h1>

      <section className="kart">
        <h2>Güncel değerleme ({view.today})</h2>
        {cur ? (
          <>
            <div className="izgara">
              <p>Net varlık değeri (NAV)<br /><span className="sayi" data-testid="guncel-nav">{formatTl(cur.valuation.nav)} TL</span></p>
              <p>Dolaşımdaki birim<br /><span className="sayi">{formatQty(cur.valuation.unitsOutstanding, 6)}</span></p>
              <p>Birim fiyatı (bilgi)<br /><span className="sayi">{formatTl(cur.unitPrice, 4)} TL</span></p>
            </div>
            <p className="muted">
              Bugünün onaylı fiyatlarıyla ve günün bütün hareketleri dahil hesaplanır; gün içinde değişebilir. Katkılar, günün
              sonunda kesinleşen resmi NAV ile birime dönüşür.
            </p>
            <div className="tablo-kap">
              <table>
                <thead><tr><th>Hesap</th><th>Varlık</th><th className="sag">Miktar</th><th className="sag">Fiyat</th><th className="sag">Değer (TL)</th></tr></thead>
                <tbody>
                  {cur.valuation.lines.map((l) => (
                    <tr key={l.ledgerAccountId}>
                      <td>{l.code} {l.name}</td>
                      <td>{ASSET_NAMES[l.assetType] ?? l.assetType}</td>
                      <td className="sag">{formatQty(l.quantity)}</td>
                      <td className="sag">{l.price ? formatQty(l.price) : "–"}</td>
                      <td className="sag">{l.value ? formatTl(l.value) : "–"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <p className="alert alert-warn" data-testid="fiyat-eksik">
            Güncel değerleme yapılamıyor: {view.missingPrices.map((a) => ASSET_NAMES[a] ?? a).join(", ")} için {view.pricingDay} tarihli onaylı
            fiyat yok. Tahmini değer gösterilmez. <Link href="/fiyatlar">Fiyatlar sayfası →</Link>
          </p>
        )}
      </section>

      <section className="kart tablo-kap">
        <h2>Üye payları</h2>
        {cur ? (
          <table data-testid="uye-paylari">
            <thead><tr><th>Üye</th><th className="sag">Birim</th><th className="sag">Pay</th><th className="sag">Değer (TL)</th></tr></thead>
            <tbody>
              {cur.positions.filter((p) => !p.units.isZero()).map((p) => (
                <tr key={p.memberId}>
                  <td><Link href={`/uyeler/${p.memberId}`}>{p.fullName}</Link>{p.memberId === actor.memberId && " (siz)"}</td>
                  <td className="sag">{formatQty(p.units, 6)}</td>
                  <td className="sag">%{formatTl(p.units.div(cur.valuation.unitsOutstanding).times(100), 4)}</td>
                  <td className="sag">{formatTl(p.displayValue)}</td>
                </tr>
              ))}
              <tr>
                <th>Toplam</th>
                <th className="sag">{formatQty(cur.valuation.unitsOutstanding, 6)}</th>
                <th className="sag">{cur.valuation.unitsOutstanding.isZero() ? "–" : "%100"}</th>
                <th className="sag">{formatTl(cur.positions.reduce((a, p) => a.plus(p.displayValue), new D(0)))}</th>
              </tr>
            </tbody>
          </table>
        ) : (
          <p className="muted">Fiyatlar tamamlanınca gösterilir.</p>
        )}
        <p className="muted">
          Üye değeri = NAV × üyenin birimi ÷ toplam birim. Kuruşa yuvarlamada &quot;en büyük kalan&quot; yöntemi kullanılır; böylece
          üye değerlerinin toplamı NAV&apos;a kuruşu kuruşuna eşittir.
        </p>
      </section>

      <section className="kart tablo-kap">
        <h2>Resmi (kesinleşmiş) NAV kayıtları</h2>
        {snapshots.length === 0 ? (
          <p className="muted">Henüz kesinleşmiş NAV yok. İlk katkı birime dönüşünce oluşur.</p>
        ) : (
          <table>
            <thead><tr><th>Gün</th><th className="sag">NAV (TL)</th><th className="sag">Birim</th><th className="sag">Birim fiyatı</th><th>Kontroller</th><th>Hesaplanma</th></tr></thead>
            <tbody>
              {snapshots.map((s) => (
                <tr key={s.id}>
                  <td>{s.nav_date}</td>
                  <td className="sag">{formatTl(s.nav)}</td>
                  <td className="sag">{formatQty(s.units_outstanding, 6)}</td>
                  <td className="sag">{formatTl(s.unit_price, 4)}</td>
                  <td>
                    <details>
                      <summary>{s.checks.filter((c) => c.status === "gecti").length} geçti, {s.checks.filter((c) => c.status === "henuz_yok").length} henüz yok</summary>
                      <ul className="kucuk">
                        {s.checks.map((c) => (
                          <li key={c.code}>{c.status === "gecti" ? "✓" : c.status === "henuz_yok" ? "…" : "✗"} {c.label}{c.detail ? ` (${c.detail})` : ""}</li>
                        ))}
                      </ul>
                    </details>
                  </td>
                  <td className="muted">{formatDateTime(s.computed_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="muted">
          Resmi NAV, o günün katkıları eklenmeden önceki değerdir ve o gün yapılan katkıların birim hesabında kullanılır. Kesinleşen
          NAV değiştirilemez; o güne veya öncesine yeni alım-satım yazılamaz.
        </p>
      </section>

      {hasCapability(authority, "fon_yonetimi") && (
        <section className="kart">
          <h2>Bir günün NAV&apos;ını kesinleştir</h2>
          <p className="muted">
            Katkılar birime dönüşürken NAV kendiliğinden kesinleşir. Ay sonu gibi kayıt günleri için elle de kesinleştirebilirsiniz. Gün
            bitmemişse, fiyat eksikse, onay bekleyen işlem veya fiyat varsa ya da mutabakat tutmuyorsa kesinleşmez.
          </p>
          <ActionForm action={freezeNavAction} submitLabel="NAV'ı kesinleştir" className="form-satir">
            <label>
              Gün
              <input name="date" type="date" required max={addDays(view.today, -1)} />
            </label>
          </ActionForm>
        </section>
      )}
    </main>
  );
}
