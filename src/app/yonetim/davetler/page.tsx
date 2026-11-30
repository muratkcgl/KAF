import { ActionForm } from "@/components/ActionForm";
import { StepUpBox } from "@/components/StepUpBox";
import { listInvitations } from "@/lib/server/members/invitations";
import { now } from "@/lib/server/clock";
import { requirePageCapability } from "@/lib/web/auth";
import { formatDateTime } from "@/lib/web/format";
import { createInvitationAction, revokeInvitationAction } from "../../actions/admin";

export const metadata = { title: "Davetler" };

export default async function InvitationsPage() {
  const { actor } = await requirePageCapability("uye_yonetimi");
  const invitations = await listInvitations(actor);
  const t = now().getTime();
  return (
    <main>
      <h1>Davetler</h1>
      <StepUpBox actor={actor} />
      <section className="kart">
        <h2>Yeni davet</h2>
        <p className="muted">
          Davet edilen kişi bağlantıyı açıp şifresini belirler ve doğrulama uygulamasını kurar; ardından üyeliği aktif olur. E-posta
          servisi henüz kurulmadığı için bağlantıyı kişiye kendiniz iletmelisiniz.
        </p>
        <ActionForm action={createInvitationAction} submitLabel="Davet oluştur">
          <div className="form-satir">
            <label>
              Ad soyad
              <input name="fullName" required minLength={2} maxLength={120} />
            </label>
            <label>
              E-posta
              <input name="email" type="email" required />
            </label>
          </div>
        </ActionForm>
      </section>
      <section className="kart tablo-kap">
        <h2>Davet geçmişi</h2>
        {invitations.length === 0 ? (
          <p className="muted">Henüz davet yok.</p>
        ) : (
          <table>
            <thead>
              <tr><th>Kişi</th><th>Oluşturan</th><th>Oluşturma</th><th>Durum</th><th></th></tr>
            </thead>
            <tbody>
              {invitations.map((i) => {
                const open = !i.accepted_at && !i.revoked_at && i.expires_at.getTime() > t;
                return (
                  <tr key={i.id}>
                    <td>{i.full_name}<br /><span className="muted">{i.email}</span></td>
                    <td>{i.created_by_name}</td>
                    <td>{formatDateTime(i.created_at)}</td>
                    <td>
                      {i.accepted_at ? <span className="rozet">Kabul edildi {formatDateTime(i.accepted_at)}</span>
                        : i.revoked_at ? <span className="rozet rozet-hata">İptal: {i.revoke_reason}</span>
                        : open ? <span className="rozet rozet-uyari">Bekliyor (son: {formatDateTime(i.expires_at)})</span>
                        : <span className="rozet rozet-hata">Süresi doldu</span>}
                    </td>
                    <td>
                      {open && (
                        <ActionForm action={revokeInvitationAction.bind(null, i.id)} submitLabel="İptal et" danger>
                          <input name="reason" placeholder="Gerekçe" required minLength={3} aria-label="İptal gerekçesi" />
                        </ActionForm>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}
