import { ActionForm } from "@/components/ActionForm";
import { StepUpBox } from "@/components/StepUpBox";
import { hasCapability } from "@/lib/server/authz/roles";
import { config } from "@/lib/server/config";
import { accountHolderHistory, listCustodyAccounts } from "@/lib/server/finance/accounts";
import { listMembers } from "@/lib/server/members/queries";
import { currentAuthority, requireActor } from "@/lib/web/auth";
import { ASSET_NAMES, HOLDER_ROLE_NAMES, formatDateTime, formatQty } from "@/lib/web/format";
import { addHolderAction, arrangementAction, createAccountAction, endHolderAction } from "../actions/finance";

export const metadata = { title: "Fon hesapları" };

export default async function AccountsPage() {
  const actor = await requireActor();
  const authority = await currentAuthority();
  const admin = hasCapability(authority, "fon_yonetimi");
  const accounts = await listCustodyAccounts(actor);
  const histories = await Promise.all(accounts.map((a) => accountHolderHistory(actor, a.id)));
  const members = admin ? (await listMembers(actor)).filter((m) => m.status === "aktif") : [];
  const live = config().KAF_ENV === "canli";
  return (
    <main>
      <h1>Fon hesapları</h1>
      <p className="muted">
        Fonun parasının ve altınının durduğu banka hesapları. Her hesabın yasal sahibi, sahiplik geçmişi ve saklama düzeni kayıt altındadır.
        {live ? " Sahibi ve dayanak belgesi tanımlanmamış hesaba para girişi kaydedilemez." : " Deneme ortamında sahiplik belgesi zorunlu değildir; canlıda zorunludur."}
      </p>
      {admin && <StepUpBox actor={actor} />}

      {accounts.length === 0 && <p className="alert alert-warn">Henüz hesap tanımlanmadı.</p>}
      {accounts.map((a, i) => (
        <section className="kart" key={a.id}>
          <h2>{a.name} {a.closed_at && <span className="rozet rozet-hata">Kapalı</span>}</h2>
          <p>
            {a.institution} · {ASSET_NAMES[a.asset_type]} {a.account_ref && <>· <span className="mono">{a.account_ref}</span></>} {a.location && <>· {a.location}</>}
            <br />
            Bakiye: <strong data-testid={`bakiye-${a.ledger_code}`}>{formatQty(a.balance)} {a.unit === "TRY" ? "TL" : a.unit}</strong>
            <span className="muted"> (defter hesabı {a.ledger_code})</span>
          </p>
          <p>
            Sahip(ler): {a.holders ?? <span className="rozet rozet-uyari">Tanımlı değil</span>}{" "}
            {!a.ownership_documented && a.holders && <span className="rozet rozet-uyari">Belge yok</span>}
            <br />
            Saklama düzeni: {a.arrangement ?? <span className="muted">tanımlı değil</span>}
          </p>
          <details>
            <summary>Sahiplik geçmişi ({histories[i]!.length})</summary>
            <ul className="kucuk">
              {histories[i]!.map((h) => (
                <li key={h.id}>
                  {h.holder_name} ({HOLDER_ROLE_NAMES[h.holder_role] ?? h.holder_role}) · {formatDateTime(h.valid_from)} – {h.valid_to ? formatDateTime(h.valid_to) : "devam ediyor"}
                  {h.end_reason && ` · ${h.end_reason}`}
                  {h.document_file_id && <> · <a href={`/dosya/${h.document_file_id}`} target="_blank" rel="noopener">belge</a></>}
                  {admin && !h.valid_to && (
                    <ActionForm action={endHolderAction.bind(null, h.id)} submitLabel="Sahipliği sona erdir" danger className="form-satir">
                      <input name="reason" required minLength={3} placeholder="Gerekçe" aria-label="Gerekçe" />
                    </ActionForm>
                  )}
                </li>
              ))}
            </ul>
          </details>
          {admin && !a.closed_at && (
            <>
              <details>
                <summary>Sahip ekle</summary>
                <ActionForm action={addHolderAction.bind(null, a.id)} submitLabel="Sahibi kaydet">
                  <div className="form-satir">
                    <label>Tür<select name="holderType"><option value="kisi">Kişi</option><option value="tuzel_kisi">Tüzel kişi</option></select></label>
                    <label>
                      Üye ise seçin
                      <select name="memberId" defaultValue="">
                        <option value="">Üye değil / tüzel kişi</option>
                        {members.map((m) => <option key={m.member_id} value={m.member_id}>{m.full_name}</option>)}
                      </select>
                    </label>
                    <label>Ad soyad / unvan<input name="holderName" required minLength={2} maxLength={160} /></label>
                    <label>
                      Rol
                      <select name="holderRole">{Object.entries(HOLDER_ROLE_NAMES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
                    </label>
                  </div>
                  <label>Not<input name="note" maxLength={1000} /></label>
                  <label>Dayanak belge (hesap cüzdanı, vekâlet vb.)<input name="document" type="file" accept="application/pdf,image/jpeg,image/png" /></label>
                </ActionForm>
              </details>
              <details>
                <summary>Saklama düzenini belirle</summary>
                <ActionForm action={arrangementAction.bind(null, a.id)} submitLabel="Kaydet">
                  <label>Açıklama<textarea name="description" required minLength={5} maxLength={2000} rows={3} /></label>
                  <label>Belge (isteğe bağlı)<input name="document" type="file" accept="application/pdf,image/jpeg,image/png" /></label>
                </ActionForm>
              </details>
            </>
          )}
        </section>
      ))}

      {admin && (
        <section className="kart">
          <h2>Yeni hesap aç</h2>
          <ActionForm action={createAccountAction} submitLabel="Hesabı aç">
            <div className="form-satir">
              <label>Hesap adı<input name="name" required minLength={2} maxLength={120} placeholder="ör. Fon TL hesabı" /></label>
              <label>Banka / kurum<input name="institutionName" required minLength={2} maxLength={120} /></label>
              <label>
                Varlık türü
                <select name="assetType">{Object.entries(ASSET_NAMES).filter(([k]) => k !== "XAU_HAS").map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
              </label>
            </div>
            <div className="form-satir">
              <label>IBAN / hesap no (isteğe bağlı)<input name="accountRef" maxLength={64} /></label>
              <label>Şube / konum (isteğe bağlı)<input name="location" maxLength={200} /></label>
            </div>
          </ActionForm>
          <p className="muted">Fiziki altın hesapları, ayar bazında kesinti oranları netleşince (Madde 10) eklenecek.</p>
        </section>
      )}
    </main>
  );
}
