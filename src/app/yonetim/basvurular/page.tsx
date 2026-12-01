import { ActionForm } from "@/components/ActionForm";
import { StepUpBox } from "@/components/StepUpBox";
import { listApplicationLinks, listApplications } from "@/lib/server/members/applications";
import { now } from "@/lib/server/clock";
import { requirePageCapability } from "@/lib/web/auth";
import { formatDateTime } from "@/lib/web/format";
import { approveApplicationAction, createLinkAction, rejectApplicationAction, revokeLinkAction } from "../../actions/admin";

export const metadata = { title: "Başvurular" };

export default async function ApplicationsPage() {
  const { actor } = await requirePageCapability("uye_yonetimi");
  const [links, apps] = await Promise.all([listApplicationLinks(actor), listApplications(actor)]);
  const t = now().getTime();
  return (
    <main>
      <h1>Başvurular</h1>
      <StepUpBox actor={actor} />

      <section className="kart">
        <h2>Bekleyen ve geçmiş başvurular</h2>
        {apps.length === 0 ? (
          <p className="muted">Başvuru yok.</p>
        ) : (
          <div className="tablo-kap">
            <table>
              <thead>
                <tr><th>Başvuran</th><th>Mesaj</th><th>Tarih</th><th>Durum</th><th></th></tr>
              </thead>
              <tbody>
                {apps.map((a) => (
                  <tr key={a.id}>
                    <td>{a.full_name}<br /><span className="muted">{a.email}{a.phone ? ` · ${a.phone}` : ""}</span><br /><span className="muted">Bağlantı: {a.link_label}</span></td>
                    <td>{a.message ?? "–"}</td>
                    <td>{formatDateTime(a.submitted_at)}</td>
                    <td>
                      {a.status === "bekliyor" ? <span className="rozet rozet-uyari">Bekliyor</span>
                        : a.status === "onaylandi" ? <span className="rozet">Onaylandı ({a.decided_by_name})</span>
                        : <span className="rozet rozet-hata">Reddedildi ({a.decided_by_name}): {a.decision_reason}</span>}
                    </td>
                    <td>
                      {a.status === "bekliyor" && (
                        <div className="form">
                          <ActionForm action={approveApplicationAction.bind(null, a.id)} submitLabel="Onayla ve davet bağlantısı üret" />
                          <ActionForm action={rejectApplicationAction.bind(null, a.id)} submitLabel="Reddet" danger>
                            <input name="reason" placeholder="Ret gerekçesi" required minLength={3} aria-label="Ret gerekçesi" />
                          </ActionForm>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="kart">
        <h2>Başvuru bağlantısı oluştur</h2>
        <p className="muted">Bu bağlantıyı aile grubunda paylaşabilirsiniz. Başvuran kişi üye olmaz; siz onaylayınca davet bağlantısı üretilir.</p>
        <ActionForm action={createLinkAction} submitLabel="Bağlantı oluştur">
          <div className="form-satir">
            <label>
              Ad (ör. &quot;Kuzenler WhatsApp grubu&quot;)
              <input name="label" required maxLength={120} />
            </label>
            <label>
              Geçerlilik (gün)
              <input name="days" type="number" min={1} max={90} defaultValue={7} required />
            </label>
            <label>
              En fazla başvuru (boş: sınırsız)
              <input name="maxUses" type="number" min={1} max={500} />
            </label>
          </div>
        </ActionForm>
      </section>

      <section className="kart tablo-kap">
        <h2>Bağlantılar</h2>
        {links.length === 0 ? (
          <p className="muted">Bağlantı yok.</p>
        ) : (
          <table>
            <thead>
              <tr><th>Ad</th><th>Oluşturma</th><th>Son geçerlilik</th><th>Kullanım</th><th>Durum</th><th></th></tr>
            </thead>
            <tbody>
              {links.map((l) => {
                const open = !l.revoked_at && l.expires_at.getTime() > t && (l.max_uses === null || l.uses < l.max_uses);
                return (
                  <tr key={l.id}>
                    <td>{l.label}</td>
                    <td>{formatDateTime(l.created_at)}</td>
                    <td>{formatDateTime(l.expires_at)}</td>
                    <td>{l.uses}{l.max_uses ? ` / ${l.max_uses}` : ""}</td>
                    <td>{open ? <span className="rozet">Açık</span> : <span className="rozet rozet-hata">{l.revoked_at ? "İptal" : "Kapalı"}</span>}</td>
                    <td>{!l.revoked_at && <ActionForm action={revokeLinkAction.bind(null, l.id)} submitLabel="İptal et" danger />}</td>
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
