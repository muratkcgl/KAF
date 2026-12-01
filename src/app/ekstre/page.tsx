import { ActionForm } from "@/components/ActionForm";
import { StepUpBox } from "@/components/StepUpBox";
import { hasCapability } from "@/lib/server/authz/roles";
import { listCustodyAccounts } from "@/lib/server/finance/accounts";
import { formatTl } from "@/lib/server/finance/money";
import { listStatements, manualCandidates, reviewQueue, statementLines, type StatementLineRow } from "@/lib/server/finance/statements";
import { currentAuthority, requireActor } from "@/lib/web/auth";
import { MATCH_TARGET_NAMES, REVIEW_REASON_NAMES, formatDateTime } from "@/lib/web/format";
import { importStatementAction, matchLineAction, rematchAction, resolveReviewAction } from "../actions/operations";

export const metadata = { title: "Banka ekstresi" };

function lineStatus(l: StatementLineRow): string {
  if (l.duplicate_of) return "Önceki ekstrede var";
  if (l.match_type) return `${MATCH_TARGET_NAMES[l.match_type] ?? l.match_type}${l.match_automatic ? " (otomatik)" : " (elle)"}`;
  if (l.tanimsiz) return "Tanımsız giriş";
  return l.review_reason ? "İncelemede" : "–";
}

export default async function StatementPage({ searchParams }: { searchParams: Promise<{ ekstre?: string }> }) {
  const actor = await requireActor();
  const authority = await currentAuthority();
  const canReview = hasCapability(authority, "ekstre_inceleme");
  const canSeeLines = canReview || authority?.role === "ana_yonetici" || authority?.role === "yardimci_yonetici";
  const { ekstre } = await searchParams;
  const [accounts, statements, queue] = await Promise.all([listCustodyAccounts(actor), listStatements(actor), canSeeLines ? reviewQueue(actor) : Promise.resolve([])]);
  const tryAccounts = accounts.filter((a) => !a.closed_at && a.asset_type === "TRY");
  const candidates = canReview ? await Promise.all(queue.map((l) => manualCandidates(actor, l.id))) : [];
  const selected = canSeeLines && ekstre && /^[0-9a-f-]{36}$/.test(ekstre) ? await statementLines(actor, ekstre) : null;
  return (
    <main>
      <h1>Banka ekstresi ve eşleştirme</h1>
      {canReview && <StepUpBox actor={actor} />}

      {canReview && (
        <section className="kart">
          <h2>Ekstre yükle</h2>
          <p className="muted">
            Bankanın internet şubesinden aldığınız CSV veya Excel (.xlsx) ekstresini yükleyin. Tarih, açıklama ve tutar (veya borç/alacak) sütunları
            otomatik tanınır. Katkılar, üyeye ödemeler, giderler, gelirler ve alım-satımlarla eşleşen satırlar otomatik bağlanır. Eşleşmeyen gelen para,
            bakiye doğru görünsün diye &quot;Tanımlanmamış gelen para&quot; hesabına yazılır (NAV değişmez) ve incelemeye düşer. Okunamayan bir satır varsa
            dosyanın hiçbir satırı kaydedilmez.
          </p>
          {tryAccounts.length === 0 ? <p className="alert alert-warn">Önce bir TL hesabı açılmalı.</p> : (
            <ActionForm action={importStatementAction} submitLabel="Yükle ve eşleştir">
              <div className="form-satir">
                <label>Hesap<select name="custodyAccountId" required>{tryAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
                <label>Dönem sonu bakiyesi (ekstrede bakiye sütunu yoksa)<input name="closingBalance" inputMode="decimal" placeholder="isteğe bağlı" /></label>
              </div>
              <label>Dosya (CSV veya .xlsx)<input name="file" type="file" required accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" /></label>
            </ActionForm>
          )}
        </section>
      )}

      {canSeeLines && <section className="kart tablo-kap">
        <h2>İnceleme kuyruğu ({queue.length})</h2>
        {canReview && queue.length > 0 && <ActionForm action={rematchAction} submitLabel="Yeniden otomatik eşleştir" />}
        {queue.length === 0 ? <p className="muted">İncelenecek hareket yok.</p> : (
          <table data-testid="inceleme">
            <thead><tr><th>Valör</th><th>Hesap</th><th>Açıklama</th><th className="sag">Tutar (TL)</th><th>Neden</th><th></th></tr></thead>
            <tbody>
              {queue.map((l, i) => (
                <tr key={l.id}>
                  <td>{l.value_date}</td>
                  <td>{l.account_name}</td>
                  <td>{l.description}</td>
                  <td className="sag">{formatTl(l.amount)}</td>
                  <td>{REVIEW_REASON_NAMES[l.review_reason!] ?? l.review_reason}{l.review_detail && <><br /><span className="muted">{l.review_detail}</span></>}</td>
                  <td>
                    {canReview && (candidates[i]?.length ?? 0) > 0 && (
                      <ActionForm action={matchLineAction.bind(null, l.id)} submitLabel="Eşleştir">
                        <select name="target" required aria-label="Eşleşecek kayıt">
                          {candidates[i]!.map((c) => <option key={c.id} value={`${c.type}:${c.id}`}>{c.label}</option>)}
                        </select>
                      </ActionForm>
                    )}
                    {canReview && !l.tanimsiz && (
                      <ActionForm action={resolveReviewAction.bind(null, l.review_id!)} submitLabel="Açıklamayla kapat">
                        <input name="resolution" required minLength={3} placeholder="Neden kayıt gerekmiyor?" aria-label="Açıklama" />
                      </ActionForm>
                    )}
                    {l.tanimsiz && <span className="muted">Katkı onayında veya gelir kaydında bu satır seçilince kapanır.</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>}

      <section className="kart tablo-kap">
        <h2>Yüklenen ekstreler</h2>
        {statements.length === 0 ? <p className="muted">Henüz ekstre yok.</p> : (
          <table data-testid="ekstreler">
            <thead><tr><th>Hesap</th><th>Dönem</th><th className="sag">Satır</th><th className="sag">Dönem sonu bakiyesi</th><th>Yükleyen</th><th></th></tr></thead>
            <tbody>
              {statements.map((s) => (
                <tr key={s.id}>
                  <td>{s.account_name}</td>
                  <td>{s.period_start} – {s.period_end}</td>
                  <td className="sag">{s.line_count}</td>
                  <td className="sag">{s.closing_balance ? formatTl(s.closing_balance) : "–"}</td>
                  <td>{s.uploaded_by_name}<br /><span className="muted">{formatDateTime(s.uploaded_at)}</span></td>
                  <td>{canSeeLines && <><a href={`/ekstre?ekstre=${s.id}`}>Satırlar</a> · <a href={`/dosya/${s.file_id}`}>Dosya</a></>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {selected && (
        <section className="kart tablo-kap">
          <h2>Ekstre satırları</h2>
          <table data-testid="ekstre-satirlari">
            <thead><tr><th>İşlem / valör</th><th>Açıklama</th><th className="sag">Tutar</th><th className="sag">Bakiye</th><th>Durum</th></tr></thead>
            <tbody>
              {selected.map((l) => (
                <tr key={l.id}>
                  <td>{l.booking_date}{l.value_date !== l.booking_date && <><br /><span className="muted">{l.value_date}</span></>}</td>
                  <td>{l.description}</td>
                  <td className="sag">{formatTl(l.amount)}</td>
                  <td className="sag">{l.balance ? formatTl(l.balance) : ""}</td>
                  <td>{lineStatus(l)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </main>
  );
}
