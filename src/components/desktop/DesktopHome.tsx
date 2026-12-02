import { now } from "@/lib/server/clock";
import Link from "next/link";
import type { Actor } from "@/lib/server/actor";
import { fundView } from "@/lib/server/finance/queries";
import { formatTl } from "@/lib/server/finance/money";
import { monthCloseStatus } from "@/lib/server/desktop/service";
import { formatDate } from "@/lib/web/format";
import { readUsbCopyInfo } from "@/lib/desktop-shared/backup-info";

/** Masaüstü ana sayfası: fonun bugünkü değeri, üyelerin payları ve bu ay yapılacaklar. */
export async function DesktopHome({ actor }: { actor: Actor }) {
  const backupDir = process.env.KAF_BACKUP_DIR;
  const [fund, close, usb] = await Promise.all([fundView(actor), monthCloseStatus(actor), backupDir ? readUsbCopyInfo(backupDir) : Promise.resolve(null)]);
  const usbDays = usb ? Math.floor((now().getTime() - new Date(usb.at).getTime()) / 86400_000) : null;
  const positions = fund.current?.positions.filter((p) => !p.units.isZero()) ?? [];
  const total = fund.current?.valuation.unitsOutstanding;
  return (
    <main>
      <h1>Kuzen Atılım Fonu</h1>
      {backupDir && close.month && (usbDays === null || usbDays > 31) && (
        <p className="alert alert-warn">
          {usbDays === null ? "Yedek henüz hiç USB belleğe kopyalanmadı." : `Yedek en son ${usbDays} gün önce USB belleğe kopyalandı.`}{" "}
          <Link href="/masaustu/yedek">Şimdi kopyalayın</Link>; bilgisayar bozulursa kayıtlar yalnızca bu kopyadan kurtarılır.
        </p>
      )}
      <div className="izgara">
        <section className="kart">
          <h2>Fonun bugünkü değeri</h2>
          {fund.current ? (
            <p>
              <strong className="buyuk" data-testid="ana-nav">{formatTl(fund.current.valuation.nav)} TL</strong>
              <br />
              <span className="muted">Birim değeri {formatTl(fund.current.unitPrice, 4)} TL · {formatDate(fund.today)}</span>
            </p>
          ) : (
            <p className="alert alert-warn">
              {formatDate(fund.pricingDay)} için fiyat eksik: {fund.missingPrices.join(", ")}. <Link href="/masaustu/fiyat">Fiyat girin</Link>; eksik fiyatla değer gösterilmez.
            </p>
          )}
        </section>
        <section className="kart">
          <h2>Ay sonu</h2>
          {!close.month ? (
            <p className="muted">Henüz kayıt yok. İlk iş: <Link href="/masaustu/uyeler">üyeleri ekleyin</Link>, sonra <Link href="/masaustu/para-girisi">para girişlerini</Link> yapın.</p>
          ) : close.ended ? (
            <p className="alert alert-warn">{close.month} ayı bitti ama kapanmadı. <Link href="/masaustu/ay-sonu">Ay sonu işlemlerine geçin.</Link></p>
          ) : (
            <p>Açık ay: <strong>{close.month}</strong>. Ay bitince banka bakiyesini girip ayı kapatırsınız.</p>
          )}
        </section>
        <section className="kart">
          <h2>Hızlı işlemler</h2>
          <p>
            <Link href="/masaustu/para-girisi">Para girişi</Link> · <Link href="/masaustu/cekim">Para çekme</Link> · <Link href="/masaustu/fiyat">Kur / altın fiyatı</Link> ·{" "}
            <Link href="/masaustu/alim-satim">Altın / döviz alım-satım</Link> · <Link href="/masaustu/ay-sonu">Ay sonu ve PDF</Link> ·{" "}
            <Link href="/masaustu/yedek">Yedek</Link>
          </p>
        </section>
      </div>
      <section className="kart">
        <h2>Üyelerin payları</h2>
        {positions.length === 0 ? (
          <p className="muted">Henüz birime çevrilmiş para yok.</p>
        ) : (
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
        )}
      </section>
    </main>
  );
}
