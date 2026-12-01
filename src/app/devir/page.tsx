import { ActionForm } from "@/components/ActionForm";
import { StepUpBox } from "@/components/StepUpBox";
import { PERMISSION_CODES } from "@/lib/server/authz/roles";
import { consentKeys, listDelegations, pendingDoubleApprovals } from "@/lib/server/governance/delegation";
import { listMembers } from "@/lib/server/members/queries";
import { now } from "@/lib/server/clock";
import { currentAuthority, requireActor } from "@/lib/web/auth";
import { PROPOSAL_STATUS_NAMES, formatDateTime } from "@/lib/web/format";
import { createDelegationAction, endDelegationAction, requestConsentAction } from "../actions/governance";

export const metadata = { title: "Geçici devir" };

export default async function DelegationPage() {
  const actor = await requireActor();
  const authority = await currentAuthority();
  const [rows, members, pending] = await Promise.all([listDelegations(actor), listMembers(actor), pendingDoubleApprovals(actor)]);
  const isMain = authority?.role === "ana_yonetici";
  const isDelegate = Boolean(authority?.delegate);
  const at = now().getTime();
  const deputies = members.filter((m) => m.role === "yardimci_yonetici" && m.status === "aktif");
  const active = rows.find((r) => !r.revoked_at && r.starts_at.getTime() <= at && at < r.ends_at.getTime());
  return (
    <main>
      <h1>Geçici yönetici devri</h1>
      <p className="muted">
        Ana yönetici, yetkilerini başlangıç ve bitiş zamanıyla (en fazla 90 gün) bir yardımcı yöneticiye geçici olarak devredebilir. Devir süresince
        ana yöneticinin yönetim yetkileri askıya alınır; süre bitince veya ana yönetici devri bitirince yetkiler kendiliğinden geri döner. Devralan
        kişinin önemli işlemleri (çift onaylı işlemlerin onayı, rol, görev yetkisi ve limit değişiklikleri) üyelerin salt çoğunluk onayını gerektirir.
      </p>
      {(isMain || isDelegate) && <StepUpBox actor={actor} />}
      <p data-testid="devir-durumu">
        {active ? <>Şu an yetkiler <strong>{active.delegate_name}</strong> kişisinde, {formatDateTime(active.ends_at)} tarihine kadar.</> : "Şu an geçici devir yok."}
      </p>

      {isMain && !active && (
        <section className="kart">
          <h2>Yetkileri geçici devret</h2>
          {deputies.length === 0 ? <p className="muted">Devir için önce bir yardımcı yönetici atanmalı.</p> : (
            <ActionForm action={createDelegationAction} submitLabel="Devret">
              <div className="form-satir">
                <label>Yardımcı yönetici<select name="delegateMemberId" required>{deputies.map((m) => <option key={m.member_id} value={m.member_id}>{m.full_name}</option>)}</select></label>
                <label>Başlangıç (boşsa hemen)<input name="startsAt" type="datetime-local" /></label>
                <label>Bitiş<input name="endsAt" type="datetime-local" required /></label>
              </div>
              <label>Gerekçe<input name="reason" required minLength={3} maxLength={500} /></label>
            </ActionForm>
          )}
        </section>
      )}

      {isDelegate && (
        <section className="kart">
          <h2>Önemli işlemi üye onayına sun</h2>
          <p className="muted">Üyelerin yarısından fazlası &quot;evet&quot; derse onay bir kez kullanılabilir; işlemi onay çıktıktan sonra ilgili ekrandan yapın.</p>
          {pending.length > 0 && (
            <table data-testid="onay-bekleyenler">
              <thead><tr><th>Onay bekleyen işlem</th><th>Üye onayı</th><th></th></tr></thead>
              <tbody>
                {pending.map((p) => (
                  <tr key={p.id}>
                    <td>{p.label}</td>
                    <td>{p.consent ? PROPOSAL_STATUS_NAMES[p.consent] ?? p.consent : "–"}</td>
                    <td>
                      {(!p.consent || ["red", "sonucsuz", "iptal"].includes(p.consent)) && (
                        <ActionForm action={requestConsentAction} submitLabel="Üye onayına sun">
                          <input type="hidden" name="key" value={consentKeys.approval(p.subject_type, p.id)} />
                          <input type="hidden" name="title" value={`Devir döneminde onay: ${p.label}`.slice(0, 200)} />
                          <input name="body" required minLength={3} placeholder="Neden şimdi onaylanmalı?" aria-label="Açıklama" />
                        </ActionForm>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <h3>Rol, görev yetkisi veya limit değişikliği</h3>
          <ActionForm action={requestConsentAction} submitLabel="Rol değişikliğini onaya sun">
            <div className="form-satir">
              <label>
                İşlem
                <select name="key" required>
                  {members.filter((m) => m.status === "aktif" && m.role !== "ana_yonetici" && m.member_id !== actor.memberId).flatMap((m) => [
                    <option key={`${m.member_id}y`} value={consentKeys.role(m.member_id, "yardimci_yonetici")}>{m.full_name}: yardımcı yönetici yap</option>,
                    <option key={`${m.member_id}u`} value={consentKeys.role(m.member_id, "uye")}>{m.full_name}: üye yap</option>,
                    ...PERMISSION_CODES.flatMap((c) => [
                      <option key={`${m.member_id}${c}v`} value={consentKeys.grant(m.member_id, c)}>{m.full_name}: {c} yetkisi ver</option>,
                      <option key={`${m.member_id}${c}a`} value={consentKeys.revoke(m.member_id, c)}>{m.full_name}: {c} yetkisini al</option>,
                    ]),
                  ])}
                </select>
              </label>
              <label>Başlık<input name="title" required minLength={3} maxLength={200} /></label>
            </div>
            <label>Açıklama<input name="body" required minLength={3} /></label>
          </ActionForm>
          <ActionForm action={requestConsentAction} submitLabel="Limit değişikliğini onaya sun">
            <p className="muted">Anahtar biçimi: limit:tür:tutar (ör. limit:gider:2000). Tutar, limit ekranına gireceğinizle aynı olmalı.</p>
            <div className="form-satir">
              <label>İşlem<input name="key" required pattern="limit:(odeme|gider|alim_satim):[0-9]+(\.[0-9]+)?" placeholder="limit:gider:2000" /></label>
              <label>Başlık<input name="title" required minLength={3} maxLength={200} /></label>
            </div>
            <label>Açıklama<input name="body" required minLength={3} /></label>
          </ActionForm>
        </section>
      )}

      <section className="kart tablo-kap">
        <h2>Devir geçmişi</h2>
        {rows.length === 0 ? <p className="muted">Henüz devir yapılmadı.</p> : (
          <table data-testid="devirler">
            <thead><tr><th>Devralan</th><th>Başlangıç</th><th>Bitiş</th><th>Gerekçe</th><th>Durum</th><th></th></tr></thead>
            <tbody>
              {rows.map((r) => {
                const live = !r.revoked_at && at < r.ends_at.getTime();
                return (
                  <tr key={r.id}>
                    <td>{r.delegate_name}</td>
                    <td>{formatDateTime(r.starts_at)}</td>
                    <td>{formatDateTime(r.ends_at)}</td>
                    <td>{r.reason}</td>
                    <td>{r.revoked_at ? `Erken bitirildi (${formatDateTime(r.revoked_at)}): ${r.revoke_reason}` : live ? (r.starts_at.getTime() <= at ? "Sürüyor" : "Başlamadı") : "Süresi doldu"}</td>
                    <td>{isMain && live && (
                      <ActionForm action={endDelegationAction.bind(null, r.id)} submitLabel="Devri bitir" danger>
                        <input name="reason" required minLength={3} placeholder="Gerekçe" aria-label="Bitirme gerekçesi" />
                      </ActionForm>
                    )}</td>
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
