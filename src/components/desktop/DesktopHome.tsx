import { now } from "@/lib/server/clock";
import Link from "next/link";
import type { Actor } from "@/lib/server/actor";
import { fundView } from "@/lib/server/finance/queries";
import { formatTl } from "@/lib/server/finance/money";
import { monthCloseStatus, monthName } from "@/lib/server/desktop/service";
import { dashboardCharts } from "@/lib/server/desktop/charts";
import { formatDate } from "@/lib/web/format";
import { readUsbCopyInfo } from "@/lib/desktop-shared/backup-info";
import { BarList, FlowChart, HistoryChart, SegmentedBar } from "@/components/charts/Charts";
import { Icon, type IconName } from "@/components/desktop/Icon";

const QUICK: { href: string; label: string; icon: IconName }[] = [
  { href: "/masaustu/para-girisi", label: "Para girişi", icon: "giris" },
  { href: "/masaustu/cekim", label: "Para çekme", icon: "cikis" },
  { href: "/masaustu/fiyat", label: "Kur / altın fiyatı", icon: "fiyat" },
  { href: "/masaustu/alim-satim", label: "Altın / döviz alım-satım", icon: "takas" },
  { href: "/masaustu/ay-sonu", label: "Ay sonu ve PDF", icon: "takvim" },
  { href: "/masaustu/yedek", label: "Yedek", icon: "yedek" },
];

/** Masaüstü ana sayfası: fonun bugünkü değeri, gerçek kayıtlardan grafikler, üyelerin payları ve bu ay yapılacaklar. */
export async function DesktopHome({ actor }: { actor: Actor }) {
  const backupDir = process.env.KAF_BACKUP_DIR;
  const [fund, close, usb] = await Promise.all([fundView(actor), monthCloseStatus(actor), backupDir ? readUsbCopyInfo(backupDir) : Promise.resolve(null)]);
  const charts = await dashboardCharts(actor, fund.current);
  const usbDays = usb ? Math.floor((now().getTime() - new Date(usb.at).getTime()) / 86400_000) : null;
  const positions = fund.current?.positions.filter((p) => !p.units.isZero()) ?? [];
  const total = fund.current?.valuation.unitsOutstanding;
  return (
    <main className="pano">
      <div className="sayfa-basi">
        <div>
          <h1>Kuzen Atılım Fonu</h1>
          <p className="muted">{formatDate(fund.today)} · bugünkü fiyatlarla</p>
        </div>
      </div>

      {backupDir && close.month && (usbDays === null || usbDays > 31) && (
        <p className="alert alert-warn">
          {usbDays === null ? "Yedek henüz hiç USB belleğe kopyalanmadı." : `Yedek en son ${usbDays} gün önce USB belleğe kopyalandı.`}{" "}
          <Link href="/masaustu/yedek">Şimdi kopyalayın</Link>; bilgisayar bozulursa kayıtlar yalnızca bu kopyadan kurtarılır.
        </p>
      )}

      {charts.pendingDeposits && (
        <p className="alert alert-warn" data-testid="bekleyen-uyari">
          {charts.pendingDeposits.count} para girişi ({charts.pendingDeposits.totalLabel} TL) kaydedildi ama henüz birime çevrilmedi, bu yüzden fon değerinde görünmüyor.{" "}
          {charts.pendingDeposits.todayCount > 0 && (
            <>Bugün tarihli girişler, bugünün gün sonu birim değeriyle çevrilir: gece 00:00&apos;dan sonra <Link href="/masaustu/para-girisi">Para girişi</Link> sayfasında &quot;Bekleyenleri işle&quot;ye basın.{" "}</>
          )}
          {charts.pendingDeposits.olderCount > 0 && (
            <>Geçmiş tarihli {charts.pendingDeposits.olderCount} kayıt da bekliyor; <Link href="/masaustu/para-girisi">Para girişi</Link> sayfasında &quot;Bekleyenleri işle&quot;ye basınca nedeni yazar (çoğunlukla o günün kur veya altın fiyatı eksiktir).</>
          )}
        </p>
      )}

      <div className="ust-sira">
        <section className="kart kahraman">
          <span className="etiket">Fonun bugünkü değeri</span>
          {fund.current ? (
            <>
              <strong className="kahraman-sayi" data-testid="ana-nav">{formatTl(fund.current.valuation.nav)} TL</strong>
              <span className="kahraman-alt">Birim değeri {formatTl(fund.current.unitPrice, 4)} TL</span>
              {charts.pendingDeposits && (
                <span className="kahraman-bekleyen" data-testid="bekleyen-giris">
                  + {charts.pendingDeposits.totalLabel} TL para girişi ({charts.pendingDeposits.count} kayıt) birime çevrilmeyi bekliyor; çevrilince fon değerine eklenir.
                </span>
              )}
            </>
          ) : (
            <p className="kahraman-uyari">
              {formatDate(fund.pricingDay)} için fiyat eksik: {fund.missingPrices.join(", ")}. <Link href="/masaustu/fiyat">Fiyat girin</Link>; eksik fiyatla değer gösterilmez.
            </p>
          )}
        </section>
        <section className="kart kpi">
          <span className="etiket">Kuruluştan beri birim değeri</span>
          {charts.sinceInception ? (
            <>
              <strong className={`kpi-sayi ${charts.sinceInception.positive ? "artis" : "azalis"}`} data-testid="kurulustan-beri">
                {charts.sinceInception.positive ? "▲" : "▼"} %{charts.sinceInception.percent}
              </strong>
              <span className="muted kucuk">Son resmi gün sonu: {charts.sinceInception.asOf}</span>
            </>
          ) : (
            <span className="muted kucuk">Henüz resmi gün sonu değeri yok.</span>
          )}
        </section>
        <section className="kart kpi">
          <span className="etiket">Pay sahibi üye</span>
          <strong className="kpi-sayi">{positions.length}</strong>
          <span className="muted kucuk">Birimi olan üye sayısı</span>
        </section>
        <section className="kart kpi">
          <span className="etiket">Ay sonu</span>
          {!close.month ? (
            <span className="muted kucuk">Henüz kayıt yok. İlk iş: <Link href="/masaustu/uyeler">üyeleri ekleyin</Link>, sonra <Link href="/masaustu/para-girisi">para girişlerini</Link> yapın.</span>
          ) : close.ended ? (
            <>
              <strong className="kpi-sayi kucuk-sayi">{monthName(close.month)}</strong>
              <span className="rozet rozet-uyari">Bitti, kapanmadı</span>
              <Link href="/masaustu/ay-sonu" className="kucuk">Ay sonu işlemlerine geçin</Link>
            </>
          ) : (
            <>
              <strong className="kpi-sayi kucuk-sayi">{monthName(close.month)}</strong>
              <span className="muted kucuk">Açık ay. Ay bitince banka bakiyesini girip kapatırsınız.</span>
            </>
          )}
        </section>
      </div>

      <div className="hizli" aria-label="Hızlı işlemler">
        {QUICK.map((q) => (
          <Link key={q.href} href={q.href} className="hizli-dugme">
            <Icon name={q.icon} />
            <span>{q.label}</span>
          </Link>
        ))}
      </div>

      <div className="iki-sutun genis-sol">
        <section className="kart">
          <h2>Değer geçmişi</h2>
          {charts.unitPrice.length < 2 ? (
            <p className="bos-grafik">Grafik, en az iki resmi gün sonu değeri oluşunca çizilir. Resmi gün sonu değeri; para girişi birime çevrildiğinde, para çekimi işlendiğinde ve ay kapanırken kaydedilir.</p>
          ) : (
            <>
              <HistoryChart unitPrice={charts.unitPrice} nav={charts.navHistory} />
              <details className="tablo-ac">
                <summary>Tablo olarak göster</summary>
                <div className="tablo-kap">
                  <table>
                    <thead><tr><th>Gün</th><th className="sag">Birim değeri (TL)</th><th className="sag">Fon büyüklüğü (TL)</th></tr></thead>
                    <tbody>
                      {charts.unitPrice.map((p, i) => (
                        <tr key={p.date}><td>{p.dateLabel}</td><td className="sag">{p.label}</td><td className="sag">{charts.navHistory[i]!.label}</td></tr>
                      )).reverse()}
                    </tbody>
                  </table>
                </div>
              </details>
            </>
          )}
        </section>
        <section className="kart">
          <h2>Varlık dağılımı</h2>
          {charts.allocation.length === 0 ? (
            <p className="bos-grafik">{fund.current ? "Fonda henüz varlık yok." : "Fiyat eksik olduğu için dağılım gösterilmiyor."}</p>
          ) : (
            <>
              <SegmentedBar slices={charts.allocation} testId="grafik-dagilim" />
              {charts.liabilitiesLabel && <p className="muted kucuk">Yükümlülükler: {charts.liabilitiesLabel} TL (fon değerinden düşülür).</p>}
            </>
          )}
        </section>
      </div>

      <div className="iki-sutun">
        <section className="kart">
          <h2>Üyelerin payları</h2>
          {positions.length === 0 ? (
            <p className="bos-grafik">Henüz birime çevrilmiş para yok.</p>
          ) : (
            <>
              <BarList items={charts.shares} testId="grafik-paylar" />
              <details className="tablo-ac">
                <summary>Tablo olarak göster</summary>
                <div className="tablo-kap">
                  <table>
                    <thead>
                      <tr><th>Üye</th><th className="sag">Birim</th><th className="sag">Pay</th><th className="sag">Değer (TL)</th></tr>
                    </thead>
                    <tbody>
                      {positions.map((p) => (
                        <tr key={p.memberId}>
                          <td>{p.fullName}</td>
                          <td className="sag">{formatTl(p.units, 6)}</td>
                          <td className="sag">%{total && !total.isZero() ? formatTl(p.units.div(total).times(100), 2) : "0"}</td>
                          <td className="sag">{formatTl(p.displayValue)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            </>
          )}
        </section>
        <section className="kart">
          <h2>Aylık para hareketi</h2>
          {charts.flows.length === 0 ? (
            <p className="bos-grafik">Son 12 ayda birime çevrilmiş para girişi veya üyeye itfa yok.</p>
          ) : (
            <>
              <FlowChart flows={charts.flows} testId="grafik-akis" />
              <details className="tablo-ac">
                <summary>Tablo olarak göster</summary>
                <div className="tablo-kap">
                  <table>
                    <thead><tr><th>Ay</th><th className="sag">Giriş (TL)</th><th className="sag">Çıkış (TL)</th></tr></thead>
                    <tbody>
                      {charts.flows.map((f) => (
                        <tr key={f.month}><td>{f.monthLabel}</td><td className="sag">{f.inflowLabel}</td><td className="sag">{f.outflowLabel}</td></tr>
                      )).reverse()}
                    </tbody>
                  </table>
                </div>
              </details>
            </>
          )}
        </section>
      </div>
    </main>
  );
}
