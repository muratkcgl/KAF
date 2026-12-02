import type { ReportModel } from "@/lib/server/reports/model";

/** Rapor modelini tablo olarak gösterir. PDF ve Excel aynı modelden üretilir (rakamlar birebir aynıdır). */
export function ReportView({ model }: { model: ReportModel }) {
  return (
    <div data-testid="rapor">
      <h2 data-testid="rapor-baslik">{model.title}</h2>
      <p className="muted">{model.subtitle}</p>
      {model.sections.map((s) => (
        <section key={s.title} className="kart tablo-kap" data-testid="rapor-bolum">
          <h3>{s.title}</h3>
          <table>
            <thead>
              <tr>{s.columns.map((c, i) => <th key={i} style={s.numeric[i] ? { textAlign: "right" } : undefined}>{c}</th>)}</tr>
            </thead>
            <tbody>
              {s.rows.map((r, j) => (
                <tr key={j}>{r.map((c, i) => <td key={i} data-sayi={s.numeric[i] ? "1" : undefined} style={s.numeric[i] ? { textAlign: "right", whiteSpace: "nowrap" } : undefined}>{c}</td>)}</tr>
              ))}
            </tbody>
          </table>
          {s.note && <p className="muted">{s.note}</p>}
        </section>
      ))}
    </div>
  );
}
