import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionForm } from "@/components/ActionForm";
import { StepUpBox } from "@/components/StepUpBox";
import { ROLE_NAMES } from "@/lib/server/authz/roles";
import { KafError } from "@/lib/server/errors";
import { getMemberDetail, listPermissionCatalog } from "@/lib/server/members/queries";
import { requirePageCapability } from "@/lib/web/auth";
import { formatDate, formatDateTime, MEMBER_STATUS_NAMES, USER_STATUS_NAMES } from "@/lib/web/format";
import { assignRoleAction, grantPermissionAction, revokePermissionAction, setAccessAction } from "../../actions/admin";

export const metadata = { title: "Üye ayrıntısı" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function MemberDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { actor } = await requirePageCapability("uye_yonetimi");
  if (!UUID.test(id)) notFound();
  let detail;
  try {
    detail = await getMemberDetail(actor, id);
  } catch (e) {
    if (e instanceof KafError && e.code === "bulunamadi") notFound();
    throw e;
  }
  const catalog = await listPermissionCatalog();
  const { member, roles, permissions } = detail;
  const self = member.member_id === actor.memberId;
  const isMain = member.role === "ana_yonetici";
  return (
    <main>
      <p><Link href="/uyeler">← Üyeler</Link></p>
      <h1>{member.full_name}</h1>
      <div className="kart">
        <p>
          {member.email} · Rol: <strong>{ROLE_NAMES[member.role]}</strong> · Üyelik: {MEMBER_STATUS_NAMES[member.status]} · Giriş
          erişimi: <strong>{USER_STATUS_NAMES[member.user_status ?? ""]}</strong> · Başlangıç: {formatDate(member.joined_at)}
        </p>
        {isMain && <p className="muted">Ana yönetici değişikliği tüm üyelerin oy kullandığı ve en az 2/3&apos;ünün onayladığı bir oylama gerektirir (Aşama 4).</p>}
        {self && <p className="muted">Kendi rolünüzü, yetkinizi veya erişiminizi değiştiremezsiniz.</p>}
      </div>

      {!self && !isMain && (
        <>
          <StepUpBox actor={actor} />
          <div className="izgara">
            <section className="kart">
              <h2>Rol</h2>
              <ActionForm action={assignRoleAction.bind(null, member.member_id)} submitLabel="Rolü değiştir">
                <label>
                  Yeni rol
                  <select name="role" defaultValue={member.role === "uye" ? "yardimci_yonetici" : "uye"}>
                    <option value="uye">Üye</option>
                    <option value="yardimci_yonetici">Yardımcı yönetici</option>
                  </select>
                </label>
                <label>
                  Gerekçe
                  <input name="reason" required minLength={3} maxLength={500} />
                </label>
              </ActionForm>
            </section>

            <section className="kart">
              <h2>Giriş erişimi</h2>
              <p className="muted">Askıya almak yalnızca girişi kapatır ve açık oturumları sonlandırır; üyelik ve haklar etkilenmez.</p>
              <ActionForm
                action={setAccessAction.bind(null, member.member_id)}
                submitLabel={member.user_status === "aktif" ? "Erişimi askıya al" : "Erişimi aç"}
                danger={member.user_status === "aktif"}
              >
                <input type="hidden" name="status" value={member.user_status === "aktif" ? "askida" : "aktif"} />
                <label>
                  Gerekçe
                  <input name="reason" required minLength={3} maxLength={500} />
                </label>
              </ActionForm>
            </section>
          </div>

          {member.role === "yardimci_yonetici" && (
            <section className="kart">
              <h2>Görev yetkisi ver</h2>
              <ActionForm action={grantPermissionAction.bind(null, member.member_id)} submitLabel="Yetki ver" className="form">
                <div className="form-satir">
                  <label>
                    Yetki
                    <select name="permission">
                      {catalog.map((p) => (
                        <option key={p.code} value={p.code}>{p.name}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Bitiş tarihi (boş: süresiz)
                    <input type="date" name="validUntil" />
                  </label>
                </div>
                <label>
                  Gerekçe
                  <input name="reason" required minLength={3} maxLength={500} />
                </label>
              </ActionForm>
              <p className="muted">Bu yetkilerin açtığı işlemler (ödeme kontrolü, ekstre, ikinci onay…) Aşama 2-3&apos;te gelecek; şimdiden kaydedilir.</p>
            </section>
          )}
        </>
      )}

      <section className="kart tablo-kap">
        <h2>Görev yetkileri</h2>
        {permissions.length === 0 ? (
          <p className="muted">Kayıt yok.</p>
        ) : (
          <table>
            <thead>
              <tr><th>Yetki</th><th>Veren</th><th>Verilme</th><th>Bitiş</th><th>Durum</th><th></th></tr>
            </thead>
            <tbody>
              {permissions.map((p) => (
                <tr key={p.id}>
                  <td>{p.permission_name}<br /><span className="muted">{p.reason}</span></td>
                  <td>{p.granted_by_name}</td>
                  <td>{formatDateTime(p.granted_at)}</td>
                  <td>{p.valid_until ? formatDateTime(p.valid_until) : "Süresiz"}</td>
                  <td>
                    {p.active ? <span className="rozet">Geçerli</span> : <span className="rozet rozet-hata">{p.revoked_at ? `Geri alındı: ${p.revoke_reason ?? ""}` : "Süresi doldu"}</span>}
                  </td>
                  <td>
                    {p.active && !self && (
                      <ActionForm action={revokePermissionAction.bind(null, member.member_id, p.id)} submitLabel="Geri al" danger>
                        <input name="reason" placeholder="Gerekçe" required minLength={3} aria-label="Geri alma gerekçesi" />
                      </ActionForm>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="kart tablo-kap">
        <h2>Rol geçmişi</h2>
        <table>
          <thead>
            <tr><th>Rol</th><th>Başlangıç</th><th>Bitiş</th><th>Atayan</th><th>Gerekçe</th></tr>
          </thead>
          <tbody>
            {roles.map((r) => (
              <tr key={r.id}>
                <td>{ROLE_NAMES[r.role]}</td>
                <td>{formatDateTime(r.valid_from)}</td>
                <td>{r.valid_to ? formatDateTime(r.valid_to) : "Devam ediyor"}</td>
                <td>{r.assigned_by_name ?? "Sistem kurulumu"}</td>
                <td>{r.reason}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </main>
  );
}
