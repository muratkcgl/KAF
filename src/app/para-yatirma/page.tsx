import Link from "next/link";
import { ActionForm } from "@/components/ActionForm";
import { StepUpBox } from "@/components/StepUpBox";
import { hasCapability } from "@/lib/server/authz/roles";
import { listCustodyAccounts } from "@/lib/server/finance/accounts";
import { todayIstanbul } from "@/lib/server/finance/dates";
import { contributionLimitHistory, listDeposits } from "@/lib/server/finance/deposits";
import { formatTl } from "@/lib/server/finance/money";
import { openTanimsizList } from "@/lib/server/finance/statements";
import { currentAuthority, requireActor } from "@/lib/web/auth";
import { DEPOSIT_STATUS_NAMES, formatDateTime, formatQty } from "@/lib/web/format";
import {
  attachReceiptAction, cancelDepositAction, confirmDepositAction, createDepositAction, rejectDepositAction, setMinContributionAction, unitizePendingAction,
} from "../actions/finance";

export const metadata = { title: "Para yatırma" };

export default async function DepositsPage() {
  const actor = await requireActor();
  const authority = await currentAuthority();
  const canCheck = hasCapability(authority, "odeme_kontrolu");
  const canUnitize = canCheck || hasCapability(authority, "fon_yonetimi");
  const [accounts, all, limits, tanimsiz] = await Promise.all([
    listCustodyAccounts(actor), listDeposits(actor), contributionLimitHistory(actor), canCheck ? openTanimsizList(actor) : Promise.resolve([]),
  ]);
  const minNow = limits[0]?.min_amount ?? null;
  const isAdmin = hasCapability(authority, "fon_yonetimi");
  const tryAccounts = accounts.filter((a) => a.asset_type === "TRY" && !a.closed_at);
  const today = todayIstanbul();
  const mine = all.filter((d) => d.member_id === actor.memberId);
  const pending = all.filter((d) => d.status === "bildirildi" && d.member_id !== actor.memberId);
  const waitingUnits = all.filter((d) => d.status === "onaylandi");
  return (
    <main>
      <h1>Para yatırma</h1>
      {(canCheck || isAdmin) && <StepUpBox actor={actor} />}

      <section className="kart">
        <h2>Yeni para yatırma bildirimi</h2>
        {tryAccounts.length === 0 ? (
          <p className="alert alert-warn">Para yatırılabilecek bir fon TL hesabı henüz tanımlanmadı. Ana yönetici <Link href="/hesaplar">Hesaplar</Link> sayfasından ekler.</p>
        ) : (
          <>
            <p className="muted">
              1) Bildirimi oluşturun, size bir referans kodu verilir. 2) Havale/EFT açıklamasına bu kodu yazın. 3) Ödeme kontrol yetkilisi
              banka hareketini görünce onaylar. Katkınız, paranın hesaba geçtiği günün sonunda kesinleşen NAV ile birime dönüşür.
            </p>
            {minNow && <p data-testid="alt-sinir">Katkı alt sınırı: <strong>{formatTl(minNow)} TL</strong></p>}
            <ActionForm action={createDepositAction} submitLabel="Bildirim oluştur">
              <div className="form-satir">
                <label>
                  Fon hesabı
                  <select name="custodyAccountId" required>
                    {tryAccounts.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.institution}{a.account_ref ? `, ${a.account_ref}` : ""})</option>)}
                  </select>
                </label>
                <label>
                  Tutar (TL)
                  <input name="amount" inputMode="decimal" required placeholder="ör. 10000,00" pattern="[0-9]+([.,][0-9]{1,2})?" />
                </label>
                <label>
                  Gönderim tarihi
                  <input name="date" type="date" required defaultValue={today} max={today} />
                </label>
              </div>
              <label>
                Not (isteğe bağlı)
                <input name="note" maxLength={1000} />
              </label>
              <label>
                Dekont (PDF, JPG veya PNG; en fazla 10 MB; sonradan da eklenebilir)
                <input name="receipt" type="file" accept="application/pdf,image/jpeg,image/png" />
              </label>
            </ActionForm>
          </>
        )}
      </section>

      {canCheck && (
        <section className="kart tablo-kap">
          <h2>Kontrol bekleyen bildirimler {pending.length > 0 && <span className="rozet rozet-uyari">{pending.length}</span>}</h2>
          {pending.length === 0 ? (
            <p className="muted">Bekleyen bildirim yok.</p>
          ) : (
            <table>
              <thead><tr><th>Üye / referans</th><th className="sag">Bildirilen</th><th>Dekont</th><th>Onay (bankaya geçen)</th><th>Ret</th></tr></thead>
              <tbody>
                {pending.map((d) => (
                  <tr key={d.id}>
                    <td>{d.member_name}<br /><span className="mono">{d.reference_code}</span><br /><span className="muted">{d.declared_date} · {d.account_name}</span>{d.note && <><br /><span className="muted">{d.note}</span></>}</td>
                    <td className="sag">{formatTl(d.declared_amount)} TL</td>
                    <td>{d.receipt_file_id ? <a href={`/dosya/${d.receipt_file_id}`} target="_blank" rel="noopener">Dekontu aç</a> : <span className="muted">yok</span>}</td>
                    <td>
                      <ActionForm action={confirmDepositAction.bind(null, d.id)} submitLabel="Onayla" className="form-satir">
                        <label>Valör<input name="valueDate" type="date" required defaultValue={d.declared_date} max={today} /></label>
                        <label>Tutar<input name="actualAmount" inputMode="decimal" required defaultValue={formatTl(d.declared_amount).replace(/\./g, "")} /></label>
                        <label>Banka ref.<input name="bankReference" maxLength={120} /></label>
                        {tanimsiz.some((l) => l.custody_account_id === d.custody_account_id) && (
                          <label>
                            Ekstredeki satır
                            <select name="statementLineId" defaultValue="">
                              <option value="">Otomatik (aynı gün ve tutarda tek satır varsa)</option>
                              {tanimsiz.filter((l) => l.custody_account_id === d.custody_account_id).map((l) => (
                                <option key={l.id} value={l.id}>{l.value_date} · {formatTl(l.amount)} TL · {l.description}</option>
                              ))}
                              <option value="yok">Hiçbiri (bu para ekstrede başka satırda)</option>
                            </select>
                          </label>
                        )}
                      </ActionForm>
                    </td>
                    <td>
                      <ActionForm action={rejectDepositAction.bind(null, d.id)} submitLabel="Reddet" danger>
                        <input name="reason" required minLength={3} placeholder="Gerekçe" aria-label="Ret gerekçesi" />
                      </ActionForm>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}

      {canUnitize && waitingUnits.length > 0 && (
        <section className="kart">
          <h2>Birime dönüşüm bekleyenler ({waitingUnits.length})</h2>
          <p className="muted">
            Onaylanmış ama o günün resmi NAV&apos;ı henüz hesaplanamadığı için (gün bitmedi, fiyat eksik veya onay bekleyen işlem var)
            birime dönüşmemiş katkılar. Eksik giderilince tekrar deneyin.
          </p>
          <ul>{waitingUnits.map((d) => <li key={d.id}>{d.member_name}: {formatTl(d.actual_amount!)} TL, valör {d.value_date} ({d.reference_code})</li>)}</ul>
          <ActionForm action={unitizePendingAction} submitLabel="Birime dönüştürmeyi dene" />
        </section>
      )}

      {isAdmin && (
        <section className="kart">
          <h2>Katkı alt sınırı</h2>
          <p className="muted">Yeni sınır, değişiklikten sonra oluşturulan bildirimlere uygulanır. Geçmiş sınırlar silinmez.</p>
          <ul className="kucuk">
            {limits.map((l) => <li key={String(l.valid_from)}>{formatTl(l.min_amount)} TL · {formatDateTime(l.valid_from)} · {l.set_by_name ?? "Kurucu karar"} · {l.reason}</li>)}
          </ul>
          <ActionForm action={setMinContributionAction} submitLabel="Alt sınırı değiştir" className="form-satir">
            <label>Yeni alt sınır (TL)<input name="amount" inputMode="decimal" required pattern="[0-9]+([.,][0-9]{1,2})?" /></label>
            <label>Gerekçe<input name="reason" required minLength={3} maxLength={500} /></label>
          </ActionForm>
        </section>
      )}

      <section className="kart tablo-kap">
        <h2>Bildirimlerim</h2>
        {mine.length === 0 ? <p className="muted">Henüz bildiriminiz yok.</p> : (
          <table data-testid="bildirimlerim">
            <thead><tr><th>Referans</th><th className="sag">Tutar</th><th>Durum</th><th className="sag">Birim</th><th></th></tr></thead>
            <tbody>
              {mine.map((d) => (
                <tr key={d.id}>
                  <td className="mono">{d.reference_code}<br /><span className="muted">{d.declared_date}</span></td>
                  <td className="sag">{formatTl(d.actual_amount ?? d.declared_amount)} TL</td>
                  <td>{DEPOSIT_STATUS_NAMES[d.status] ?? d.status}{d.decision_reason && <><br /><span className="muted">{d.decision_reason}</span></>}</td>
                  <td className="sag">{d.units ? formatQty(d.units, 6) : "–"}</td>
                  <td>
                    {d.status === "bildirildi" && (
                      <>
                        {!d.receipt_file_id && (
                          <ActionForm action={attachReceiptAction.bind(null, d.id)} submitLabel="Dekont ekle" className="form-satir">
                            <input name="receipt" type="file" required accept="application/pdf,image/jpeg,image/png" aria-label="Dekont" />
                          </ActionForm>
                        )}
                        <ActionForm action={cancelDepositAction.bind(null, d.id)} submitLabel="İptal et" danger />
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="kart tablo-kap">
        <h2>Bütün katkılar</h2>
        <p className="muted">Şeffaflık kuralı gereği bütün üyeler bütün katkıları görür. Dekontları yalnızca yükleyen ve yöneticiler açabilir.</p>
        {all.length === 0 ? <p className="muted">Henüz katkı yok.</p> : (
          <table>
            <thead><tr><th>Üye</th><th>Tarih</th><th className="sag">Tutar</th><th>Durum</th><th className="sag">Birim</th><th>Karar</th></tr></thead>
            <tbody>
              {all.map((d) => (
                <tr key={d.id}>
                  <td>{d.member_name}</td>
                  <td>{d.value_date ?? d.declared_date}</td>
                  <td className="sag">{formatTl(d.actual_amount ?? d.declared_amount)}</td>
                  <td>{DEPOSIT_STATUS_NAMES[d.status] ?? d.status}</td>
                  <td className="sag">{d.units ? formatQty(d.units, 6) : "–"}</td>
                  <td className="muted">{d.decided_by_name ?? "–"}<br />{formatDateTime(d.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}
