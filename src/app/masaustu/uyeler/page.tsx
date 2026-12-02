import { ActionForm } from "@/components/ActionForm";
import { listDesktopMembers } from "@/lib/server/desktop/service";
import { fundView } from "@/lib/server/finance/queries";
import { formatTl } from "@/lib/server/finance/money";
import { requirePageCapability } from "@/lib/web/auth";
import { formatDate, MEMBER_STATUS_NAMES } from "@/lib/web/format";
import { addMemberAction } from "../../actions/desktop";

export const metadata = { title: "Üyeler" };

export default async function DesktopMembersPage() {
  const { actor } = await requirePageCapability("uye_yonetimi");
  const [members, fund] = await Promise.all([listDesktopMembers(actor), fundView(actor)]);
  const value = new Map(fund.current?.positions.map((p) => [p.memberId, p]) ?? []);
  return (
    <main>
      <h1>Üyeler</h1>
      <section className="kart">
        <h2>Üye ekle</h2>
        <p className="muted">Üyeler programa girmez; yalnızca adları kaydedilir. Aynı adda iki kişi varsa ikinci adı veya baba adını ekleyin.</p>
        <ActionForm action={addMemberAction} submitLabel="Üyeyi ekle">
          <div className="form-satir">
            <label>
              Adı soyadı
              <input name="fullName" required minLength={2} maxLength={120} />
            </label>
            <label>
              Telefon (isteğe bağlı)
              <input name="phone" maxLength={32} inputMode="tel" placeholder="0555 123 45 67" />
            </label>
          </div>
        </ActionForm>
      </section>
      <section className="kart">
        <h2>Üye listesi ({members.length})</h2>
        <table>
          <thead>
            <tr><th>Üye</th><th>Telefon</th><th>Durum</th><th>Katılış</th><th className="sag">Birim</th><th className="sag">Değer (TL)</th></tr>
          </thead>
          <tbody>
            {members.map((m) => {
              const p = value.get(m.memberId);
              return (
                <tr key={m.memberId}>
                  <td>{m.fullName}{m.isOperator && <span className="muted"> (fon yöneticisi)</span>}</td>
                  <td>{m.phone ?? "–"}</td>
                  <td>{MEMBER_STATUS_NAMES[m.status] ?? m.status}</td>
                  <td>{formatDate(m.joinedAt)}</td>
                  <td className="sag">{p ? formatTl(p.units, 6) : "0"}</td>
                  <td className="sag">{p ? formatTl(p.displayValue) : fund.current ? "0,00" : "–"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
    </main>
  );
}
