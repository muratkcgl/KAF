import { ActionForm } from "@/components/ActionForm";
import { StepUpBox } from "@/components/StepUpBox";
import { hasCapability } from "@/lib/server/authz/roles";
import { listCustodyAccounts } from "@/lib/server/finance/accounts";
import { todayIstanbul } from "@/lib/server/finance/dates";
import { formatTl } from "@/lib/server/finance/money";
import { listPhysicalTypes } from "@/lib/server/finance/physical";
import { listTrades } from "@/lib/server/finance/trades";
import { currentAuthority, requireActor } from "@/lib/web/auth";
import { ASSET_NAMES, TRADE_STATUS_NAMES, formatDateTime, formatQty } from "@/lib/web/format";
import { approveTradeAction, cancelTradeAction, createTradeAction, rejectTradeAction } from "../actions/finance";

export const metadata = { title: "Alım-satım" };

export default async function TradesPage() {
  const actor = await requireActor();
  const authority = await currentAuthority();
  const canCreate = hasCapability(authority, "fon_yonetimi");
  const canApprove = hasCapability(authority, "islem_dogrulama");
  const [accounts, trades, types] = await Promise.all([listCustodyAccounts(actor), listTrades(actor), listPhysicalTypes(actor)]);
  const openTypes = types.filter((t) => !t.closed_at);
  const open = accounts.filter((a) => !a.closed_at);
  const assetAccounts = open.filter((a) => a.asset_type !== "TRY");
  const cashAccounts = open.filter((a) => a.asset_type === "TRY");
  const today = todayIstanbul();
  return (
    <main>
      <h1>Altın ve döviz alım-satımı</h1>
      {(canCreate || canApprove) && <StepUpBox actor={actor} />}

      {canCreate && (
        <section className="kart">
          <h2>Yeni işlem</h2>
          {assetAccounts.length === 0 || cashAccounts.length === 0 ? (
            <p className="alert alert-warn">Önce bir TL hesabı ve bir altın/döviz hesabı açılmalı.</p>
          ) : (
            <>
              <p className="muted">
                Bankada yapılmış işlemi buraya girin. Deftere hemen yazılmaz; işlem doğrulama yetkisi olan başka bir yönetici dekontu
                kontrol edip onaylayınca yazılır. Hesapların bakiyesi hiçbir gün eksiye düşemez.
              </p>
              <ActionForm action={createTradeAction} submitLabel="İşlemi kaydet">
                <div className="form-satir">
                  <label>Yön<select name="side" required><option value="alim">Alım</option><option value="satim">Satım</option></select></label>
                  <label>
                    Altın/döviz hesabı
                    <select name="assetAccountId" required>
                      {assetAccounts.map((a) => <option key={a.id} value={a.id}>{a.name} ({ASSET_NAMES[a.asset_type]})</option>)}
                    </select>
                  </label>
                  <label>
                    TL hesabı
                    <select name="cashAccountId" required>
                      {cashAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                    </select>
                  </label>
                </div>
                {openTypes.length > 0 && assetAccounts.some((a) => a.asset_type === "XAU_FIZIKI") && (
                  <label>
                    Fiziki altın türü (yalnızca fiziki altın hesabında)
                    <select name="physicalTypeId" defaultValue="">
                      <option value="">–</option>
                      {openTypes.map((t) => <option key={t.id} value={t.id}>{t.name} ({t.unit === "adet" ? "adet" : "gram"})</option>)}
                    </select>
                  </label>
                )}
                <div className="form-satir">
                  <label>Miktar (gram, adet veya döviz)<input name="quantity" inputMode="decimal" required placeholder="ör. 10,5" /></label>
                  <label>İşlem tutarı, masraf hariç (TL)<input name="grossAmount" inputMode="decimal" required placeholder="ör. 43250,00" /></label>
                  <label>Masraf/komisyon (TL)<input name="feeAmount" inputMode="decimal" defaultValue="0" /></label>
                  <label>İşlem tarihi<input name="valueDate" type="date" required defaultValue={today} max={today} /></label>
                </div>
                <label>Not<input name="note" maxLength={1000} /></label>
                <label>Bankanın işlem dekontu (zorunlu)<input name="evidence" type="file" required accept="application/pdf,image/jpeg,image/png" /></label>
              </ActionForm>
            </>
          )}
        </section>
      )}

      <section className="kart tablo-kap">
        <h2>İşlemler</h2>
        {trades.length === 0 ? <p className="muted">Henüz işlem yok.</p> : (
          <table data-testid="islemler">
            <thead><tr><th>Tarih</th><th>İşlem</th><th className="sag">Miktar</th><th className="sag">Tutar (TL)</th><th className="sag">Masraf</th><th>Giren / onaylayan</th><th>Durum</th><th></th></tr></thead>
            <tbody>
              {trades.map((t) => (
                <tr key={t.id}>
                  <td>{t.value_date}</td>
                  <td>{t.side === "alim" ? "Alım" : "Satım"}: {t.asset_account}{t.physical_type_name && ` · ${t.physical_type_name}`}<br /><span className="muted">{t.cash_account}{t.note ? ` · ${t.note}` : ""}</span></td>
                  <td className="sag">{formatQty(t.quantity)} {t.asset_type === "USD" || t.asset_type === "EUR" ? t.asset_type : t.physical_unit === "adet" ? "adet" : "gr"}</td>
                  <td className="sag">{formatTl(t.gross_amount)}</td>
                  <td className="sag">{formatTl(t.fee_amount)}</td>
                  <td>{t.created_by_name}<br /><span className="muted">{t.decided_by_name ?? "–"} · {formatDateTime(t.created_at)}</span></td>
                  <td>{TRADE_STATUS_NAMES[t.status] ?? t.status}{t.decision_reason && <><br /><span className="muted">{t.decision_reason}</span></>}</td>
                  <td>
                    {t.evidence_file_id && <a href={`/dosya/${t.evidence_file_id}`} target="_blank" rel="noopener">Dekont</a>}
                    {t.status === "onay_bekliyor" && canApprove && t.created_by !== actor.userId && (
                      <>
                        <ActionForm action={approveTradeAction.bind(null, t.id)} submitLabel="Onayla" />
                        <ActionForm action={rejectTradeAction.bind(null, t.id)} submitLabel="Reddet" danger>
                          <input name="reason" required minLength={3} placeholder="Ret gerekçesi" aria-label="Ret gerekçesi" />
                        </ActionForm>
                      </>
                    )}
                    {t.status === "onay_bekliyor" && t.created_by === actor.userId && (
                      <ActionForm action={cancelTradeAction.bind(null, t.id)} submitLabel="İptal et" danger />
                    )}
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
