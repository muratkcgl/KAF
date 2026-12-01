import { ActionForm } from "@/components/ActionForm";
import { StepUpBox } from "@/components/StepUpBox";
import { hasCapability } from "@/lib/server/authz/roles";
import { listCustodyAccounts } from "@/lib/server/finance/accounts";
import { todayIstanbul } from "@/lib/server/finance/dates";
import { D, formatTl } from "@/lib/server/finance/money";
import { listPhysicalTypes } from "@/lib/server/finance/physical";
import { listTrades } from "@/lib/server/finance/trades";
import { cashPosition, listPayouts, listSalePlans, listWithdrawals } from "@/lib/server/finance/withdrawals";
import { currentAuthority, requireActor } from "@/lib/web/auth";
import { SALE_PLAN_STATUS_NAMES, TRADE_STATUS_NAMES, WITHDRAWAL_STATUS_NAMES, formatDateTime, formatQty } from "@/lib/web/format";
import {
  approvePayoutAction, approveWithdrawalAction, cancelPayoutAction, cancelWithdrawalAction, closeSalePlanAction, createPayoutAction, createSalePlanAction,
  rejectPayoutAction, rejectWithdrawalAction, requestWithdrawalAction,
} from "../actions/operations";
import { unitizePendingAction } from "../actions/finance";

export const metadata = { title: "Para çekme" };

export default async function WithdrawalsPage() {
  const actor = await requireActor();
  const authority = await currentAuthority();
  const canDecide = hasCapability(authority, "odeme_kontrolu");
  const canPay = canDecide || hasCapability(authority, "fon_yonetimi");
  const canVerify = hasCapability(authority, "islem_dogrulama");
  const canPlan = hasCapability(authority, "fon_yonetimi");
  const [withdrawals, payouts, plans, cash, accounts, types, trades] = await Promise.all([
    listWithdrawals(actor), listPayouts(actor), listSalePlans(actor), cashPosition(actor), listCustodyAccounts(actor), listPhysicalTypes(actor), listTrades(actor),
  ]);
  const today = todayIstanbul();
  const cashAccounts = accounts.filter((a) => !a.closed_at && a.asset_type === "TRY");
  const assetAccounts = accounts.filter((a) => !a.closed_at && a.asset_type !== "TRY");
  const mineOpen = withdrawals.find((w) => w.member_id === actor.memberId && ["talep_edildi", "onaylandi"].includes(w.status));
  const awaitingPayment = withdrawals.filter((w) => w.status === "itfa_edildi");
  return (
    <main>
      <h1>Para çekme ve üyelikten ayrılma</h1>
      {(canPay || canVerify) && <StepUpBox actor={actor} />}

      <section className="kart">
        <h2>Çekim talebi</h2>
        <p className="muted">
          İstediğiniz TL tutarını ya da &quot;tümü&quot;nü seçin. Talep, onaylandığı günün gün sonu NAV&apos;ı ile değerlenir: kısmi çekimde tam istediğiniz
          tutarı alırsınız, karşılığında gereken birim (fon lehine yukarı yuvarlanarak) düşülür. &quot;Tümü&quot; üyelikten ayrılmadır; ödenecek tutar kuruşta
          aşağı yuvarlanır. Tutar onay gününün akşamı kesinleşir ve size ödenecek borç olarak kaydedilir.
        </p>
        {mineOpen ? (
          <p className="alert alert-info">Sonuçlanmamış bir talebiniz var ({WITHDRAWAL_STATUS_NAMES[mineOpen.status]}).</p>
        ) : (
          <ActionForm action={requestWithdrawalAction} submitLabel="Talep gönder">
            <div className="form-satir">
              <label>Tür<select name="kind"><option value="kismi">Belirli tutar (kısmi)</option><option value="tam">Tümü (üyelikten ayrılma)</option></select></label>
              <label>Tutar (TL, kısmi için)<input name="amount" inputMode="decimal" placeholder="ör. 10000" /></label>
            </div>
            <label>Not<input name="note" maxLength={1000} /></label>
          </ActionForm>
        )}
      </section>

      {canPay && (
        <section className="kart">
          <h2>Nakit durumu</h2>
          <p>Üyelere ödenecek: <strong data-testid="odenecek">{formatTl(cash.payable)} TL</strong> · TL hesapları toplamı: {formatTl(cash.cash)} TL</p>
          {cash.shortfall.gt(0) && <p className="alert alert-warn">Nakit {formatTl(cash.shortfall)} TL eksik. Ödeme öncesi varlık satışı planlanmalı.</p>}
          <ActionForm action={unitizePendingAction} submitLabel="Bekleyen birim işlemlerini yap (katkı ve itfa)" />
        </section>
      )}

      <section className="kart tablo-kap">
        <h2>Bütün çekimler</h2>
        {withdrawals.length === 0 ? <p className="muted">Henüz çekim yok.</p> : (
          <table data-testid="cekimler">
            <thead><tr><th>Üye</th><th>Talep</th><th>Değerleme günü</th><th className="sag">İtfa edilen birim</th><th className="sag">Ödenecek / ödenen (TL)</th><th>Durum</th><th></th></tr></thead>
            <tbody>
              {withdrawals.map((w) => {
                const remaining = w.amount_tl ? new D(w.amount_tl).minus(w.paid).minus(w.pending_paid) : null;
                return (
                  <tr key={w.id}>
                    <td>{w.member_name}</td>
                    <td>{w.kind === "tam" ? "Tümü (ayrılma)" : `${formatTl(w.requested_amount!)} TL`}<br /><span className="muted">{formatDateTime(w.created_at)}</span></td>
                    <td>{w.nav_date ?? "–"}{w.approved_by_name && <><br /><span className="muted">Onay: {w.approved_by_name}</span></>}</td>
                    <td className="sag">{w.units_redeemed ? formatQty(w.units_redeemed) : "–"}</td>
                    <td className="sag">{w.amount_tl ? `${formatTl(w.amount_tl)} / ${formatTl(w.paid)}` : "–"}</td>
                    <td>{WITHDRAWAL_STATUS_NAMES[w.status] ?? w.status}{w.decision_reason && <><br /><span className="muted">{w.decision_reason}</span></>}</td>
                    <td>
                      {w.status === "talep_edildi" && w.member_id === actor.memberId && <ActionForm action={cancelWithdrawalAction.bind(null, w.id)} submitLabel="İptal et" danger />}
                      {w.status === "talep_edildi" && canDecide && w.member_id !== actor.memberId && <ActionForm action={approveWithdrawalAction.bind(null, w.id)} submitLabel="Onayla" />}
                      {["talep_edildi", "onaylandi"].includes(w.status) && canDecide && w.member_id !== actor.memberId && (
                        <ActionForm action={rejectWithdrawalAction.bind(null, w.id)} submitLabel="Reddet" danger>
                          <input name="reason" required minLength={3} placeholder="Ret gerekçesi" aria-label="Ret gerekçesi" />
                        </ActionForm>
                      )}
                      {w.status === "itfa_edildi" && canPay && w.member_id !== actor.memberId && remaining && remaining.gt(0) && (
                        <details>
                          <summary>Ödeme gir (kalan {formatTl(remaining)} TL)</summary>
                          <ActionForm action={createPayoutAction.bind(null, w.id)} submitLabel="Ödemeyi kaydet">
                            <div className="form-satir">
                              <label>TL hesabı<select name="cashAccountId" required>{cashAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
                              <label>Tutar (TL)<input name="amount" inputMode="decimal" required defaultValue={remaining.toFixed(2).replace(".", ",")} /></label>
                              <label>Ödeme tarihi<input name="valueDate" type="date" required defaultValue={today} max={today} /></label>
                            </div>
                            <label>Banka referansı<input name="bankReference" maxLength={120} /></label>
                            <label>Bankanın ödeme dekontu (zorunlu)<input name="evidence" type="file" required accept="application/pdf,image/jpeg,image/png" /></label>
                          </ActionForm>
                        </details>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      <section className="kart tablo-kap">
        <h2>Üyelere ödemeler</h2>
        <p className="muted">Ödemeyi bir yetkili girer; işlem doğrulama yetkisi olan başka biri dekontu kontrol edip onaylayınca deftere yazılır.</p>
        {payouts.length === 0 ? <p className="muted">Henüz ödeme yok.</p> : (
          <table data-testid="odemeler">
            <thead><tr><th>Tarih</th><th>Üye</th><th className="sag">Tutar (TL)</th><th>Giren / onaylayan</th><th>Durum</th><th></th></tr></thead>
            <tbody>
              {payouts.map((p) => (
                <tr key={p.id}>
                  <td>{p.value_date}{p.bank_reference && <><br /><span className="muted">{p.bank_reference}</span></>}</td>
                  <td>{p.member_name}</td>
                  <td className="sag">{formatTl(p.amount)}</td>
                  <td>{p.created_by_name}<br /><span className="muted">{p.approver_name ?? "–"}</span></td>
                  <td>{TRADE_STATUS_NAMES[p.status] ?? p.status}{p.decision_reason && <><br /><span className="muted">{p.decision_reason}</span></>}</td>
                  <td>
                    {p.evidence_file_id && <a href={`/dosya/${p.evidence_file_id}`} target="_blank" rel="noopener">Dekont</a>}
                    {p.status === "onay_bekliyor" && canVerify && p.created_by !== actor.userId && p.member_user_id !== actor.userId && (
                      <>
                        <ActionForm action={approvePayoutAction.bind(null, p.id)} submitLabel="Onayla" />
                        <ActionForm action={rejectPayoutAction.bind(null, p.id)} submitLabel="Reddet" danger>
                          <input name="reason" required minLength={3} placeholder="Ret gerekçesi" aria-label="Ret gerekçesi" />
                        </ActionForm>
                      </>
                    )}
                    {p.status === "onay_bekliyor" && p.created_by === actor.userId && <ActionForm action={cancelPayoutAction.bind(null, p.id)} submitLabel="İptal et" danger />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="kart tablo-kap">
        <h2>Varlık satış planı</h2>
        <p className="muted">Nakit ödemelere yetmediğinde hangi varlığın satılacağı burada planlanır. Gerçek satış, çift onaylı alım-satım kaydıyla yapılır ve plana bağlanır.</p>
        {canPlan && assetAccounts.length > 0 && (
          <details>
            <summary>Yeni plan</summary>
            <ActionForm action={createSalePlanAction} submitLabel="Planı kaydet">
              <div className="form-satir">
                <label>Hesap<select name="custodyAccountId" required>{assetAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
                <label>Fiziki altın türü (yalnızca fiziki altında)<select name="physicalTypeId"><option value="">–</option>{types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
                <label>Miktar<input name="quantity" inputMode="decimal" required /></label>
              </div>
              <label>İlgili çekim<select name="withdrawalId"><option value="">–</option>{awaitingPayment.map((w) => <option key={w.id} value={w.id}>{w.member_name}: {formatTl(w.amount_tl!)} TL</option>)}</select></label>
              <label>Not<input name="note" maxLength={1000} /></label>
            </ActionForm>
          </details>
        )}
        {plans.length === 0 ? <p className="muted">Plan yok.</p> : (
          <table>
            <thead><tr><th>Hesap</th><th className="sag">Miktar</th><th>Not</th><th>Durum</th><th></th></tr></thead>
            <tbody>
              {plans.map((p) => (
                <tr key={p.id}>
                  <td>{p.account_name}{p.type_name && ` · ${p.type_name}`}</td>
                  <td className="sag">{formatQty(p.planned_quantity)}</td>
                  <td>{p.note ?? ""}</td>
                  <td>{SALE_PLAN_STATUS_NAMES[p.status] ?? p.status}</td>
                  <td>
                    {p.status === "planlandi" && canPlan && (
                      <ActionForm action={closeSalePlanAction.bind(null, p.id)} submitLabel="Kapat">
                        <select name="tradeId" aria-label="Gerçekleşen satış">
                          <option value="">Satış yapılmadı, iptal et</option>
                          {trades.filter((t) => t.side === "satim" && t.status === "uygulandi").map((t) => (
                            <option key={t.id} value={t.id}>{t.value_date} · {t.asset_account} · {formatQty(t.quantity)}</option>
                          ))}
                        </select>
                      </ActionForm>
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
