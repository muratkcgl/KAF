import Link from "next/link";
import { ReportView } from "@/components/ReportView";
import { KafError } from "@/lib/server/errors";
import { REPORT_KINDS } from "@/lib/server/reports/model";
import { adhocReport } from "@/lib/server/reports/service";
import { panelMembers } from "@/lib/server/reports/member";
import { lastEndedMonth } from "@/lib/server/reports/closing";
import { requireActor } from "@/lib/web/auth";

export const metadata = { title: "Raporlar" };

type Q = { tur?: string; ay?: string; baslangic?: string; bitis?: string; uye?: string };

const PERIODIC = new Set(["aylik", "uc_aylik", "alti_aylik", "yillik"]);

export default async function ReportsPage({ searchParams }: { searchParams: Promise<Q> }) {
  const actor = await requireActor();
  const q = await searchParams;
  const members = await panelMembers(actor);
  let result: Awaited<ReturnType<typeof adhocReport>> | null = null;
  let error: string | null = null;
  if (q.tur) {
    try {
      result = await adhocReport(actor, { kind: q.tur, month: q.ay, from: q.baslangic, to: q.bitis, memberId: q.uye });
    } catch (e) {
      if (e instanceof KafError) error = e.message;
      else throw e;
    }
  }
  const params = new URLSearchParams(Object.entries(q).filter(([, v]) => typeof v === "string" && v) as [string, string][]);
  return (
    <main>
      <h1>Raporlar</h1>
      <p className="muted">
        Bütün rakamlar defterden, resmi NAV kayıtlarından ve onaylı fiyatlardan üretilir. Aylık, üç aylık, altı aylık ve yıllık rapor için dönemin
        herhangi bir ayını seçin; diğer raporlar için tarih aralığı girin. Aylık kapanış ve üye onayı <Link href="/kapanis">Aylık kapanış</Link> ekranındadır.
      </p>
      <form method="get" className="kart form" data-testid="rapor-formu">
        <div className="form-satir">
          <label>Rapor türü
            <select name="tur" defaultValue={q.tur ?? "aylik"} required>
              {Object.entries(REPORT_KINDS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <label>Ay (dönemsel raporlar)<input name="ay" type="month" defaultValue={q.ay ?? lastEndedMonth()} /></label>
          <label>Başlangıç (diğer raporlar)<input name="baslangic" type="date" defaultValue={q.baslangic} /></label>
          <label>Bitiş<input name="bitis" type="date" defaultValue={q.bitis} /></label>
          <label>Üye (üye bazlı rapor)
            <select name="uye" defaultValue={q.uye ?? actor.memberId ?? undefined}>
              {members.map((m) => <option key={m.id} value={m.id}>{m.full_name}</option>)}
            </select>
          </label>
        </div>
        <button type="submit" className="btn">Raporu göster</button>
        {q.tur && !PERIODIC.has(q.tur) && !(q.baslangic && q.bitis) && <p className="muted">Bu rapor için başlangıç ve bitiş tarihi gerekir.</p>}
      </form>
      {error && <p className="alert alert-error" data-testid="rapor-hata">{error}</p>}
      {result && (
        <>
          <p>
            <a className="btn" href={`/raporlar/indir?${params}&bicim=pdf`} data-testid="pdf-indir">PDF indir</a>{" "}
            <a className="btn" href={`/raporlar/indir?${params}&bicim=xlsx`} data-testid="excel-indir">Excel indir</a>
          </p>
          <ReportView model={result.model} />
        </>
      )}
    </main>
  );
}
