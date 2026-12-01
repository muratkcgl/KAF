import Link from "next/link";
import { ActionForm } from "@/components/ActionForm";
import { StepUpBox } from "@/components/StepUpBox";
import { hasCapability } from "@/lib/server/authz/roles";
import { addDays, todayIstanbul } from "@/lib/server/finance/dates";
import { INVESTMENT_TYPES, listInvestments } from "@/lib/server/finance/investments";
import { formatTl } from "@/lib/server/finance/money";
import { currentAuthority, requireActor } from "@/lib/web/auth";
import { INVESTMENT_STATUS_NAMES } from "@/lib/web/format";
import { createInvestmentAction } from "../actions/governance";

export const metadata = { title: "Yatırımlar" };

export default async function InvestmentsPage() {
  const actor = await requireActor();
  const authority = await currentAuthority();
  const canPropose = hasCapability(authority, "fon_yonetimi");
  const rows = await listInvestments(actor);
  return (
    <main>
      <h1>Yatırımlar</h1>
      <p className="muted">
        Her yatırım üye oylamasıyla (herkes oy verir, en az 2/3 evet) kabul edilmeden alınamaz. İki yöntem vardır: <strong>ortak KAF yatırımı</strong>
        (maliyet fonun ortak varlıklarından karşılanır, bütün üyeler birimleri oranında ortak olur) ve <strong>yatırıma özel ek katkı</strong> (fon
        payını koyar, eksik kalan kısım için gönüllü ek katkı toplanır; yalnızca katkı yapanlar ve fon, payları oranında ortak olur; katkı yapmayan
        borçlanmaz, KAF birimleri sulanmaz). Satış geliri ortak fona döner; ek katkı sahiplerinin payı o günün NAV&apos;ıyla KAF birimine dönüşür.
      </p>
      {canPropose && <StepUpBox actor={actor} />}

      {canPropose && (
        <section className="kart">
          <h2>Yeni yatırım teklifi</h2>
          <ActionForm action={createInvestmentAction} submitLabel="Oylamaya sun">
            <div className="form-satir">
              <label>Yatırım adı<input name="name" required minLength={3} maxLength={200} /></label>
              <label>Tür<select name="type" required>{Object.entries(INVESTMENT_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
              <label>
                Ortaklık yöntemi
                <select name="model" required>
                  <option value="ortak">Ortak KAF yatırımı</option>
                  <option value="ek_katki">Yatırıma özel ek katkı</option>
                </select>
              </label>
              <label>Tahmini maliyet (TL)<input name="plannedCost" inputMode="decimal" required /></label>
            </div>
            <div className="form-satir">
              <label>Fonun payı (TL, yalnızca ek katkıda)<input name="plannedFundAmount" inputMode="decimal" /></label>
              <label>Ek katkı son tarihi<input name="callDeadline" type="date" min={addDays(todayIstanbul(), 1)} /></label>
            </div>
            <label>Açıklama (yer, büyüklük, gerekçe, finansman)<textarea name="description" required minLength={3} maxLength={5000} rows={4} /></label>
            <label>Belge (ilan, ekspertiz, sözleşme taslağı)<input name="evidence" type="file" accept="application/pdf,image/jpeg,image/png" /></label>
          </ActionForm>
        </section>
      )}

      <section className="kart tablo-kap">
        <h2>Yatırım kayıtları</h2>
        {rows.length === 0 ? <p className="muted">Henüz yatırım yok.</p> : (
          <table data-testid="yatirimlar">
            <thead><tr><th>Yatırım</th><th>Yöntem</th><th>Durum</th><th className="sag">Tahmini maliyet</th><th className="sag">Defter değeri</th><th className="sag">Ek katkı hakları</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td><Link href={`/yatirimlar/${r.id}`}>{r.name}</Link><br /><span className="muted">{INVESTMENT_TYPES[r.investment_type]}</span></td>
                  <td>{r.model === "ortak" ? "Ortak KAF" : `Ek katkı (son gün ${r.call_deadline})`}</td>
                  <td>{INVESTMENT_STATUS_NAMES[r.status] ?? r.status}</td>
                  <td className="sag">{formatTl(r.planned_cost)}</td>
                  <td className="sag">{formatTl(r.book_value)}</td>
                  <td className="sag">{r.model === "ek_katki" ? formatTl(r.pool_liability) : "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}
