import { ActionForm } from "@/components/ActionForm";
import { closedMonths, monthCloseStatus, monthName } from "@/lib/server/desktop/service";
import { formatTl } from "@/lib/server/finance/money";
import { requirePageCapability } from "@/lib/web/auth";
import { formatDate, formatDateTime } from "@/lib/web/format";
import { bankBalanceAction, closeMonthAction } from "../../actions/desktop";

export const metadata = { title: "Ay sonu" };

const CHECK_TEXT: Record<string, string> = { gecti: "Tamam", kaldi: "Sorun var", uyari: "Sorun var", henuz_yok: "Henüz yok" };

export default async function DesktopMonthEndPage({ searchParams }: { searchParams: Promise<{ kapandi?: string }> }) {
  const { kapandi } = await searchParams;
  const justClosed = kapandi && /^\d{4}-(0[1-9]|1[0-2])$/.test(kapandi) ? kapandi : null;
  const { actor } = await requirePageCapability("fon_yonetimi");
  const [s, closed] = await Promise.all([monthCloseStatus(actor), closedMonths(actor)]);
  const allOk = s.checks.length > 0 && s.checks.every((c) => c.status === "gecti");
  return (
    <main>
      <h1>Ay sonu</h1>
      {justClosed && (
        <p className="alert alert-ok">
          {monthName(justClosed)} kapandı. Üyelerin PDF&apos;lerini aşağıdan indirip WhatsApp&apos;tan gönderebilirsiniz.
        </p>
      )}
      {!s.month ? (
        <section className="kart"><p className="muted">Kapatılacak ay yok: henüz kayıt girilmedi veya bütün aylar kapandı.</p></section>
      ) : !s.ended ? (
        <section className="kart">
          <h2>{monthName(s.month)}</h2>
          <p>Bu ay henüz bitmedi. {formatDate(s.monthEnd)} gününden sonra banka bakiyesini girip ayı kapatabilirsiniz.</p>
        </section>
      ) : (
        <section className="kart">
          <h2>{monthName(s.month)} kapanışı</h2>
          <ol>
            <li>Bankanın uygulamasından her hesabın <strong>{formatDate(s.monthEnd)}</strong> gün sonu bakiyesini bakıp aşağıya yazın.</li>
            <li>Bütün kontroller &quot;Tamam&quot; olunca &quot;Ayı kapat&quot;a basın. Kapanan ayın kayıtları artık değiştirilemez.</li>
            <li>Her üyenin PDF özetini indirip WhatsApp&apos;tan gönderin.</li>
          </ol>
          {s.accounts.map((a) => (
            <div key={a.id} className="kart ic-kart">
              <h3>{a.name}</h3>
              <p>
                Programdaki bakiye ({formatDate(s.monthEnd)}): <strong>{formatTl(a.ledger)} TL</strong>
                {a.entered && (
                  <>
                    <br />
                    Girilen banka bakiyesi ({formatDate(a.entered.date)}): {formatTl(a.entered.balance)} TL{" "}
                    {a.matches === true ? <strong>– tutuyor</strong> : a.matches === false ? <strong className="hata">– TUTMUYOR</strong> : null}
                  </>
                )}
              </p>
              <ActionForm action={bankBalanceAction} submitLabel="Banka bakiyesini kaydet">
                <input type="hidden" name="custodyAccountId" value={a.id} />
                <input type="hidden" name="date" value={s.monthEnd!} />
                <label>
                  Bankadaki bakiye (TL)
                  <input name="balance" inputMode="decimal" required pattern="[0-9]+([.,][0-9]{1,2})?" />
                </label>
              </ActionForm>
            </div>
          ))}
          <h3>Kontroller</h3>
          <table>
            <tbody>
              {s.checks.map((c) => (
                <tr key={c.code}>
                  <td>{c.label}</td>
                  <td>{CHECK_TEXT[c.status] ?? c.status}</td>
                  <td className="muted">{c.detail ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <ActionForm action={closeMonthAction} submitLabel={`${monthName(s.month)} ayını kapat`} danger={!allOk}>
            <input type="hidden" name="month" value={s.month} />
          </ActionForm>
        </section>
      )}
      <section className="kart">
        <h2>Kapanmış aylar ve üye PDF&apos;leri</h2>
        {closed.length === 0 && <p className="muted">Henüz kapanmış ay yok.</p>}
        {closed.map((c) => (
          <details key={c.reportId} open={c === closed[0]}>
            <summary>
              <strong>{monthName(c.month)}</strong> <span className="muted">– kapanış {formatDateTime(c.closedAt)}</span>
            </summary>
            <p>
              <a href={`/kapanis/${c.reportId}/pdf?arsiv=1`}>Fonun tam aylık raporu (PDF)</a>
            </p>
            <table>
              <thead><tr><th>Üye</th><th className="sag">Ay sonu değeri (TL)</th><th>Özet</th></tr></thead>
              <tbody>
                {c.members.map((m) => (
                  <tr key={m.memberId}>
                    <td>{m.name}</td>
                    <td className="sag">{formatTl(m.closingValue)}</td>
                    <td><a href={`/masaustu/uye-pdf?rapor=${c.reportId}&uye=${m.memberId}`}>PDF indir</a></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        ))}
      </section>
    </main>
  );
}
