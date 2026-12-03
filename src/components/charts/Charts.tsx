"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Ana sayfa grafikleri. Çizimde sayılar yalnızca konum için kullanılır; ekranda okunan bütün tutarlar sunucuda kesin
 * ondalıkla biçimlenmiş metinlerdir (label alanları). Harici kütüphane yoktur (program internete çıkmaz).
 */

import type { MonthFlow, SeriesPoint, Slice } from "@/lib/server/desktop/charts";

/** Kategorik renkler (sabit sıra; bir tür her zaman aynı rengi alır). */
export const CATEGORICAL = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];
const SERIES = "#257de0";
const INFLOW = "#257de0";
const OUTFLOW = "#f47230";

function useWidth<T extends HTMLElement>(initial: number) {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(initial);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => setWidth(Math.max(240, Math.floor(el.getBoundingClientRect().width)));
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

/** Eksen için "yuvarlak" aralıklar: 1, 2, 2,5, 5 × 10^n. */
export function niceTicks(min: number, max: number, count = 4): number[] {
  if (!(max > min)) {
    const pad = Math.abs(max) > 0 ? Math.abs(max) * 0.05 : 1;
    min -= pad;
    max += pad;
  }
  const raw = (max - min) / count;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = ([1, 2, 2.5, 5, 10].find((m) => m * mag >= raw) ?? 10) * mag;
  const start = Math.floor(min / step) * step;
  const ticks: number[] = [];
  for (let v = start; v <= max + step * 0.5; v += step) ticks.push(Number(v.toPrecision(12)));
  if (ticks[ticks.length - 1]! < max) ticks.push(Number((ticks[ticks.length - 1]! + step).toPrecision(12)));
  return ticks;
}

/** Eksen yazısı: kısa Türkçe biçim (1,2 Mn; 350 B). Yalnızca eksende kullanılır; kesin tutarlar ipucunda ve tabloda. */
export function axisLabel(v: number): string {
  const abs = Math.abs(v);
  const fmt = (n: number, d: number) => n.toLocaleString("tr-TR", { maximumFractionDigits: d });
  if (abs >= 1e9) return `${fmt(v / 1e9, 1)} Mr`;
  if (abs >= 1e6) return `${fmt(v / 1e6, 1)} Mn`;
  if (abs >= 1e4) return `${fmt(v / 1e3, 0)} B`;
  return fmt(v, abs < 10 ? 2 : 0);
}

function Tooltip({ x, y, width, children }: { x: number; y: number; width: number; children: React.ReactNode }) {
  const left = Math.min(Math.max(x, 90), width - 90);
  return (
    <div className="grafik-ipucu" style={{ left, top: y }} role="status">
      {children}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ Çizgi

export function LineChart({ points, unit, height = 240, testId }: { points: SeriesPoint[]; unit: string; height?: number; testId?: string }) {
  const [ref, width] = useWidth<HTMLDivElement>(640);
  const [hover, setHover] = useState<number | null>(null);
  const m = { top: 12, right: 16, bottom: 28, left: 56 };
  const w = width - m.left - m.right;
  const h = height - m.top - m.bottom;
  const values = points.map((p) => p.value);
  const ticks = niceTicks(Math.min(...values), Math.max(...values));
  const y0 = ticks[0]!;
  const y1 = ticks[ticks.length - 1]!;
  const x = (i: number) => m.left + (points.length === 1 ? w / 2 : (i / (points.length - 1)) * w);
  const y = (v: number) => m.top + h - ((v - y0) / (y1 - y0)) * h;
  const line = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join("");
  const area = `${line}L${x(points.length - 1).toFixed(1)},${m.top + h}L${x(0).toFixed(1)},${m.top + h}Z`;
  const labelEvery = Math.max(1, Math.ceil(points.length / Math.max(2, Math.floor(w / 110))));
  const xLabels = points.map((p, i) => ({ i, p })).filter(({ i }) => i % labelEvery === 0 || i === points.length - 1);
  if (xLabels.length > 1 && xLabels[xLabels.length - 1]!.i - xLabels[xLabels.length - 2]!.i < labelEvery * 0.6) xLabels.splice(xLabels.length - 2, 1);

  const onMove = (e: React.PointerEvent<SVGRectElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - r.left;
    const i = points.length === 1 ? 0 : Math.round((px / r.width) * (points.length - 1));
    setHover(Math.min(points.length - 1, Math.max(0, i)));
  };
  const hp = hover !== null ? points[hover] : null;
  const last = points[points.length - 1]!;

  return (
    <div ref={ref} className="grafik" data-testid={testId}>
      <svg width={width} height={height} role="img" aria-label={`${points[0]!.dateLabel} – ${last.dateLabel} arası, son değer ${last.label} ${unit}`}>
        <defs>
          <linearGradient id={`alan-${testId}`} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor={SERIES} stopOpacity={0.18} />
            <stop offset="100%" stopColor={SERIES} stopOpacity={0.02} />
          </linearGradient>
        </defs>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={m.left} x2={m.left + w} y1={y(t)} y2={y(t)} stroke={t === y0 ? "#c2c2c2" : "#e7e7e7"} />
            <text x={m.left - 8} y={y(t)} dy="0.32em" textAnchor="end" className="eksen">{axisLabel(t)}</text>
          </g>
        ))}
        {xLabels.map(({ i, p }) => (
          <text key={p.date} x={x(i)} y={height - 8} textAnchor={points.length === 1 ? "middle" : i === 0 ? "start" : i === points.length - 1 ? "end" : "middle"} className="eksen">
            {p.dateLabel}
          </text>
        ))}
        {points.length > 1 && <path d={area} fill={`url(#alan-${testId})`} />}
        {points.length > 1 && <path d={line} fill="none" stroke={SERIES} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />}
        {hp ? (
          <g pointerEvents="none">
            <line x1={x(hover!)} x2={x(hover!)} y1={m.top} y2={m.top + h} stroke="#8a8a8a" strokeDasharray="3 3" />
            <circle cx={x(hover!)} cy={y(hp.value)} r={5} fill={SERIES} stroke="#fff" strokeWidth={2} />
          </g>
        ) : (
          <circle cx={x(points.length - 1)} cy={y(last.value)} r={4} fill={SERIES} stroke="#fff" strokeWidth={2} />
        )}
        <rect x={m.left} y={m.top} width={w} height={h} fill="transparent" onPointerMove={onMove} onPointerLeave={() => setHover(null)} />
      </svg>
      {hp && (
        <Tooltip x={x(hover!)} y={y(hp.value) - 12} width={width}>
          <span className="ipucu-baslik">{hp.dateLabel}</span>
          <strong>{hp.label} {unit}</strong>
        </Tooltip>
      )}
    </div>
  );
}

/** Birim değeri / fon büyüklüğü arasında geçişli çizgi grafiği. */
export function HistoryChart({ unitPrice, nav }: { unitPrice: SeriesPoint[]; nav: SeriesPoint[] }) {
  const [view, setView] = useState<"birim" | "nav">("birim");
  const points = view === "birim" ? unitPrice : nav;
  return (
    <div>
      <div className="sekmeler" role="tablist" aria-label="Gösterilecek değer">
        <button type="button" role="tab" aria-selected={view === "birim"} className={view === "birim" ? "secili" : ""} onClick={() => setView("birim")}>
          Birim değeri
        </button>
        <button type="button" role="tab" aria-selected={view === "nav"} className={view === "nav" ? "secili" : ""} onClick={() => setView("nav")}>
          Fon büyüklüğü
        </button>
      </div>
      <LineChart key={view} points={points} unit="TL" testId={`grafik-${view}`} />
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ Parça-bütün

/** Uzun, bölümlü çubuk: varlık dağılımı. Altında renk anahtarı ve kesin tutarlar. */
export function SegmentedBar({ slices, testId }: { slices: Slice[]; testId?: string }) {
  const [ref, width] = useWidth<HTMLDivElement>(480);
  const [hover, setHover] = useState<string | null>(null);
  const total = slices.reduce((a, s) => a + s.value, 0);
  const gap = 2;
  const usable = width - gap * (slices.length - 1);
  const widths = slices.map((s) => Math.max(3, (s.value / total) * usable));
  const segs = slices.map((s, i) => ({
    s,
    x: widths.slice(0, i).reduce((a, b) => a + b + gap, 0),
    w: widths[i]!,
    color: CATEGORICAL[i % CATEGORICAL.length]!,
  }));
  const hs = segs.find((g) => g.s.key === hover);
  return (
    <div data-testid={testId}>
      <div ref={ref} className="grafik">
        <svg width={width} height={36} role="img" aria-label={slices.map((s) => `${s.name} %${s.percent}`).join(", ")}>
          {segs.map((g, i) => (
            <rect
              key={g.s.key}
              x={g.x}
              y={0}
              width={Math.max(1, g.w)}
              height={36}
              rx={i === 0 || i === segs.length - 1 ? 6 : 0}
              fill={g.color}
              opacity={hover && hover !== g.s.key ? 0.35 : 1}
              onPointerEnter={() => setHover(g.s.key)}
              onPointerLeave={() => setHover(null)}
            />
          ))}
        </svg>
        {hs && (
          <Tooltip x={hs.x + hs.w / 2} y={-6} width={width}>
            <span className="ipucu-baslik">{hs.s.name}</span>
            <strong>{hs.s.label} TL</strong>
            <span>%{hs.s.percent}</span>
          </Tooltip>
        )}
      </div>
      <ul className="anahtar">
        {segs.map((g) => (
          <li key={g.s.key} className={hover === g.s.key ? "vurgu" : ""} onPointerEnter={() => setHover(g.s.key)} onPointerLeave={() => setHover(null)}>
            <span className="renk" style={{ background: g.color }} />
            <span className="ad">{g.s.name}</span>
            <span className="sag">{g.s.label} TL</span>
            <span className="sag yuzde">%{g.s.percent}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Yatay çubuklar: üyelerin fondaki değeri (tek seri, tek renk). */
export function BarList({ items, testId }: { items: Slice[]; testId?: string }) {
  const [hover, setHover] = useState<string | null>(null);
  const max = Math.max(...items.map((i) => i.value));
  return (
    <ul className="cubuklar" data-testid={testId}>
      {items.map((it) => (
        <li key={it.key} className={hover === it.key ? "vurgu" : ""} onPointerEnter={() => setHover(it.key)} onPointerLeave={() => setHover(null)}>
          <span className="ad" title={it.name}>{it.name}</span>
          <span className="iz">
            <span className="dolgu" style={{ width: `${max > 0 ? Math.max(1, (it.value / max) * 100) : 0}%` }} />
          </span>
          <span className="sag deger">{it.label} TL</span>
          <span className="sag yuzde">%{it.percent}</span>
        </li>
      ))}
    </ul>
  );
}

// ------------------------------------------------------------------------------------------------ Aylık hareket

/** Aylık para girişi ve çıkışı: ay başına iki yan yana çubuk. */
export function FlowChart({ flows, height = 220, testId }: { flows: MonthFlow[]; height?: number; testId?: string }) {
  const [ref, width] = useWidth<HTMLDivElement>(640);
  const [hover, setHover] = useState<number | null>(null);
  const m = { top: 12, right: 8, bottom: 28, left: 56 };
  const w = width - m.left - m.right;
  const h = height - m.top - m.bottom;
  const maxV = Math.max(...flows.flatMap((f) => [f.inflow, f.outflow]), 0);
  const ticks = niceTicks(0, maxV > 0 ? maxV : 1).filter((t) => t >= 0);
  const top = ticks[ticks.length - 1]!;
  const band = w / flows.length;
  const barW = Math.min(24, Math.max(4, (band - 10) / 2));
  const y = (v: number) => m.top + h - (v / top) * h;
  const bar = (x0: number, v: number, color: string, key: string) => {
    if (v <= 0) return null;
    const yy = y(v);
    const bh = m.top + h - yy;
    const r = Math.min(4, bh, barW / 2);
    // Yalnızca veri ucu (üst) yuvarlatılır; taban düz kalır.
    const d = `M${x0},${m.top + h}V${yy + r}Q${x0},${yy} ${x0 + r},${yy}H${x0 + barW - r}Q${x0 + barW},${yy} ${x0 + barW},${yy + r}V${m.top + h}Z`;
    return <path key={key} d={d} fill={color} />;
  };
  const shortMonth = (f: MonthFlow) => `${f.monthLabel.slice(0, 3)} ${f.month.slice(2, 4)}`;
  const labelEvery = Math.max(1, Math.ceil(flows.length / Math.max(2, Math.floor(w / 56))));
  const hf = hover !== null ? flows[hover] : null;
  return (
    <div>
      <ul className="anahtar yatay" aria-hidden="true">
        <li><span className="renk" style={{ background: INFLOW }} />Giriş (birime çevrilen)</li>
        <li><span className="renk" style={{ background: OUTFLOW }} />Çıkış (üyeye itfa)</li>
      </ul>
      <div ref={ref} className="grafik" data-testid={testId}>
        <svg width={width} height={height} role="img" aria-label="Aylık para girişi ve çıkışı">
          {ticks.map((t) => (
            <g key={t}>
              <line x1={m.left} x2={m.left + w} y1={y(t)} y2={y(t)} stroke={t === 0 ? "#c2c2c2" : "#e7e7e7"} />
              <text x={m.left - 8} y={y(t)} dy="0.32em" textAnchor="end" className="eksen">{axisLabel(t)}</text>
            </g>
          ))}
          {flows.map((f, i) => {
            const cx = m.left + band * i + band / 2;
            return (
              <g key={f.month} opacity={hover !== null && hover !== i ? 0.45 : 1}>
                {bar(cx - barW - 1, f.inflow, INFLOW, "g")}
                {bar(cx + 1, f.outflow, OUTFLOW, "c")}
                {(i % labelEvery === 0 || i === flows.length - 1) && (
                  <text x={cx} y={height - 8} textAnchor="middle" className="eksen">{shortMonth(f)}</text>
                )}
                <rect x={m.left + band * i} y={m.top} width={band} height={h} fill="transparent" onPointerEnter={() => setHover(i)} onPointerLeave={() => setHover(null)} />
              </g>
            );
          })}
        </svg>
        {hf && (
          <Tooltip x={m.left + band * hover! + band / 2} y={y(Math.max(hf.inflow, hf.outflow)) - 10} width={width}>
            <span className="ipucu-baslik">{hf.monthLabel}</span>
            <span><i className="renk" style={{ background: INFLOW }} />Giriş <strong>{hf.inflowLabel} TL</strong></span>
            <span><i className="renk" style={{ background: OUTFLOW }} />Çıkış <strong>{hf.outflowLabel} TL</strong></span>
          </Tooltip>
        )}
      </div>
    </div>
  );
}
