import Link from "next/link";
import { ActionForm } from "@/components/ActionForm";
import { StepUpBox } from "@/components/StepUpBox";
import { hasCapability } from "@/lib/server/authz/roles";
import { todayIstanbul } from "@/lib/server/finance/dates";
import { formatTl } from "@/lib/server/finance/money";
import { ledgerAccountOptions, listCorrections } from "@/lib/server/governance/corrections";
import { listMembers } from "@/lib/server/members/queries";
import { currentAuthority, requireActor } from "@/lib/web/auth";
import { CORRECTION_STATUS_NAMES, PROPOSAL_STATUS_NAMES, formatDateTime } from "@/lib/web/format";
import { createCorrectionAction, retryCorrectionAction } from "../actions/governance";

export const metadata = { title: "Tarihsel düzeltmeler" };

export default async function CorrectionsPage() {
  const actor = await requireActor();
  const authority = await currentAuthority();
  const canCreate = hasCapability(authority, "fon_yonetimi");
  const [rows, accounts, members] = await Promise.all([
    listCorrections(actor), canCreate ? ledgerAccountOptions(actor) : Promise.resolve([]), canCreate ? listMembers(actor) : Promise.resolve([]),
  ]);
  const today = todayIstanbul();
  return (
    <main>
      <h1>Tarihsel düzeltmeler</h1>
      <p className="muted">
        NAV&apos;ı kesinleşmiş bir güne ait hata, eski kayıtlar silinmeden veya değiştirilmeden düzeltilir: düzeltme üye oylamasına sunulur (herkes oy verir,
        en az 2/3 evet) ve kabul edilirse <strong>onaylandığı günün</strong> kaydı olarak deftere yazılır. Geçmiş NAV&apos;lar ve verilmiş birimler
        değişmez; düzeltmenin hangi tarihe ait olduğu kayıtta görünür.
      </p>
      {canCreate && <StepUpBox actor={actor} />}

      {canCreate && (
        <section className="kart">
          <h2>Yeni düzeltme talebi</h2>
          <ActionForm action={createCorrectionAction} submitLabel="Oylamaya sun">
            <div className="form-satir">
              <label>Düzeltilen tarih<input name="refersToDate" type="date" required max={today} /></label>
              <label>Başlık<input name="title" required minLength={3} maxLength={200} /></label>
            </div>
            <label>Gerekçe (ne yanlış kaydedildi, nasıl anlaşıldı)<textarea name="reason" required minLength={10} maxLength={5000} rows={3} /></label>
            <p className="muted">Defter satırları: borç pozitif, alacak negatif (ör. 50 ve -50). Toplam sıfır olmalı. TL dışı hesaplarda miktar da girin.</p>
            {[0, 1, 2, 3].map((i) => (
              <div className="form-satir" key={i}>
                <label>
                  Hesap {i + 1}
                  <select name={`code${i}`}>
                    <option value="">–</option>
                    {accounts.map((a) => <option key={a.code} value={a.code}>{a.code} {a.name}</option>)}
                  </select>
                </label>
                <label>TL tutarı<input name={`tl${i}`} inputMode="decimal" /></label>
                <label>Miktar (TL dışı)<input name={`qty${i}`} inputMode="decimal" /></label>
              </div>
            ))}
            <p className="muted">Birim düzeltmesi (gerekirse): üyenin birimine eklenecek (+) veya çıkarılacak (−) birim.</p>
            {[0, 1].map((i) => (
              <div className="form-satir" key={i}>
                <label>
                  Üye
                  <select name={`unitMember${i}`}>
                    <option value="">–</option>
                    {members.map((m) => <option key={m.member_id} value={m.member_id}>{m.full_name}</option>)}
                  </select>
                </label>
                <label>Birim<input name={`units${i}`} inputMode="decimal" /></label>
              </div>
            ))}
            <label>Belge<input name="evidence" type="file" accept="application/pdf,image/jpeg,image/png" /></label>
          </ActionForm>
        </section>
      )}

      <section className="kart">
        <h2>Düzeltme talepleri</h2>
        {rows.length === 0 ? <p className="muted">Henüz düzeltme talebi yok.</p> : (
          <div data-testid="duzeltmeler">
            {rows.map((c) => (
              <article key={c.id} className="kart">
                <h3>{c.title}</h3>
                <p className="muted">{c.refers_to_date} tarihine ait · açan {c.created_by_name}, {formatDateTime(c.created_at)}</p>
                <p style={{ whiteSpace: "pre-wrap" }}>{c.reason}</p>
                <p>
                  <strong>{CORRECTION_STATUS_NAMES[c.status] ?? c.status}</strong>
                  {c.proposal_status && <> · oylama: <Link href="/oylama">{PROPOSAL_STATUS_NAMES[c.proposal_status] ?? c.proposal_status}</Link></>}
                  {c.applied_at && <> · uygulandı {formatDateTime(c.applied_at)}</>}
                </p>
                {c.lines.length > 0 && (
                  <table>
                    <thead><tr><th>Hesap</th><th className="sag">Borç (TL)</th><th className="sag">Alacak (TL)</th></tr></thead>
                    <tbody>
                      {c.lines.map((l, i) => (
                        <tr key={i}>
                          <td>{l.code} {l.name}</td>
                          <td className="sag">{Number(l.tl_amount) > 0 ? formatTl(l.tl_amount) : ""}</td>
                          <td className="sag">{Number(l.tl_amount) < 0 ? formatTl(l.tl_amount.replace("-", "")) : ""}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                {c.units.map((u) => <p key={u.member_name}>Birim düzeltmesi: {u.member_name} {u.units_delta}</p>)}
                {c.evidence_file_id && <a href={`/dosya/${c.evidence_file_id}`} target="_blank" rel="noopener">Belge</a>}
                {c.status === "oylamada" && c.proposal_status === "kabul" && canCreate && (
                  <ActionForm action={retryCorrectionAction.bind(null, c.id)} submitLabel="Kabul edilen düzeltmeyi uygula" />
                )}
              </article>
            ))}
          </div>
        )}
      </section>
    </main>
  );
}
