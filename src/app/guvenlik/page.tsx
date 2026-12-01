import { ActionForm } from "@/components/ActionForm";
import { StepUpBox } from "@/components/StepUpBox";
import { listMyDevices, listMySessions, myLoginHistory } from "@/lib/server/auth/session";
import { SECURITY } from "@/lib/server/config";
import { getMe } from "@/lib/server/members/queries";
import { requireActor } from "@/lib/web/auth";
import { formatDateTime, LOGIN_EVENT_NAMES } from "@/lib/web/format";
import { deviceLabel } from "@/lib/server/auth/device-label";
import {
  changePasswordAction,
  regenerateCodesAction,
  revokeDeviceAction,
  revokeOtherSessionsAction,
  revokeSessionAction,
  subscribePushAction,
  unsubscribePushAction,
} from "../actions/account";
import { PushToggle } from "@/components/PushToggle";

export const metadata = { title: "Güvenlik" };

export default async function SecurityPage() {
  const actor = await requireActor();
  const [me, sessions, devices, history] = await Promise.all([getMe(actor), listMySessions(actor), listMyDevices(actor), myLoginHistory(actor, 50)]);
  return (
    <main>
      <h1>Güvenlik</h1>
      <StepUpBox actor={actor} />

      <section className="kart">
        <h2>Telefon ve tarayıcı bildirimleri</h2>
        <p className="muted">Önemli bildirimler (onay bekleyen işlem, oylama, aylık rapor, ödeme) bu cihaza anlık bildirim olarak da gelir. E-posta her zaman gönderilir.</p>
        <PushToggle publicKey={process.env.KAF_VAPID_PUBLIC_KEY ?? null} subscribe={subscribePushAction} unsubscribe={unsubscribePushAction} />
      </section>

      <section className="kart tablo-kap">
        <h2>Açık oturumlar</h2>
        <table>
          <thead><tr><th>Cihaz</th><th>Açılış</th><th>Son etkinlik</th><th>IP</th><th></th></tr></thead>
          <tbody>
            {sessions.map((s) => (
              <tr key={s.id}>
                <td>{s.device_label ?? deviceLabel(s.user_agent)} {s.current && <span className="rozet">bu oturum</span>}</td>
                <td>{formatDateTime(s.created_at)}</td>
                <td>{formatDateTime(s.last_seen_at)}</td>
                <td>{s.ip ?? "–"}</td>
                <td>{!s.current && <ActionForm action={revokeSessionAction.bind(null, s.id)} submitLabel="Kapat" danger />}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {sessions.length > 1 && <ActionForm action={revokeOtherSessionsAction} submitLabel="Diğer bütün oturumları kapat" danger />}
        <p className="muted">Oturumlar {SECURITY.idleTimeoutMinutes} dakika hareketsizlikte ve en geç {SECURITY.absoluteSessionHours} saatte kapanır.</p>
      </section>

      <section className="kart tablo-kap">
        <h2>Tanınan cihazlar</h2>
        <p className="muted">Bu listede olmayan bir cihazdan giriş yapılınca size bildirim gelir. Cihazı kaldırmak oradaki oturumları da kapatır.</p>
        <table>
          <thead><tr><th>Cihaz</th><th>İlk giriş</th><th>Son görülme</th><th></th></tr></thead>
          <tbody>
            {devices.map((d) => (
              <tr key={d.id}>
                <td>{d.label}</td>
                <td>{formatDateTime(d.first_seen_at)}{d.first_ip ? ` · ${d.first_ip}` : ""}</td>
                <td>{formatDateTime(d.last_seen_at)}</td>
                <td><ActionForm action={revokeDeviceAction.bind(null, d.id)} submitLabel="Kaldır" danger /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <div className="izgara">
        <section className="kart">
          <h2>Şifre değiştir</h2>
          <ActionForm action={changePasswordAction} submitLabel="Şifreyi değiştir">
            <label>Mevcut şifre<input name="current" type="password" autoComplete="current-password" required /></label>
            <label>Yeni şifre (en az {SECURITY.passwordMinLength} karakter)<input name="next" type="password" autoComplete="new-password" required minLength={SECURITY.passwordMinLength} /></label>
            <label>Yeni şifre (tekrar)<input name="confirm" type="password" autoComplete="new-password" required /></label>
          </ActionForm>
        </section>
        <section className="kart">
          <h2>Kurtarma kodları</h2>
          <p>Kullanılmamış kod: <strong>{me.unusedRecoveryCodes}</strong></p>
          <p className="muted">Yeni kodlar üretince eski kodların hepsi geçersiz olur.</p>
          <ActionForm action={regenerateCodesAction} submitLabel="Yeni kurtarma kodları üret" />
        </section>
      </div>

      <section className="kart tablo-kap">
        <h2>Giriş geçmişi</h2>
        <table>
          <thead><tr><th>Zaman</th><th>Olay</th><th>IP</th><th>Cihaz</th></tr></thead>
          <tbody>
            {history.map((e) => (
              <tr key={e.id}>
                <td>{formatDateTime(e.occurred_at)}</td>
                <td>{LOGIN_EVENT_NAMES[e.event_type] ?? e.event_type}</td>
                <td>{e.ip ?? "–"}</td>
                <td>{deviceLabel(e.user_agent)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </main>
  );
}
