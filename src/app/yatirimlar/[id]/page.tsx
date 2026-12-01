import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionForm } from "@/components/ActionForm";
import { StepUpBox } from "@/components/StepUpBox";
import { hasCapability } from "@/lib/server/authz/roles";
import { KafError } from "@/lib/server/errors";
import { listCustodyAccounts } from "@/lib/server/finance/accounts";
import { addDays, todayIstanbul } from "@/lib/server/finance/dates";
import { INVESTMENT_TYPES, investmentDetail, listInvestments } from "@/lib/server/finance/investments";
import { D, formatTl } from "@/lib/server/finance/money";
import { openTanimsizList } from "@/lib/server/finance/statements";
import { currentAuthority, requireActor } from "@/lib/web/auth";
import { INVESTMENT_STATUS_NAMES, TRADE_STATUS_NAMES } from "@/lib/web/format";
import {
  cancelContributionAction, cancelInvestmentAction, createContributionAction, createDisposalAction, createPurchaseAction, createRefundAction,
  createValuationAction, decideContributionAction, decideDisposalAction, decidePurchaseAction, decideRefundAction, decideValuationAction, extendCallAction,
} from "../../actions/governance";

export const metadata = { title: "Yatırım ayrıntısı" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILE = "application/pdf,image/jpeg,image/png";

function Decide({ approve, reject }: { approve: Parameters<typeof ActionForm>[0]["action"]; reject: Parameters<typeof ActionForm>[0]["action"] }) {
  return (
    <>
      <ActionForm action={approve} submitLabel="Onayla" />
      <ActionForm action={reject} submitLabel="Reddet" danger>
        <input name="reason" required minLength={3} placeholder="Ret gerekçesi" aria-label="Ret gerekçesi" />
      </ActionForm>
    </>
  );
}

export default async function InvestmentDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  const actor = await requireActor();
  const authority = await currentAuthority();
  let detail;
  try {
    detail = await investmentDetail(actor, id);
  } catch (e) {
    if (e instanceof KafError && e.code === "bulunamadi") notFound();
    throw e;
  }
  const row = (await listInvestments(actor)).find((r) => r.id === id)!;
  const canManage = hasCapability(authority, "fon_yonetimi");
  const canControl = hasCapability(authority, "odeme_kontrolu");
  const canVerify = hasCapability(authority, "islem_dogrulama");
  const isActive = authority?.memberStatus === "aktif";
  const [accounts, tanimsiz] = await Promise.all([listCustodyAccounts(actor), canControl ? openTanimsizList(actor) : Promise.resolve([])]);
  const cash = accounts.filter((a) => !a.closed_at && a.asset_type === "TRY");
  const today = todayIstanbul();
  const inv = detail.investment;
  const collecting = inv.model === "ek_katki" && inv.status === "onaylandi";
  const cashSelect = (name: string, label: string) => (
    <label>{label}<select name={name} required>{cash.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
  );
  const pendingPurchase = detail.purchases.find((p) => p.status === "onay_bekliyor");
  return (
    <main>
      <p><Link href="/yatirimlar">← Yatırımlar</Link></p>
      <h1>{row.name}</h1>
      <p>
        {INVESTMENT_TYPES[row.investment_type]} · {row.model === "ortak" ? "Ortak KAF yatırımı" : "Yatırıma özel ek katkı"} ·{" "}
        <strong data-testid="yatirim-durumu">{INVESTMENT_STATUS_NAMES[row.status] ?? row.status}</strong>
        {row.proposal_id && <> · <Link href="/oylama">oylama</Link></>}
      </p>
      <p style={{ whiteSpace: "pre-wrap" }}>{row.description}</p>
      <table>
        <tbody>
          <tr><th>Tahmini maliyet</th><td className="sag">{formatTl(row.planned_cost)} TL</td></tr>
          {row.model === "ek_katki" && <tr><th>Fonun planlanan payı</th><td className="sag">{formatTl(row.planned_fund_amount)} TL</td></tr>}
          {row.model === "ek_katki" && <tr><th>Ek katkı son tarihi</th><td className="sag">{row.call_deadline}</td></tr>}
          <tr><th>Defter değeri (güncel)</th><td className="sag" data-testid="defter-degeri">{formatTl(row.book_value)} TL</td></tr>
          {row.model === "ek_katki" && <tr><th>Ek katkı sahiplerinin hakkı</th><td className="sag">{formatTl(row.pool_liability)} TL</td></tr>}
          {row.model === "ek_katki" && <tr><th>Fonun alt havuz adına yaptığı masraf</th><td className="sag">{formatTl(detail.advancedCosts)} TL</td></tr>}
          {row.cancel_reason && <tr><th>İptal gerekçesi</th><td>{row.cancel_reason}</td></tr>}
        </tbody>
      </table>
      {row.evidence_file_id && <p><a href={`/dosya/${row.evidence_file_id}`} target="_blank" rel="noopener">Teklif belgesi</a></p>}
      {(isActive || canManage || canControl || canVerify) && <StepUpBox actor={actor} />}

      {row.model === "ek_katki" && (
        <section className="kart tablo-kap">
          <h2>Ek katkılar</h2>
          {collecting && isActive && (
            <ActionForm action={createContributionAction.bind(null, id)} submitLabel="Ek katkımı bildir">
              <p className="muted">Katılmak gönüllüdür. Parayı fon hesabına gönderin, sonra burada bildirin; ödeme kontrolü yetkilisi ekstreye bakarak onaylar.</p>
              <div className="form-satir">
                <label>Tutar (TL)<input name="amount" inputMode="decimal" required /></label>
                <label>Gönderim tarihi<input name="valueDate" type="date" required defaultValue={today} max={today} /></label>
                {cashSelect("custodyAccountId", "Gönderdiğiniz fon hesabı")}
              </div>
              <label>Dekont<input name="receipt" type="file" accept={FILE} /></label>
            </ActionForm>
          )}
          {detail.contributions.length === 0 ? <p className="muted">Henüz ek katkı yok.</p> : (
            <table data-testid="ek-katkilar">
              <thead><tr><th>Üye</th><th>Tarih</th><th className="sag">Tutar</th><th className="sag">İade edilen</th><th>Durum</th><th></th></tr></thead>
              <tbody>
                {detail.contributions.map((c) => (
                  <tr key={c.id}>
                    <td>{c.member_name}</td>
                    <td>{c.value_date}</td>
                    <td className="sag">{formatTl(c.amount)}</td>
                    <td className="sag">{formatTl(c.refunded)}</td>
                    <td>{TRADE_STATUS_NAMES[c.status] ?? c.status}</td>
                    <td>
                      {c.receipt_file_id && <a href={`/dosya/${c.receipt_file_id}`} target="_blank" rel="noopener">Dekont</a>}
                      {c.status === "onay_bekliyor" && canControl && c.created_by !== actor.userId && (
                        <>
                          <ActionForm action={decideContributionAction.bind(null, id, c.id, "onay")} submitLabel="Onayla">
                            <select name="statementLineId" aria-label="Ekstre satırı">
                              <option value="">– Ekstrede tanımsız giriş olarak yok</option>
                              {tanimsiz.filter((l) => l.custody_account_id === c.custody_account_id && new D(l.amount).eq(c.amount)).map((l) => (
                                <option key={l.id} value={l.id}>{l.value_date} · {formatTl(l.amount)} TL · {l.description}</option>
                              ))}
                            </select>
                          </ActionForm>
                          <ActionForm action={decideContributionAction.bind(null, id, c.id, "red")} submitLabel="Reddet" danger>
                            <input name="reason" required minLength={3} placeholder="Ret gerekçesi" aria-label="Ret gerekçesi" />
                          </ActionForm>
                        </>
                      )}
                      {c.status === "onay_bekliyor" && c.created_by === actor.userId && <ActionForm action={cancelContributionAction.bind(null, id, c.id)} submitLabel="Geri al" danger />}
                      {c.status === "uygulandi" && ["onaylandi", "iptal"].includes(inv.status) && (canManage || canControl) && new D(c.amount).gt(c.refunded) && (
                        <ActionForm action={createRefundAction.bind(null, id, c.id)} submitLabel="İade gir">
                          <input name="amount" inputMode="decimal" required placeholder="Tutar" aria-label="İade tutarı" defaultValue={new D(c.amount).minus(c.refunded).toFixed(2)} />
                          <input name="valueDate" type="date" required defaultValue={today} max={today} aria-label="İade tarihi" />
                          {cashSelect("cashAccountId", "Ödenen hesap")}
                          <input name="bankReference" placeholder="Banka referansı" aria-label="Banka referansı" />
                        </ActionForm>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {detail.refunds.length > 0 && (
            <>
              <h3>İadeler</h3>
              <table data-testid="iadeler">
                <thead><tr><th>Üye</th><th>Tarih</th><th className="sag">Tutar</th><th>Durum</th><th></th></tr></thead>
                <tbody>
                  {detail.refunds.map((r) => (
                    <tr key={r.id}>
                      <td>{r.member_name}</td><td>{r.value_date}</td><td className="sag">{formatTl(r.amount)}</td><td>{TRADE_STATUS_NAMES[r.status] ?? r.status}</td>
                      <td>{r.status === "onay_bekliyor" && canVerify && r.created_by !== actor.userId && (
                        <Decide approve={decideRefundAction.bind(null, id, r.id, "onay")} reject={decideRefundAction.bind(null, id, r.id, "red")} />
                      )}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
          {collecting && canManage && (
            <div className="form-satir">
              <ActionForm action={extendCallAction.bind(null, id)} submitLabel="Süreyi uzat (ertele)">
                <input name="deadline" type="date" required min={addDays(today, 1)} aria-label="Yeni son tarih" />
                <input name="reason" required minLength={3} placeholder="Gerekçe" aria-label="Erteleme gerekçesi" />
              </ActionForm>
            </div>
          )}
        </section>
      )}

      {inv.status === "onaylandi" && canManage && !pendingPurchase && (
        <section className="kart">
          <h2>Alım</h2>
          <p className="muted">
            {inv.model === "ek_katki"
              ? "Fonun payı = alış maliyeti − net ek katkılar; oylamada kabul edilen fon payını aşamaz. Daha küçük maliyetle alım (küçültme) mümkündür; fazla toplanan katkı önce iade edilir."
              : "Maliyet, oylamada kabul edilen tutarı aşamaz."}
          </p>
          <ActionForm action={createPurchaseAction.bind(null, id)} submitLabel="Alımı gir">
            <div className="form-satir">
              <label>Alış maliyeti (TL)<input name="cost" inputMode="decimal" required /></label>
              <label>Alım tarihi<input name="valueDate" type="date" required defaultValue={today} max={today} /></label>
              {cashSelect("cashAccountId", "Ödemenin yapıldığı hesap")}
            </div>
            <label>Not<input name="note" maxLength={1000} /></label>
            <label>Belge (tapu, sözleşme)<input name="evidence" type="file" accept={FILE} /></label>
          </ActionForm>
          <ActionForm action={cancelInvestmentAction.bind(null, id)} submitLabel="Yatırımdan vazgeç (iptal)" danger>
            <input name="reason" required minLength={3} placeholder="Gerekçe (ör. yeterli katkı toplanamadı)" aria-label="İptal gerekçesi" />
          </ActionForm>
        </section>
      )}

      {detail.purchases.length > 0 && (
        <section className="kart tablo-kap">
          <h2>Alım kaydı</h2>
          <table data-testid="alimlar">
            <thead><tr><th>Tarih</th><th className="sag">Maliyet</th><th className="sag">Fonun payı</th><th>Durum</th><th></th></tr></thead>
            <tbody>
              {detail.purchases.map((p) => (
                <tr key={p.id}>
                  <td>{p.value_date}</td><td className="sag">{formatTl(p.cost)}</td><td className="sag">{formatTl(p.fund_amount)}</td><td>{TRADE_STATUS_NAMES[p.status] ?? p.status}</td>
                  <td>
                    {p.evidence_file_id && <a href={`/dosya/${p.evidence_file_id}`} target="_blank" rel="noopener">Belge</a>}
                    {p.status === "onay_bekliyor" && canVerify && p.created_by !== actor.userId && (
                      <Decide approve={decidePurchaseAction.bind(null, id, p.id, "onay")} reject={decidePurchaseAction.bind(null, id, p.id, "red")} />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {detail.holders.length > 0 && (
        <section className="kart tablo-kap">
          <h2>Ortaklık oranları (alt havuz birimleri)</h2>
          <table data-testid="havuz">
            <thead><tr><th>Ortak</th><th className="sag">Birim</th><th className="sag">Pay (%)</th></tr></thead>
            <tbody>{detail.holders.map((h) => <tr key={h.member_name ?? "fon"}><td>{h.member_name ?? "KAF fonu (bütün üyeler)"}</td><td className="sag">{formatTl(h.units)}</td><td className="sag">{h.share}</td></tr>)}</tbody>
          </table>
        </section>
      )}

      {inv.status === "alindi" && canManage && (
        <section className="kart">
          <h2>Değer tespiti ve satış</h2>
          <p className="muted">Yatırım giderleri (vergi, tamir, tapu harcı) Giderler ekranından &quot;yatırım gideri&quot; olarak girilir: maliyete eklenir veya gider yazılır.</p>
          <ActionForm action={createValuationAction.bind(null, id)} submitLabel="Değer tespitini gir">
            <div className="form-satir">
              <label>Güncel değer (TL)<input name="value" inputMode="decimal" required /></label>
              <label>Tarih<input name="date" type="date" required defaultValue={today} max={today} /></label>
            </div>
            <label>Dayanak (ekspertiz raporu vb.)<input name="basis" required minLength={3} maxLength={1000} /></label>
            <label>Belge<input name="evidence" type="file" accept={FILE} /></label>
          </ActionForm>
          <ActionForm action={createDisposalAction.bind(null, id)} submitLabel="Satışı gir">
            <div className="form-satir">
              <label>Satış bedeli (TL)<input name="proceeds" inputMode="decimal" required /></label>
              <label>Satış masrafı (TL)<input name="costs" inputMode="decimal" defaultValue="0" /></label>
              <label>Satış tarihi<input name="saleDate" type="date" required defaultValue={today} max={today} /></label>
              {cashSelect("cashAccountId", "Paranın girdiği hesap")}
            </div>
            <label>Not<input name="note" maxLength={1000} /></label>
            <label>Belge (satış sözleşmesi, tapu)<input name="evidence" type="file" accept={FILE} /></label>
          </ActionForm>
        </section>
      )}

      {detail.valuations.length > 0 && (
        <section className="kart tablo-kap">
          <h2>Değer tespitleri</h2>
          <table data-testid="degerlemeler">
            <thead><tr><th>Tarih</th><th className="sag">Değer</th><th>Dayanak</th><th>Durum</th><th></th></tr></thead>
            <tbody>
              {detail.valuations.map((v) => (
                <tr key={v.id}>
                  <td>{v.valuation_date}</td><td className="sag">{formatTl(v.value)}</td><td>{v.basis}</td><td>{TRADE_STATUS_NAMES[v.status] ?? v.status}</td>
                  <td>
                    {v.evidence_file_id && <a href={`/dosya/${v.evidence_file_id}`} target="_blank" rel="noopener">Belge</a>}
                    {v.status === "onay_bekliyor" && canVerify && v.created_by !== actor.userId && (
                      <Decide approve={decideValuationAction.bind(null, id, v.id, "onay")} reject={decideValuationAction.bind(null, id, v.id, "red")} />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {detail.expenses.length > 0 && (
        <section className="kart tablo-kap">
          <h2>Yatırım giderleri</h2>
          <table>
            <thead><tr><th>Tarih</th><th>Açıklama</th><th>Nitelik</th><th className="sag">Tutar</th><th>Durum</th></tr></thead>
            <tbody>
              {detail.expenses.map((e) => (
                <tr key={e.id}><td>{e.expense_date}</td><td>{e.description}</td><td>{e.treatment === "maliyet" ? "Maliyete eklendi" : "Gider yazıldı"}</td><td className="sag">{formatTl(e.amount)}</td><td>{TRADE_STATUS_NAMES[e.status] ?? e.status}</td></tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {detail.disposals.length > 0 && (
        <section className="kart tablo-kap">
          <h2>Satış</h2>
          <table data-testid="satislar">
            <thead><tr><th>Tarih</th><th className="sag">Bedel</th><th className="sag">Masraf</th><th className="sag">Defter değeri</th><th className="sag">Fonun kâr/zararı</th><th className="sag">Ek katkı payları</th><th>Durum</th><th></th></tr></thead>
            <tbody>
              {detail.disposals.map((s) => (
                <tr key={s.id}>
                  <td>{s.sale_date}</td><td className="sag">{formatTl(s.proceeds)}</td><td className="sag">{formatTl(s.costs)}</td>
                  <td className="sag">{s.book_value ? formatTl(s.book_value) : "–"}</td><td className="sag">{s.gain ? formatTl(s.gain) : "–"}</td>
                  <td className="sag">{s.members_share ? formatTl(s.members_share) : "–"}</td><td>{TRADE_STATUS_NAMES[s.status] ?? s.status}</td>
                  <td>
                    {s.evidence_file_id && <a href={`/dosya/${s.evidence_file_id}`} target="_blank" rel="noopener">Belge</a>}
                    {s.status === "onay_bekliyor" && canVerify && s.created_by !== actor.userId && (
                      <Decide approve={decideDisposalAction.bind(null, id, s.id, "onay")} reject={decideDisposalAction.bind(null, id, s.id, "red")} />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {detail.settlements.length > 0 && (
            <>
              <h3>Ek katkı sahiplerinin satış payları</h3>
              <p className="muted">Pay, satış gününün resmi NAV&apos;ıyla KAF birimine dönüşür (gün bitince &quot;bekleyenleri işle&quot; ile).</p>
              <table>
                <thead><tr><th>Üye</th><th className="sag">Pay (TL)</th><th>Durum</th></tr></thead>
                <tbody>{detail.settlements.map((s) => <tr key={s.member_name}><td>{s.member_name}</td><td className="sag">{formatTl(s.amount)}</td><td>{s.status === "bekliyor" ? `${s.value_date} NAV'ı bekleniyor` : "KAF birimine dönüştü"}</td></tr>)}</tbody>
              </table>
            </>
          )}
        </section>
      )}
    </main>
  );
}
