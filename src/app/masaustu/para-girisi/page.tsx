import Link from "next/link";
import { ActionForm } from "@/components/ActionForm";
import { listDesktopMembers } from "@/lib/server/desktop/service";
import { listCustodyAccounts } from "@/lib/server/finance/accounts";
import { todayIstanbul } from "@/lib/server/finance/dates";
import { contributionLimitHistory, listDeposits } from "@/lib/server/finance/deposits";
import { formatTl } from "@/lib/server/finance/money";
import { requirePageCapability } from "@/lib/web/auth";
import { DEPOSIT_STATUS_NAMES, formatDate, formatQty } from "@/lib/web/format";
import { recordDepositAction } from "../../actions/desktop";
import { unitizePendingAction } from "../../actions/finance";

export const metadata = { title: "Para girişi" };

export default async function DesktopDepositPage() {
  const { actor } = await requirePageCapability("odeme_kontrolu");
  const [members, accounts, deposits, limits] = await Promise.all([
    listDesktopMembers(actor), listCustodyAccounts(actor), listDeposits(actor), contributionLimitHistory(actor),
  ]);
  const active = members.filter((m) => m.status === "aktif");
  const tryAccounts = accounts.filter((a) => a.asset_type === "TRY" && !a.closed_at);
  const waiting = deposits.filter((d) => d.status === "onaylandi");
  const minNow = limits[0]?.min_amount ?? null;
  return (
    <main>
      <h1>Para girişi</h1>
      <section className="kart">
        <h2>Üyenin yatırdığı parayı kaydet</h2>
        {tryAccounts.length === 0 ? (
          <p className="alert alert-warn">Önce fonun TL hesabını <Link href="/hesaplar">Hesaplar</Link> sayfasından ekleyin.</p>
        ) : active.length === 0 ? (
          <p className="alert alert-warn">Önce <Link href="/masaustu/uyeler">üyeleri</Link> ekleyin.</p>
        ) : (
          <>
            <p className="muted">
              Para, hesaba geçtiği günün kesinleşmiş birim değeriyle birime çevrilir. O gün için kur veya altın fiyatı eksikse
              kayıt bekler; fiyatı girdikten sonra aşağıdaki &quot;Bekleyenleri işle&quot; düğmesine basın.
              {minNow && <> Katkı alt sınırı: <strong>{formatTl(minNow)} TL</strong>.</>}
            </p>
            <ActionForm action={recordDepositAction} submitLabel="Kaydet">
              <div className="form-satir">
                <label>
                  Üye
                  <select name="memberId" required defaultValue="">
                    <option value="" disabled>Seçin</option>
                    {active.map((m) => <option key={m.memberId} value={m.memberId}>{m.fullName}</option>)}
                  </select>
                </label>
                <label>
                  Tutar (TL)
                  <input name="amount" inputMode="decimal" required placeholder="ör. 10000,00" pattern="[0-9]+([.,][0-9]{1,2})?" />
                </label>
                <label>
                  Hesaba geçtiği gün
                  <input name="date" type="date" required max={todayIstanbul()} defaultValue={todayIstanbul()} />
                </label>
              </div>
              <div className="form-satir">
                <label>
                  Hesap
                  <select name="custodyAccountId" required>
                    {tryAccounts.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.institution})</option>)}
                  </select>
                </label>
                <label>
                  Not (isteğe bağlı)
                  <input name="note" maxLength={1000} />
                </label>
                <label>
                  Dekont (isteğe bağlı: PDF, JPG, PNG)
                  <input name="receipt" type="file" accept="application/pdf,image/jpeg,image/png" />
                </label>
              </div>
            </ActionForm>
          </>
        )}
      </section>
      {waiting.length > 0 && (
        <section className="kart">
          <h2>Birime çevrilmeyi bekleyenler ({waiting.length})</h2>
          <p className="muted">Genellikle o günün kur veya altın fiyatı eksik olduğu için bekler. <Link href="/masaustu/fiyat">Fiyatı girin</Link>, sonra:</p>
          <ActionForm action={unitizePendingAction} submitLabel="Bekleyenleri işle" />
        </section>
      )}
      <section className="kart">
        <h2>Son para girişleri</h2>
        <table>
          <thead>
            <tr><th>Tarih</th><th>Üye</th><th className="sag">Tutar (TL)</th><th className="sag">Birim</th><th>Durum</th><th>Referans</th></tr>
          </thead>
          <tbody>
            {deposits.slice(0, 50).map((d) => (
              <tr key={d.id}>
                <td>{formatDate(d.value_date ?? d.declared_date)}</td>
                <td>{d.member_name}</td>
                <td className="sag">{formatTl(d.actual_amount ?? d.declared_amount)}</td>
                <td className="sag">{d.units ? formatQty(d.units) : "–"}</td>
                <td>{DEPOSIT_STATUS_NAMES[d.status] ?? d.status}</td>
                <td>{d.reference_code}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </main>
  );
}
