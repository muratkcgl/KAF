import { ActionForm } from "@/components/ActionForm";
import { listDesktopMembers } from "@/lib/server/desktop/service";
import { listCustodyAccounts } from "@/lib/server/finance/accounts";
import { todayIstanbul } from "@/lib/server/finance/dates";
import { D, formatTl } from "@/lib/server/finance/money";
import { cashPosition, listWithdrawals } from "@/lib/server/finance/withdrawals";
import { requirePageCapability } from "@/lib/web/auth";
import { formatDate, formatQty, WITHDRAWAL_STATUS_NAMES } from "@/lib/web/format";
import { cancelWithdrawalAction, recordPayoutAction, recordWithdrawalAction } from "../../actions/desktop";
import { unitizePendingAction } from "../../actions/finance";

export const metadata = { title: "Para çekme" };

export default async function DesktopWithdrawalPage() {
  const { actor } = await requirePageCapability("odeme_kontrolu");
  const [members, withdrawals, accounts, cash] = await Promise.all([
    listDesktopMembers(actor), listWithdrawals(actor), listCustodyAccounts(actor), cashPosition(actor),
  ]);
  const active = members.filter((m) => m.status === "aktif");
  const tryAccounts = accounts.filter((a) => a.asset_type === "TRY" && !a.closed_at);
  const waiting = withdrawals.filter((w) => w.status === "onaylandi");
  const toPay = withdrawals.filter((w) => w.status === "itfa_edildi");
  const today = todayIstanbul();
  return (
    <main>
      <h1>Para çekme ve ayrılan üyeye ödeme</h1>
      <section className="kart">
        <h2>Üyenin çekim isteğini kaydet</h2>
        <p className="muted">
          Çekim, girildiği günün gün sonu birim değeriyle hesaplanır. Ertesi gün &quot;Bekleyenleri işle&quot;ye basınca üyenin
          birimleri düşülür ve ödenecek tutar çıkar; parayı bankadan gönderince ödemeyi aşağıya girersiniz. &quot;Bütün payı&quot;
          seçilirse üye ödeme tamamlanınca fondan ayrılmış olur.
        </p>
        <ActionForm action={recordWithdrawalAction} submitLabel="Çekimi kaydet">
          <div className="form-satir">
            <label>
              Üye
              <select name="memberId" required defaultValue="">
                <option value="" disabled>Seçin</option>
                {active.map((m) => <option key={m.memberId} value={m.memberId}>{m.fullName}</option>)}
              </select>
            </label>
            <label>
              Ne kadar?
              <select name="kind" required defaultValue="kismi">
                <option value="kismi">Belirli bir tutar (kısmi çekim)</option>
                <option value="tam">Bütün payı (fondan ayrılma)</option>
              </select>
            </label>
            <label>
              Tutar (TL, kısmi çekimde)
              <input name="amount" inputMode="decimal" placeholder="ör. 5000,00" pattern="[0-9]+([.,][0-9]{1,2})?" />
            </label>
          </div>
          <label>
            Not (isteğe bağlı, ör. &quot;20 Kasım&apos;da telefonla istedi&quot;)
            <input name="note" maxLength={1000} />
          </label>
        </ActionForm>
      </section>

      {waiting.length > 0 && (
        <section className="kart">
          <h2>Gün sonunu bekleyen çekimler ({waiting.length})</h2>
          <table>
            <thead><tr><th>Üye</th><th>Çekim</th><th>Değerleme günü</th><th></th></tr></thead>
            <tbody>
              {waiting.map((w) => (
                <tr key={w.id}>
                  <td>{w.member_name}</td>
                  <td>{w.kind === "tam" ? "Bütün payı" : `${formatTl(w.requested_amount!)} TL`}</td>
                  <td>{w.nav_date ? formatDate(w.nav_date) : "–"}</td>
                  <td>
                    <details>
                      <summary>İptal et</summary>
                      <ActionForm action={cancelWithdrawalAction.bind(null, w.id)} submitLabel="Çekimi iptal et" danger>
                        <label>Gerekçe<input name="reason" required minLength={3} maxLength={500} /></label>
                      </ActionForm>
                    </details>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted">Değerleme günü bittikten sonra (o günün kur ve altın fiyatları girilmiş olmalı):</p>
          <ActionForm action={unitizePendingAction} submitLabel="Bekleyenleri işle" />
        </section>
      )}

      <section className="kart">
        <h2>Ödeme bekleyenler ({toPay.length})</h2>
        {cash.shortfall.gt(0) && (
          <p className="alert alert-warn">
            Üyelere ödenecek toplam {formatTl(cash.payable)} TL, TL hesaplarındaki para {formatTl(cash.cash)} TL. Ödemeden önce
            {" "}{formatTl(cash.shortfall)} TL&apos;lik altın veya döviz satışını &quot;Alım-satım&quot; sayfasından girin.
          </p>
        )}
        {toPay.length === 0 && <p className="muted">Ödeme bekleyen çekim yok.</p>}
        {toPay.map((w) => {
          const remaining = new D(w.amount_tl ?? "0").minus(w.paid).minus(w.pending_paid);
          return (
            <div key={w.id} className="kart ic-kart">
              <h3>{w.member_name} – {w.kind === "tam" ? "bütün payı (ayrılıyor)" : "kısmi çekim"}</h3>
              <p>
                {w.nav_date && formatDate(w.nav_date)} birim değeriyle {formatQty(w.units_redeemed ?? "0")} birim düşüldü.
                Ödenecek: <strong>{formatTl(w.amount_tl ?? "0")} TL</strong>
                {new D(w.paid).gt(0) && <> · Ödenen: {formatTl(w.paid)} TL</>} · Kalan: <strong>{formatTl(remaining)} TL</strong>
              </p>
              <ActionForm action={recordPayoutAction.bind(null, w.id)} submitLabel="Ödemeyi kaydet">
                <div className="form-satir">
                  <label>
                    Ödenen tutar (TL)
                    <input name="amount" inputMode="decimal" required defaultValue={remaining.toFixed(2).replace(".", ",")} pattern="[0-9]+([.,][0-9]{1,2})?" />
                  </label>
                  <label>
                    Ödeme günü
                    <input name="date" type="date" required min={w.nav_date ?? undefined} max={today} defaultValue={today} />
                  </label>
                  <label>
                    Hangi hesaptan
                    <select name="cashAccountId" required>
                      {tryAccounts.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.institution})</option>)}
                    </select>
                  </label>
                </div>
                <div className="form-satir">
                  <label>
                    Banka referansı (isteğe bağlı)
                    <input name="bankReference" maxLength={120} />
                  </label>
                  <label>
                    Dekont (isteğe bağlı: PDF, JPG, PNG)
                    <input name="evidence" type="file" accept="application/pdf,image/jpeg,image/png" />
                  </label>
                </div>
              </ActionForm>
            </div>
          );
        })}
      </section>

      <section className="kart">
        <h2>Bütün çekimler</h2>
        <table>
          <thead>
            <tr><th>Giriş</th><th>Üye</th><th>Çekim</th><th className="sag">Birim</th><th className="sag">Tutar (TL)</th><th className="sag">Ödenen (TL)</th><th>Durum</th></tr>
          </thead>
          <tbody>
            {withdrawals.map((w) => (
              <tr key={w.id}>
                <td>{formatDate(w.created_at)}</td>
                <td>{w.member_name}</td>
                <td>{w.kind === "tam" ? "Bütün payı" : `${formatTl(w.requested_amount!)} TL`}</td>
                <td className="sag">{w.units_redeemed ? formatQty(w.units_redeemed) : "–"}</td>
                <td className="sag">{w.amount_tl ? formatTl(w.amount_tl) : "–"}</td>
                <td className="sag">{formatTl(w.paid)}</td>
                <td>{WITHDRAWAL_STATUS_NAMES[w.status] ?? w.status}{w.decision_reason ? ` (${w.decision_reason})` : ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </main>
  );
}
