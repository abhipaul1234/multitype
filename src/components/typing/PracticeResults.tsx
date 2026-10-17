'use client';

/**
 * PracticeResults.tsx
 * Practice result screen: big WPM / accuracy on the left, a per-second graph on the right
 * (WPM, raw, burst, errors; hover for exact values), and a stats row underneath.
 * The chart is plain SVG, no chart library. Everything is derived from PracticeResultData.
 */

import { useMemo, useRef, useState } from 'react';
import { MdRestartAlt, MdTimer, MdMenuBook } from 'react-icons/md';
import type { PracticeResultData, SeriesPoint } from './practiceStats';

const W = 1000;
const H = 300;
const PAD = { l: 52, r: 52, t: 14, b: 30 };
const YELLOW = '#e2b714';
const RAW = 'rgba(226,183,20,0.55)';
const BURST = '#7c7e82';
const ERR = '#ca4754';

/** Smooth path through the points (Catmull-Rom converted to cubic Béziers). */
function smoothPath(pts: Array<[number, number]>): string {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M${pts[0][0]},${pts[0][1]}`;
  let d = `M${pts[0][0]},${pts[0][1]}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] ?? p2;
    const c1x = p1[0] + (p2[0] - p0[0]) / 6;
    const c1y = p1[1] + (p2[1] - p0[1]) / 6;
    const c2x = p2[0] - (p3[0] - p1[0]) / 6;
    const c2y = p2[1] - (p3[1] - p1[1]) / 6;
    d += ` C${c1x},${c1y} ${c2x},${c2y} ${p2[0]},${p2[1]}`;
  }
  return d;
}

function niceCeil(v: number, step: number): number {
  return Math.max(step, Math.ceil(v / step) * step);
}

function Chart({ series }: { series: SeriesPoint[] }) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [show, setShow] = useState({ raw: true, burst: true, errors: true });

  const geo = useMemo(() => {
    const maxSpeed = Math.max(1, ...series.flatMap((p) => [p.wpm, p.raw, p.burst]));
    const yMax = niceCeil(maxSpeed, maxSpeed > 100 ? 40 : 20);
    const maxErr = Math.max(0, ...series.map((p) => p.errors));
    const eMax = Math.max(1, maxErr);
    const innerW = W - PAD.l - PAD.r;
    const innerH = H - PAD.t - PAD.b;
    const tMax = Math.max(1, series[series.length - 1]?.t ?? 1);
    const tMin = series.length > 1 ? 1 : 0;
    const x = (t: number) => PAD.l + (tMax === tMin ? innerW / 2 : ((t - tMin) / (tMax - tMin)) * innerW);
    const y = (v: number) => PAD.t + innerH - (v / yMax) * innerH;
    const ye = (v: number) => PAD.t + innerH - (v / eMax) * innerH;
    return { yMax, eMax, innerW, innerH, tMax, tMin, x, y, ye };
  }, [series]);

  const { yMax, eMax, x, y, ye } = geo;
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(f * yMax));
  const eStep = eMax <= 4 ? 1 : Math.ceil(eMax / 4);
  const eTicks: number[] = [];
  for (let v = 0; v <= eMax; v += eStep) eTicks.push(v);
  const xEvery = Math.max(1, Math.ceil(series.length / 15));

  const line = (key: 'wpm' | 'raw' | 'burst') =>
    smoothPath(series.map((p) => [x(p.t), y(p[key])] as [number, number]));

  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const svg = svgRef.current;
    if (!svg || series.length === 0) return;
    const rect = svg.getBoundingClientRect();
    const vx = ((e.clientX - rect.left) / rect.width) * W;
    let best = 0;
    let bestD = Infinity;
    series.forEach((p, i) => {
      const dd = Math.abs(x(p.t) - vx);
      if (dd < bestD) {
        bestD = dd;
        best = i;
      }
    });
    setHover(best);
  };

  const hp = hover !== null ? series[hover] : null;
  const tipLeftPct = hp ? (x(hp.t) / W) * 100 : 0;
  const tipFlip = tipLeftPct > 62;

  const legend = (
    key: 'raw' | 'burst' | 'errors',
    label: string,
    swatch: React.ReactNode,
  ) => (
    <button
      type="button"
      onClick={() => setShow((s) => ({ ...s, [key]: !s[key] }))}
      aria-pressed={show[key]}
      className="flex items-center gap-1.5 text-[11px] transition-opacity hover:text-white"
      style={{ color: '#9a9b9e', opacity: show[key] ? 1 : 0.4 }}
    >
      {swatch}
      {label}
    </button>
  );

  return (
    <div className="relative w-full select-none">
      <svg
        ref={svgRef}
        viewBox={`0 0 ${W} ${H}`}
        className="block w-full"
        onMouseMove={onMove}
        onMouseLeave={() => setHover(null)}
        role="img"
        aria-label="Typing speed per second"
      >
        {/* grid + left axis */}
        {yTicks.map((v) => (
          <g key={`y${v}`}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(v)} y2={y(v)} stroke="#4a4c50" strokeWidth="1" opacity="0.5" />
            <text x={PAD.l - 10} y={y(v) + 4} textAnchor="end" fontSize="13" fill="#7c7e82">{v}</text>
          </g>
        ))}
        {/* right axis (errors) */}
        {show.errors &&
          eTicks.map((v) => (
            <text key={`e${v}`} x={W - PAD.r + 10} y={ye(v) + 4} textAnchor="start" fontSize="13" fill="#7c7e82">{v}</text>
          ))}
        <text transform={`translate(14 ${H / 2}) rotate(-90)`} textAnchor="middle" fontSize="12" fill="#7c7e82">Words per Minute</text>
        {show.errors && (
          <text transform={`translate(${W - 12} ${H / 2}) rotate(90)`} textAnchor="middle" fontSize="12" fill="#7c7e82">Errors</text>
        )}
        {/* x axis */}
        {series.map((p, i) =>
          i % xEvery === 0 || i === series.length - 1 ? (
            <text key={`x${i}`} x={x(p.t)} y={H - 8} textAnchor="middle" fontSize="13" fill="#7c7e82">
              {Number.isInteger(p.t) ? p.t : p.t.toFixed(1)}
            </text>
          ) : null,
        )}

        {/* hover guide */}
        {hp && <line x1={x(hp.t)} x2={x(hp.t)} y1={PAD.t} y2={H - PAD.b} stroke="#7c7e82" strokeWidth="1" strokeDasharray="3 3" />}

        {/* lines */}
        {show.burst && <path d={line('burst')} fill="none" stroke={BURST} strokeWidth="2.5" strokeLinecap="round" />}
        {show.raw && <path d={line('raw')} fill="none" stroke={RAW} strokeWidth="2" strokeDasharray="6 5" strokeLinecap="round" />}
        <path d={line('wpm')} fill="none" stroke={YELLOW} strokeWidth="3" strokeLinecap="round" />
        {series.map((p, i) => (
          <circle key={`d${i}`} cx={x(p.t)} cy={y(p.wpm)} r={hover === i ? 5 : 3} fill={YELLOW} />
        ))}

        {/* error markers */}
        {show.errors &&
          series.map((p, i) =>
            p.errors > 0 ? (
              <g key={`m${i}`} transform={`translate(${x(p.t)} ${ye(p.errors)})`} stroke={ERR} strokeWidth="2.2" strokeLinecap="round">
                <line x1="-4" y1="-4" x2="4" y2="4" />
                <line x1="-4" y1="4" x2="4" y2="-4" />
              </g>
            ) : null,
          )}
      </svg>

      {/* tooltip */}
      {hp && (
        <div
          className="pointer-events-none absolute top-2 z-10 rounded-md px-3 py-2 text-xs shadow-lg"
          style={{
            left: `${tipLeftPct}%`,
            transform: `translateX(${tipFlip ? 'calc(-100% - 12px)' : '12px'})`,
            background: '#1b1c1e',
            border: '1px solid #3b3d41',
            color: '#d1d0c5',
            minWidth: 110,
          }}
        >
          <div className="mb-1 font-bold">{Number.isInteger(hp.t) ? hp.t : hp.t.toFixed(1)}</div>
          <Row color={ERR} square label="errors" value={String(hp.errors)} />
          <Row color={YELLOW} square label="wpm" value={String(Math.round(hp.wpm))} />
          <Row color="#f0d77a" square label="raw" value={String(Math.round(hp.raw))} />
          <Row color={BURST} square label="burst" value={String(Math.round(hp.burst))} />
        </div>
      )}

      {/* legend */}
      <div className="mt-1 flex items-center justify-end gap-4 pr-1">
        {legend('raw', 'raw', <span style={{ width: 16, borderTop: `2px dashed ${RAW}` }} />)}
        {legend('burst', 'burst', <span style={{ width: 16, borderTop: `2.5px solid ${BURST}` }} />)}
        {legend('errors', 'errors', <span style={{ color: ERR, fontWeight: 900, lineHeight: 1 }}>×</span>)}
      </div>
    </div>
  );
}

function Row({ color, label, value, square }: { color: string; label: string; value: string; square?: boolean }) {
  return (
    <div className="flex items-center gap-2 leading-5">
      {square && <span className="inline-block h-3 w-3 rounded-[3px]" style={{ background: color }} />}
      <span>{label}:</span>
      <span className="font-semibold">{value}</span>
    </div>
  );
}

function Stat({ label, value, sub, title }: { label: string; value: string; sub?: string; title?: string }) {
  return (
    <div className="flex flex-col" title={title}>
      <span className="text-sm" style={{ color: '#646669' }}>{label}</span>
      <span className="whitespace-nowrap text-2xl font-bold leading-tight tabular-nums lg:text-3xl" style={{ color: YELLOW }}>{value}</span>
      {sub && <span className="text-xs" style={{ color: YELLOW, opacity: 0.8 }}>{sub}</span>}
    </div>
  );
}

interface Props {
  result: PracticeResultData;
  timed: boolean;
  onNewTest: () => void;
  onSwitchMode: () => void;
}

export default function PracticeResults({ result, timed, onNewTest, onSwitchMode }: Props) {
  const r = result;
  return (
    <div className="flex flex-col gap-6">
      <div className="grid grid-cols-1 gap-6 md:grid-cols-[130px_1fr]">
        <div className="flex gap-8 md:flex-col md:gap-4">
          <div title={r.exact ? `${r.exact.wpm.toFixed(2)} wpm` : undefined}>
            <div className="text-2xl" style={{ color: '#646669' }}>wpm</div>
            <div className="text-6xl font-bold leading-none tabular-nums md:text-7xl" style={{ color: YELLOW }}>{r.wpm}</div>
          </div>
          <div
            title={
              r.exact && r.keystrokes
                ? `${r.exact.acc.toFixed(2)}%
${r.keystrokes.correct} correct
${r.keystrokes.incorrect} incorrect`
                : undefined
            }
          >
            <div className="text-2xl" style={{ color: '#646669' }}>acc</div>
            <div className="text-6xl font-bold leading-none tabular-nums md:text-7xl" style={{ color: YELLOW }}>{r.accuracy}%</div>
          </div>
        </div>
        <Chart series={r.series} />
      </div>

      <div className="flex flex-wrap gap-x-12 gap-y-4">
        <Stat label="test type" value={r.testType} sub={r.testDetail} />
        <Stat label="raw" value={String(r.raw)} title={r.exact ? `${r.exact.raw.toFixed(2)} wpm` : undefined} />
        <div title={r.extra !== undefined ? 'correct / incorrect / extra / missed' : 'correct / incorrect'}>
          <Stat
            label="characters"
            value={r.extra !== undefined ? `${r.correct}/${r.incorrect}/${r.extra}/${r.missed ?? 0}` : `${r.correct}/${r.incorrect}`}
          />
        </div>
        <Stat
          label="consistency"
          value={`${r.consistency}%`}
          title={r.exact ? `${r.exact.consistency}% (${r.exact.keyConsistency}% key)` : undefined}
        />
        <Stat
          label="time"
          value={`${Math.round(r.time)}s`}
          sub={r.afkPercent ? `${r.afkPercent}% afk` : undefined}
          title={r.exact ? `${r.exact.time}s` : undefined}
        />
      </div>

      <div className="mt-1 flex justify-center gap-3">
        <button
          id="btn-try-again"
          onClick={onNewTest}
          className="flex items-center gap-2 rounded-xl px-5 py-2.5 text-sm font-bold transition-all hover:scale-[1.03] active:scale-[0.97]"
          style={{ background: YELLOW, color: '#323437' }}
        >
          <MdRestartAlt size={17} />
          New Test
        </button>
        <button
          id="btn-switch-mode"
          onClick={onSwitchMode}
          className="flex items-center gap-2 rounded-xl px-5 py-2.5 text-sm font-semibold text-white/70 transition-all hover:text-white"
          style={{ background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.1)' }}
        >
          {timed ? <MdMenuBook size={16} /> : <MdTimer size={16} />}
          {timed ? 'Try Passage' : 'Try Timed'}
        </button>
      </div>
    </div>
  );
}
