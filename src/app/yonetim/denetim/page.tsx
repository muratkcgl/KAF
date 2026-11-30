import Link from "next/link";
import { auditLogPage } from "@/lib/server/members/queries";
import { requirePageCapability } from "@/lib/web/auth";
import { AUDIT_ACTION_NAMES, formatDateTime } from "@/lib/web/format";

export const metadata = { title: "Denetim kaydı" };

export default async function AuditPage({ searchParams }: { searchParams: Promise<{ once?: string }> }) {
  const { actor } = await requirePageCapability("denetim_kaydi");
  const { once } = await searchParams;
  const before = once && /^\d+$/.test(once) ? once : undefined;
  const { rows, chain } = await auditLogPage(actor, before);
  const last = rows[rows.length - 1];
  return (
    <main>
      <h1>Denetim kaydı</h1>
      <div className="kart">
        {chain.ok ? (
          <p className="alert alert-ok" data-testid="zincir-durumu">Zincir doğrulandı: hiçbir kayıt sonradan değiştirilmemiş veya silinmemiş.</p>
        ) : (
          <p className="alert alert-error" data-testid="zincir-durumu">
            UYARI: Zincir bozuk (kayıt #{chain.seq}: {chain.problem}). Kayıtlar veritabanında sonradan değiştirilmiş olabilir.
          </p>
        )}
        <p className="muted">Her kayıt bir öncekinin özetini taşır. Kayıtlar yalnızca eklenir; silinemez ve değiştirilemez.</p>
      </div>
      <div className="kart tablo-kap">
        <table>
          <thead>
            <tr><th>#</th><th>Zaman</th><th>Yapan</th><th>İşlem</th><th>Eski / yeni değer</th><th>Gerekçe</th></tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.seq}>
                <td>{r.seq}</td>
                <td>{formatDateTime(r.occurred_at)}<br /><span className="muted">{r.actor_ip ?? ""}</span></td>
                <td>{r.actor_name ?? "Sistem / dışarıdan"}</td>
                <td>{AUDIT_ACTION_NAMES[r.action] ?? r.action}<br /><span className="muted mono">{r.entity_type}</span></td>
                <td>
                  {r.old_value != null && <pre className="json">Eski: {JSON.stringify(r.old_value)}</pre>}
                  {r.new_value != null && <pre className="json">Yeni: {JSON.stringify(r.new_value)}</pre>}
                </td>
                <td>{r.reason ?? "–"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length === 100 && last && <p><Link href={`/yonetim/denetim?once=${last.seq}`}>Daha eski kayıtlar →</Link></p>}
      </div>
    </main>
  );
}
