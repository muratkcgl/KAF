import { ActionForm } from "@/components/ActionForm";
import { StepUpBox } from "@/components/StepUpBox";
import { hasCapability } from "@/lib/server/authz/roles";
import { listProposals, proposalVotes } from "@/lib/server/governance/proposals";
import { listMembers } from "@/lib/server/members/queries";
import { currentAuthority, requireActor } from "@/lib/web/auth";
import { PROPOSAL_KIND_NAMES, PROPOSAL_STATUS_NAMES, formatDateTime } from "@/lib/web/format";
import { cancelProposalAction, createProposalAction, voteAction } from "../actions/governance";

export const metadata = { title: "Oylama" };

export default async function VotingPage() {
  const actor = await requireActor();
  const authority = await currentAuthority();
  const canPropose = hasCapability(authority, "fon_yonetimi");
  const isActive = authority?.memberStatus === "aktif";
  const [proposals, members] = await Promise.all([listProposals(actor), listMembers(actor)]);
  const votes = new Map(await Promise.all(proposals.slice(0, 30).map(async (p) => [p.id, await proposalVotes(actor, p.id)] as const)));
  const candidates = members.filter((m) => m.status === "aktif" && m.role !== "ana_yonetici");
  return (
    <main>
      <h1>Oylama</h1>
      <p className="muted">
        Her üyenin bir oyu vardır; birim sayısı önemli değildir. Oy listesi teklif açıldığında belirlenir. Kararın kabul edilmesi için listedeki
        herkesin oy vermesi ve en az 2/3&apos;ünün &quot;evet&quot; demesi gerekir; süre dolduğunda herkes oy vermediyse oylama sonuçsuz kapanır.
        Oy değiştirilemez. Oylama sürerken kimin oy verdiği görünür, ne oy verdiği oylama bitince görünür. Geçici devir döneminde önemli
        işlemlerin onayında salt çoğunluk yeterlidir.
      </p>
      {isActive && <StepUpBox actor={actor} />}

      {isActive && (
        <section className="kart">
          <h2>Yeni teklif</h2>
          <ActionForm action={createProposalAction} submitLabel="Oylamaya sun">
            <div className="form-satir">
              <label>
                Tür
                <select name="kind" required>
                  {canPropose && <option value="diger">Diğer önemli karar</option>}
                  {canPropose && <option value="dagitim">Kazanç dağıtımı</option>}
                  {canPropose && <option value="kapanis">Fonun kapatılması</option>}
                  <option value="yonetici_degisikligi">Ana yönetici değişikliği</option>
                </select>
              </label>
              <label>
                Yeni ana yönetici (yalnızca yönetici değişikliğinde)
                <select name="newAdminMemberId">
                  <option value="">–</option>
                  {candidates.map((m) => <option key={m.member_id} value={m.member_id}>{m.full_name}</option>)}
                </select>
              </label>
            </div>
            <label>Başlık<input name="title" required minLength={3} maxLength={200} /></label>
            <label>Açıklama<textarea name="body" required minLength={3} maxLength={5000} rows={4} /></label>
            <p className="muted">
              Yeni yatırım teklifi Yatırımlar, tarihsel düzeltme Düzeltmeler ekranından açılır. Kazanç dağıtımı ve fonun kapatılması kabul edilirse
              kayda geçer; uygulaması ayrı işlemlerle yapılır.
            </p>
          </ActionForm>
        </section>
      )}

      <section className="kart">
        <h2>Teklifler</h2>
        {proposals.length === 0 ? <p className="muted">Henüz teklif yok.</p> : (
          <div data-testid="teklifler">
            {proposals.map((p) => {
              const v = votes.get(p.id) ?? [];
              return (
                <article key={p.id} className="kart" data-testid={`teklif-${p.status}`}>
                  <h3>{p.title}</h3>
                  <p className="muted">
                    {PROPOSAL_KIND_NAMES[p.kind] ?? p.kind} · {p.rule === "salt_cogunluk" ? "salt çoğunluk" : "herkes oy verir, en az 2/3 evet"} ·
                    açan {p.opened_by_name}, {formatDateTime(p.opened_at)} · son gün {formatDateTime(p.closes_at)}
                  </p>
                  <p style={{ whiteSpace: "pre-wrap" }}>{p.body}</p>
                  <p>
                    <strong>{PROPOSAL_STATUS_NAMES[p.status] ?? p.status}</strong> · {p.voted}/{p.voters} oy kullanıldı
                    {p.status !== "acik" && p.status !== "iptal" && <> · {p.yes_count ?? 0} evet, {p.no_count ?? 0} hayır</>}
                    {p.applied_at && <> · uygulandı {formatDateTime(p.applied_at)}</>}
                  </p>
                  {p.status === "acik" && p.i_can_vote && !p.my_vote && (
                    <div className="form-satir">
                      <ActionForm action={voteAction.bind(null, p.id, "evet")} submitLabel="Evet" />
                      <ActionForm action={voteAction.bind(null, p.id, "hayir")} submitLabel="Hayır" danger />
                    </div>
                  )}
                  {p.my_vote && <p className="muted">Oyunuz: {p.my_vote === "evet" ? "Evet" : "Hayır"}</p>}
                  {p.status === "acik" && p.opened_by === actor.userId && p.voted === 0 && (
                    <ActionForm action={cancelProposalAction.bind(null, p.id)} submitLabel="Teklifi geri çek" danger>
                      <input name="reason" required minLength={3} placeholder="Gerekçe" aria-label="Geri çekme gerekçesi" />
                    </ActionForm>
                  )}
                  {v.length > 0 && (
                    <details>
                      <summary>Oy listesi</summary>
                      <table>
                        <thead><tr><th>Üye</th><th>Oy</th><th>Zaman</th></tr></thead>
                        <tbody>
                          {v.map((x) => (
                            <tr key={x.member_name}>
                              <td>{x.member_name}{x.removed_reason && <><br /><span className="muted">Listeden çıkarıldı: {x.removed_reason}</span></>}</td>
                              <td>{x.choice ? (x.choice === "evet" ? "Evet" : "Hayır") : x.voted_at ? "Oy verdi (gizli)" : "–"}</td>
                              <td>{x.voted_at ? formatDateTime(x.voted_at) : "–"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </details>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>
    </main>
  );
}
