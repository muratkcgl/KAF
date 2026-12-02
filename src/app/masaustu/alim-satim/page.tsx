import Link from "next/link";
import { ActionForm } from "@/components/ActionForm";
import { listCustodyAccounts } from "@/lib/server/finance/accounts";
import { todayIstanbul } from "@/lib/server/finance/dates";
import { formatTl } from "@/lib/server/finance/money";
import { listTrades } from "@/lib/server/finance/trades";
import { requirePageCapability } from "@/lib/web/auth";
import { ASSET_NAMES, formatDate, formatQty, TRADE_STATUS_NAMES } from "@/lib/web/format";
import { recordTradeAction } from "../../actions/desktop";

export const metadata = { title: "Altın ve döviz alım-satım" };

export default async function DesktopTradePage() {
  const { actor } = await requirePageCapability("fon_yonetimi");
  const [accounts, trades] = await Promise.all([listCustodyAccounts(actor), listTrades(actor)]);
  const open = accounts.filter((a) => !a.closed_at);
  const assetAccounts = open.filter((a) => a.asset_type !== "TRY" && a.asset_type !== "XAU_FIZIKI");
  const cashAccounts = open.filter((a) => a.asset_type === "TRY");
  return (
    <main>
      <h1>Altın ve döviz alım-satım</h1>
      <section className="kart">
        <h2>İşlem kaydet</h2>
        {assetAccounts.length === 0 || cashAccounts.length === 0 ? (
          <p className="alert alert-warn">Önce <Link href="/hesaplar">Hesaplar</Link> sayfasından bir TL hesabı ve bir altın/döviz hesabı ekleyin.</p>
        ) : (
          <ActionForm action={recordTradeAction} submitLabel="İşlemi kaydet">
            <div className="form-satir">
              <label>
                İşlem
                <select name="side" required>
                  <option value="alim">Alış (TL ile altın/döviz alındı)</option>
                  <option value="satim">Satış (altın/döviz satılıp TL alındı)</option>
                </select>
              </label>
              <label>
                Altın / döviz hesabı
                <select name="assetAccountId" required>
                  {assetAccounts.map((a) => <option key={a.id} value={a.id}>{a.name} ({ASSET_NAMES[a.asset_type] ?? a.asset_type})</option>)}
                </select>
              </label>
              <label>
                TL hesabı
                <select name="cashAccountId" required>
                  {cashAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              </label>
            </div>
            <div className="form-satir">
              <label>
                Miktar (gram veya döviz)
                <input name="quantity" inputMode="decimal" required placeholder="ör. 10,5" pattern="[0-9]+([.,][0-9]+)?" />
              </label>
              <label>
                Tutar (TL, masraf hariç)
                <input name="grossAmount" inputMode="decimal" required pattern="[0-9]+([.,][0-9]{1,2})?" />
              </label>
              <label>
                Masraf (TL)
                <input name="feeAmount" inputMode="decimal" defaultValue="0" pattern="[0-9]+([.,][0-9]{1,2})?" />
              </label>
              <label>
                Gün
                <input name="valueDate" type="date" required max={todayIstanbul()} defaultValue={todayIstanbul()} />
              </label>
            </div>
            <div className="form-satir">
              <label>
                Banka dekontu (PDF, JPG, PNG)
                <input name="evidence" type="file" accept="application/pdf,image/jpeg,image/png" required />
              </label>
              <label>
                Not (isteğe bağlı)
                <input name="note" maxLength={1000} />
              </label>
            </div>
          </ActionForm>
        )}
      </section>
      <section className="kart">
        <h2>Kayıtlı işlemler</h2>
        <table>
          <thead><tr><th>Gün</th><th>İşlem</th><th>Hesap</th><th className="sag">Miktar</th><th className="sag">Tutar (TL)</th><th className="sag">Masraf</th><th>Durum</th></tr></thead>
          <tbody>
            {trades.map((t) => (
              <tr key={t.id}>
                <td>{formatDate(t.value_date)}</td>
                <td>{t.side === "alim" ? "Alış" : "Satış"}</td>
                <td>{t.asset_account}</td>
                <td className="sag">{formatQty(t.quantity)}</td>
                <td className="sag">{formatTl(t.gross_amount)}</td>
                <td className="sag">{formatTl(t.fee_amount)}</td>
                <td>{t.status === "uygulandi" ? "Deftere yazıldı" : (TRADE_STATUS_NAMES[t.status] ?? t.status)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </main>
  );
}
