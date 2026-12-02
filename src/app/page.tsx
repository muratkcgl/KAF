import Link from "next/link";
import { DesktopHome } from "@/components/desktop/DesktopHome";
import { isDesktopApp } from "@/lib/server/config";
import { ActionForm } from "@/components/ActionForm";
import { ROLE_NAMES } from "@/lib/server/authz/roles";
import { myLoginHistory } from "@/lib/server/auth/session";
import { fundOverview, getMe, myNotifications } from "@/lib/server/members/queries";
import { requireActor } from "@/lib/web/auth";
import { fundView } from "@/lib/server/finance/queries";
import { YetkiHatasi } from "@/lib/server/errors";
import { formatTl } from "@/lib/server/finance/money";
import { formatDate, formatDateTime, formatQty, LOGIN_EVENT_NAMES, MEMBER_STATUS_NAMES } from "@/lib/web/format";
import { markReadAction } from "./actions/account";

export const metadata = { title: "Ana sayfa" };

export default async function Dashboard() {
  const actor = await requireActor();
  if (isDesktopApp()) return <DesktopHome actor={actor} />;
  const [me, overview, notifications, history, fund] = await Promise.all([
    getMe(actor),
    fundOverview(actor),
    myNotifications(actor, 10),
    myLoginHistory(actor, 5),
    fundView(actor).catch((e) => {
      if (e instanceof YetkiHatasi) return null; // aktif olmayan üye fon bilgisini görmez
      throw e;
    }),
  ]);
  const unread = notifications.filter((n) => !n.read_at);
  const lastLogin = history.filter((e) => e.event_type === "totp_dogru" || e.event_type === "kurtarma_kodu_kullanildi")[1];
  return (
    <main>
      <h1>Merhaba, {me.fullName}</h1>

      {me.unusedRecoveryCodes < 3 && (
        <p className="alert alert-warn">
          Kullanılmamış kurtarma kodunuz {me.unusedRecoveryCodes} adet kaldı. <Link href="/guvenlik">Güvenlik sayfasından yenileyin.</Link>
        </p>
      )}

      <div className="izgara">
        <section className="kart">
          <h2>Üyeliğim</h2>
          <p>
            Durum: <strong>{MEMBER_STATUS_NAMES[me.memberStatus ?? ""] ?? "–"}</strong>
            <br />
            Rol: <strong>{me.authority ? ROLE_NAMES[me.authority.role] : "–"}</strong>
            <br />
            Üyelik başlangıcı: {formatDate(me.joinedAt)}
          </p>
          {me.authority && me.authority.role === "yardimci_yonetici" && (
            <p className="muted">Görev yetkileri: {me.authority.permissions.size ? [...me.authority.permissions].join(", ") : "yok"}</p>
          )}
        </section>

        <section className="kart">
          <h2>Fon</h2>
          <p>
            Aktif üye: <span className="sayi" data-testid="aktif-uye-sayisi">{overview.activeMembers}</span>
            <br />
            <span className="muted">Toplam üye kaydı: {overview.allMembers} · Yönetici: {overview.admins}</span>
          </p>
          {!fund ? (
            <p className="muted">Fon bilgileri yalnızca aktif üyelere gösterilir.</p>
          ) : fund.current ? (
            <p>
              Güncel NAV: <strong data-testid="ana-nav">{formatTl(fund.current.valuation.nav)} TL</strong>
              <br />
              <span className="muted">Birim fiyatı {formatTl(fund.current.unitPrice, 4)} TL · {fund.today}</span>
            </p>
          ) : (
            <p className="alert alert-warn">
              Güncel değerleme için {fund.pricingDay} tarihli onaylı fiyat eksik ({fund.missingPrices.join(", ")}). Tahmini değer gösterilmez.
            </p>
          )}
          {fund?.lastOfficial && (
            <p className="muted">Son resmi NAV ({fund.lastOfficial.nav_date}): {formatTl(fund.lastOfficial.nav)} TL</p>
          )}
          <Link href="/fon">Fon ve üye payları →</Link>
        </section>

        {fund && <section className="kart">
          <h2>Payım</h2>
          <p>
            Birim: <strong data-testid="birimim">{formatQty(fund.me.units, 6)}</strong>
            <br />
            Değer: <strong data-testid="degerim">{fund.me.value ? `${formatTl(fund.me.value)} TL` : "–"}</strong>
            {fund.me.share && !fund.me.units.isZero() && <><br /><span className="muted">Fondaki payınız %{formatTl(fund.me.share.times(100), 4)}</span></>}
          </p>
          <Link href="/para-yatirma">Para yatır / bildirimlerim →</Link>
        </section>}

        <section className="kart">
          <h2>Güvenlik</h2>
          <p className="muted">
            Bir önceki girişiniz: {lastLogin ? `${formatDateTime(lastLogin.occurred_at)}${lastLogin.ip ? ` (IP ${lastLogin.ip})` : ""}` : "bu ilk girişiniz"}
          </p>
          <p className="muted">Kullanılmamış kurtarma kodu: {me.unusedRecoveryCodes}</p>
          <Link href="/guvenlik">Oturumlar, cihazlar ve giriş geçmişi →</Link>
        </section>
      </div>

      <section className="kart">
        <h2>Bildirimler {unread.length > 0 && <span className="rozet rozet-uyari">{unread.length} yeni</span>}</h2>
        {notifications.length === 0 ? (
          <p className="muted">Bildirim yok.</p>
        ) : (
          <>
            <ul>
              {notifications.map((n) => (
                <li key={n.id}>
                  <strong>{n.title}</strong> <span className="muted">{formatDateTime(n.created_at)}</span>
                  <br />
                  {n.body}
                </li>
              ))}
            </ul>
            {unread.length > 0 && <ActionForm action={markReadAction} submitLabel="Okundu işaretle" />}
          </>
        )}
        <p className="muted">
          E-posta bildirimleri: e-posta servisi henüz seçilmediği için gönderilmiyor; bildirimler yalnızca burada görünür.
        </p>
      </section>

      <section className="kart">
        <h2>Son hareketler</h2>
        <ul className="muted">
          {history.map((e) => (
            <li key={e.id}>
              {formatDateTime(e.occurred_at)}: {LOGIN_EVENT_NAMES[e.event_type] ?? e.event_type}
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
