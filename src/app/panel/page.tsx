import Link from "next/link";
import { memberPanel, panelMembers } from "@/lib/server/reports/member";
import { pct } from "@/lib/server/reports/model";
import { formatTl } from "@/lib/server/finance/money";
import { requireActor } from "@/lib/web/auth";
import { ASSET_NAMES, MEMBER_STATUS_NAMES } from "@/lib/web/format";

export const metadata = { title: "Üye paneli" };

const date = (v: string) => `${v.slice(8, 10)}.${v.slice(5, 7)}.${v.slice(0, 4)}`;

export default async function PanelPage({ searchParams }: { searchParams: Promise<{ uye?: string }> }) {
  const actor = await requireActor();
  const { uye } = await searchParams;
  const members = await panelMembers(actor);
  const id = uye && members.some((m) => m.id === uye) ? uye : actor.memberId;
  const p = id ? await memberPanel(actor, id) : null;
  const tl = (v: { toFixed(): string } | null) => (v === null ? "–" : formatTl(v.toFixed()));
  const rate = (v: { toFixed(): string } | null) => (v === null ? "–" : pct(v.toFixed()));
  return (
    <main>
      <h1>Üye paneli</h1>
      <p className="muted">
        Bütün üyeler birbirinin katkı, birim, ortaklık oranı, değer ve işlem geçmişini görebilir. Üyeler ada göre listelenir; sıralama veya karşılaştırma yapılmaz.
      </p>
      <form method="get" className="kart form-satir">
        <label>Üye
          <select name="uye" defaultValue={id ?? undefined}>{members.map((m) => <option key={m.id} value={m.id}>{m.full_name}</option>)}</select>
        </label>
        <button type="submit" className="btn">Göster</button>
      </form>
      {p && (
        <>
          <section className="kart" data-testid="panel-ozet">
            <h2>{p.name} <span className="muted">({MEMBER_STATUS_NAMES[p.status] ?? p.status})</span></h2>
            {p.missingPrices.length > 0 && <p className="alert alert-error">Bugün için onaylı fiyat eksik ({p.missingPrices.join(", ")}); güncel değer hesaplanmadı. Tahmin yapılmaz.</p>}
            <table>
              <tbody>
                <tr><th>Toplam yatırılan para</th><td data-testid="yatirilan">{tl(p.invested)} TL</td></tr>
                <tr><th>Toplam çekilen para</th><td>{tl(p.withdrawn)} TL</td></tr>
                <tr><th>Toplam birim</th><td>{formatTl(p.units.toFixed(), 6)}</td></tr>
                <tr><th>Ortaklık oranı</th><td>{rate(p.share)}</td></tr>
                <tr><th>Güncel birim değeri</th><td>{p.unitPrice ? formatTl(p.unitPrice.toFixed(), 4) : "–"} TL</td></tr>
                <tr><th>Bugünkü fon değeri</th><td data-testid="guncel-deger">{tl(p.value)} TL</td></tr>
                <tr><th>Toplam kazanç / kayıp</th><td data-testid="kazanc">{tl(p.gain)} TL ({rate(p.gainRate)})</td></tr>
                <tr><th>Yıllık getiri (para ağırlıklı, XIRR)</th><td>{p.xirr ? pct(p.xirr.toFixed()) : "Hesaplanamıyor (en az bir gün ve bir katkı gerekir)"}</td></tr>
              </tbody>
            </table>
            <p className="muted">Kazanç = bugünkü değer + çekilen − yatırılan. Değerler bugünün onaylı fiyatlarıyla, günün bütün hareketleri dahil hesaplanır.</p>
          </section>
          <section className="kart tablo-kap">
            <h2>Fon performansı (zaman ağırlıklı)</h2>
            <table>
              <thead><tr><th>Süre</th><th>Başlangıç</th><th>Bitiş</th><th>Getiri</th></tr></thead>
              <tbody>
                {p.performance.map((r) => (
                  <tr key={r.label}><td>{r.label}</td><td>{r.startDate ? date(r.startDate) : "–"}</td><td>{r.endDate ? date(r.endDate) : "–"}</td><td>{r.rate === null ? (r.note ?? "–") : pct(r.rate)}</td></tr>
                ))}
              </tbody>
            </table>
            <p className="muted">Resmi NAV kayıtlarındaki birim değeri değişimi. Bütün üyeler için aynıdır; üyenin kendi getirisi edinim tablosunda ve XIRR&apos;dadır.</p>
          </section>
          <section className="kart tablo-kap">
            <h2>Katkı bazında performans</h2>
            {p.lots.length === 0 ? <p className="muted">Henüz birime dönüşmüş katkı yok.</p> : (
              <table data-testid="edinimler">
                <thead><tr><th>Tarih</th><th>Kaynak</th><th>Tutar (TL)</th><th>O günkü birim değeri</th><th>Alınan birim</th><th>Kalan birim</th><th>Bugünkü değer (TL)</th><th>Kazanç (TL)</th><th>Getiri</th></tr></thead>
                <tbody>
                  {p.lots.map((l) => (
                    <tr key={l.id}>
                      <td>{date(l.date)}</td>
                      <td>{l.source === "katki" ? "Katkı" : "Yatırım satış payı"}</td>
                      <td>{formatTl(l.amount.toFixed())}</td>
                      <td>{formatTl(l.acquiredPrice.toFixed(), 4)}</td>
                      <td>{formatTl(l.units.toFixed(), 6)}</td>
                      <td>{formatTl(l.remainingUnits.toFixed(), 6)}</td>
                      <td>{tl(l.value)}</td>
                      <td>{tl(l.gain)}</td>
                      <td>{rate(l.rate)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <p className="muted">Çekimler en eski edinimden başlayarak düşülür (ilk giren ilk çıkar). Kazanç, kalan birimlerin bugünkü değeri ile o kısmın maliyeti arasındaki farktır.</p>
          </section>
          <section className="kart tablo-kap">
            <h2>Aylık katkılar</h2>
            {p.monthly.length === 0 ? <p className="muted">Katkı yok.</p> : (
              <table><thead><tr><th>Ay</th><th>Katkı sayısı</th><th>Tutar (TL)</th></tr></thead>
                <tbody>{p.monthly.map((m) => <tr key={m.month}><td>{m.month}</td><td>{m.count}</td><td>{formatTl(m.amount.toFixed())}</td></tr>)}</tbody>
              </table>
            )}
          </section>
          {p.withdrawals.length > 0 && (
            <section className="kart tablo-kap">
              <h2>Çekimler</h2>
              <table><thead><tr><th>Tarih</th><th>İtfa edilen birim</th><th>Tutar (TL)</th></tr></thead>
                <tbody>{p.withdrawals.map((w, i) => <tr key={i}><td>{date(w.date)}</td><td>{formatTl(w.units.toFixed(), 6)}</td><td>{formatTl(w.amount.toFixed())}</td></tr>)}</tbody>
              </table>
            </section>
          )}
          <section className="kart tablo-kap">
            <h2>Varlık dağılımı</h2>
            <table><thead><tr><th>Varlık</th><th>Fondaki payı</th><th>Üyenin değerindeki karşılığı (TL)</th></tr></thead>
              <tbody>{p.assets.map((a) => <tr key={a.assetType}><td>{ASSET_NAMES[a.assetType] ?? a.assetType}</td><td>{pct(a.share.toFixed())}</td><td>{formatTl(a.value.toFixed())}</td></tr>)}</tbody>
            </table>
          </section>
          <p><Link href={`/raporlar?tur=uye&uye=${p.memberId}&baslangic=2020-01-01&bitis=${p.today}`}>Bu üyenin bütün hareketleri (rapor, PDF, Excel)</Link></p>
        </>
      )}
    </main>
  );
}
