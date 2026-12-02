import { isDesktopApp } from "@/lib/server/config";
import { ActionForm } from "@/components/ActionForm";
import { StepUpBox } from "@/components/StepUpBox";
import { hasCapability } from "@/lib/server/authz/roles";
import { listCustodyAccounts } from "@/lib/server/finance/accounts";
import { todayIstanbul } from "@/lib/server/finance/dates";
import { listExpensesAndIncomes } from "@/lib/server/finance/expenses";
import { listInvestments } from "@/lib/server/finance/investments";
import { formatTl } from "@/lib/server/finance/money";
import { openTanimsizList } from "@/lib/server/finance/statements";
import { currentAuthority, requireActor } from "@/lib/web/auth";
import { TRADE_STATUS_NAMES } from "@/lib/web/format";
import {
  cancelExpenseAction, cancelIncomeAction, createExpenseAction, createIncomeAction, decideExpenseAction, decideIncomeAction,
} from "../actions/operations";

export const metadata = { title: "Giderler ve gelirler" };

const EXPENSE_TYPES: [string, string][] = [
  ["5101", "Banka ve EFT masrafları"],
  ["5102", "Saklama ve sigorta giderleri"],
  ["5103", "Hukuk, muhasebe ve danışmanlık"],
  ["5104", "Yazılım ve sunucu giderleri"],
  ["5199", "Diğer giderler"],
];

export default async function ExpensesPage() {
  const actor = await requireActor();
  const desktop = isDesktopApp();
  const authority = await currentAuthority();
  const canRecord = hasCapability(authority, "fon_yonetimi") || hasCapability(authority, "odeme_kontrolu");
  const canVerify = hasCapability(authority, "islem_dogrulama");
  const [{ expenses, incomes }, accounts, tanimsiz, investments] = await Promise.all([
    listExpensesAndIncomes(actor), listCustodyAccounts(actor), canRecord ? openTanimsizList(actor) : Promise.resolve([]), listInvestments(actor),
  ]);
  const heldInvestments = investments.filter((i) => i.status === "alindi");
  const cashAccounts = accounts.filter((a) => !a.closed_at && a.asset_type === "TRY");
  const today = todayIstanbul();
  return (
    <main>
      <h1>Giderler ve gelirler</h1>
      <p className="muted">
        Giderler fonun değerini (NAV) düşürür, gelirler artırır; etkisi bütün üyelere birimleri oranında yansır. Bir yetkili girer,
        işlem doğrulama yetkisi olan başka biri onaylayınca deftere yazılır. NAV&apos;ı kesinleşmiş bir güne gider veya gelir yazılamaz.
      </p>
      {(canRecord || canVerify) && <StepUpBox actor={actor} />}

      {canRecord && cashAccounts.length > 0 && (
        <section className="kart">
          <h2>Yeni gider</h2>
          <ActionForm action={createExpenseAction} submitLabel="Gideri kaydet">
            <div className="form-satir">
              <label>Tür<select name="accountCode" required>{EXPENSE_TYPES.map(([c, n]) => <option key={c} value={c}>{n}</option>)}</select></label>
              <label>Tutar (TL)<input name="amount" inputMode="decimal" required /></label>
              <label>Tarih<input name="date" type="date" required defaultValue={today} max={today} /></label>
              <label>Ödendiği TL hesabı<select name="cashAccountId" required>{cashAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
            </div>
            {heldInvestments.length > 0 && (
              <div className="form-satir">
                <label>
                  Kapsam
                  <select name="investmentId">
                    <option value="">Genel fon gideri</option>
                    {heldInvestments.map((i) => <option key={i.id} value={i.id}>Yatırım: {i.name}</option>)}
                  </select>
                </label>
                <label>
                  Yatırım giderinde muhasebe niteliği
                  <select name="treatment">
                    <option value="">–</option>
                    <option value="maliyet">Maliyete ekle (yatırımın değerini artırır)</option>
                    <option value="gider">Gider yaz</option>
                  </select>
                </label>
              </div>
            )}
            <label>Açıklama<input name="description" required minLength={3} maxLength={500} /></label>
            <label>Fatura / dekont<input name="evidence" type="file" accept="application/pdf,image/jpeg,image/png" /></label>
          </ActionForm>
        </section>
      )}

      {canRecord && cashAccounts.length > 0 && (
        <section className="kart">
          <h2>Yeni gelir (faiz vb.)</h2>
          <ActionForm action={createIncomeAction} submitLabel="Geliri kaydet">
            <div className="form-satir">
              <label>Tutar (TL)<input name="amount" inputMode="decimal" required /></label>
              <label>Tarih (valör)<input name="date" type="date" required defaultValue={today} max={today} /></label>
              <label>Geldiği TL hesabı<select name="cashAccountId" required>{cashAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
            </div>
            <label>
              Ekstrede &quot;tanımsız giriş&quot; olarak duran satır (varsa)
              <select name="statementLineId">
                <option value="">– Ekstrede yok / henüz yüklenmedi</option>
                {tanimsiz.map((l) => <option key={l.id} value={l.id}>{l.value_date} · {formatTl(l.amount)} TL · {l.account_name} · {l.description}</option>)}
              </select>
            </label>
            <label>Açıklama<input name="description" required minLength={3} maxLength={500} /></label>
            <label>Belge<input name="evidence" type="file" accept="application/pdf,image/jpeg,image/png" /></label>
          </ActionForm>
        </section>
      )}

      <section className="kart tablo-kap">
        <h2>Giderler</h2>
        {expenses.length === 0 ? <p className="muted">Henüz gider yok.</p> : (
          <table data-testid="giderler">
            <thead><tr><th>Tarih</th><th>Tür</th><th>Açıklama</th><th className="sag">Tutar (TL)</th><th>Giren / onaylayan</th><th>Durum</th><th></th></tr></thead>
            <tbody>
              {expenses.map((e) => (
                <tr key={e.id}>
                  <td>{e.expense_date}</td>
                  <td>{e.account_name}</td>
                  <td>{e.description}</td>
                  <td className="sag">{formatTl(e.amount)}</td>
                  <td>{e.created_by_name}<br /><span className="muted">{e.approver_name ?? "–"}</span></td>
                  <td>{TRADE_STATUS_NAMES[e.status] ?? e.status}{e.decision_reason && <><br /><span className="muted">{e.decision_reason}</span></>}</td>
                  <td>
                    {e.evidence_file_id && <a href={`/dosya/${e.evidence_file_id}`} target="_blank" rel="noopener">Belge</a>}
                    {e.status === "onay_bekliyor" && canVerify && (desktop || e.created_by !== actor.userId) && (
                      <>
                        <ActionForm action={decideExpenseAction.bind(null, e.id, "onay")} submitLabel="Onayla" />
                        <ActionForm action={decideExpenseAction.bind(null, e.id, "red")} submitLabel="Reddet" danger>
                          <input name="reason" required minLength={3} placeholder="Ret gerekçesi" aria-label="Ret gerekçesi" />
                        </ActionForm>
                      </>
                    )}
                    {e.status === "onay_bekliyor" && e.created_by === actor.userId && <ActionForm action={cancelExpenseAction.bind(null, e.id)} submitLabel="İptal et" danger />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="kart tablo-kap">
        <h2>Gelirler</h2>
        {incomes.length === 0 ? <p className="muted">Henüz gelir yok.</p> : (
          <table data-testid="gelirler">
            <thead><tr><th>Tarih</th><th>Açıklama</th><th className="sag">Tutar (TL)</th><th>Giren / onaylayan</th><th>Durum</th><th></th></tr></thead>
            <tbody>
              {incomes.map((i) => (
                <tr key={i.id}>
                  <td>{i.income_date}</td>
                  <td>{i.description}{i.statement_line_id && <><br /><span className="muted">Ekstre satırına bağlı</span></>}</td>
                  <td className="sag">{formatTl(i.amount)}</td>
                  <td>{i.created_by_name}<br /><span className="muted">{i.approver_name ?? "–"}</span></td>
                  <td>{TRADE_STATUS_NAMES[i.status] ?? i.status}</td>
                  <td>
                    {i.status === "onay_bekliyor" && canVerify && (desktop || i.created_by !== actor.userId) && (
                      <>
                        <ActionForm action={decideIncomeAction.bind(null, i.id, "onay")} submitLabel="Onayla" />
                        <ActionForm action={decideIncomeAction.bind(null, i.id, "red")} submitLabel="Reddet" danger>
                          <input name="reason" required minLength={3} placeholder="Ret gerekçesi" aria-label="Ret gerekçesi" />
                        </ActionForm>
                      </>
                    )}
                    {i.status === "onay_bekliyor" && i.created_by === actor.userId && <ActionForm action={cancelIncomeAction.bind(null, i.id)} submitLabel="İptal et" danger />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}
