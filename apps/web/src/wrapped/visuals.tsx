/**
 * What the slides of «Світловий рік» draw. Every picture plays once when its slide appears (CSS
 * animations from the start); with reduced motion it shows its end at once (wrapped.css).
 */
import { type CSSProperties, type ReactNode, useEffect, useState } from "react";
import { addDays } from "../format.ts";
import { MONTHS_SHORT, num } from "./story.ts";

type Vars = CSSProperties & Record<`--${string}`, string | number>;

/** Steady pseudo-random 0…1 for the n-th thing: the same picture every time. */
function noise(n: number): number {
  const x = Math.sin(n * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

export function reducedMotion(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** A number that counts up from zero once it appears. */
export function CountUp({
  value,
  ms = 1400,
  delay = 250,
  format = num,
}: {
  value: number;
  ms?: number;
  delay?: number;
  format?: (n: number) => string;
}) {
  const [shown, setShown] = useState(() => (reducedMotion() ? value : 0));
  useEffect(() => {
    if (reducedMotion()) {
      setShown(value);
      return;
    }
    let frame = 0;
    const begin = performance.now() + delay;
    const step = (now: number) => {
      const t = Math.min(1, Math.max(0, (now - begin) / ms));
      const eased = 1 - (1 - t) ** 3;
      setShown(Math.round(value * eased));
      if (t < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [value, ms, delay]);
  return <>{format(shown)}</>;
}

/** The intro: a tower at night, its windows lighting up one by one. */
export function Windows() {
  const cols = 6;
  const rows = 9;
  const cells = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const n = r * cols + c;
      const lit = noise(n) > 0.16;
      cells.push(
        <rect
          key={n}
          className={lit ? "wr-win wr-win-lit" : "wr-win"}
          x={34 + c * 26}
          y={52 + r * 27}
          width={16}
          height={18}
          rx={3}
          style={{ "--d": `${(0.3 + noise(n + 101) * 2.4).toFixed(2)}s` } as Vars}
        />,
      );
    }
  }
  return (
    <svg className="wr-windows" viewBox="0 0 220 320" aria-hidden="true">
      <defs>
        <linearGradient id="wr-tower" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#2c2e34" />
          <stop offset="1" stopColor="#202227" />
        </linearGradient>
      </defs>
      <rect x="22" y="36" width="176" height="284" rx="8" fill="url(#wr-tower)" />
      <rect x="16" y="28" width="188" height="10" rx="4" fill="#303238" />
      {cells}
    </svg>
  );
}

/** The share of the year with light, as a ring that fills. */
export function Ring({ share, children }: { share: number; children: ReactNode }) {
  const r = 84;
  const length = 2 * Math.PI * r;
  return (
    <div className="wr-ring">
      <svg viewBox="0 0 200 200" aria-hidden="true">
        <defs>
          <linearGradient id="wr-ring-g" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#ffd59a" />
            <stop offset="0.55" stopColor="#ff9a3d" />
            <stop offset="1" stopColor="#ff7a14" />
          </linearGradient>
        </defs>
        <circle className="wr-ring-track" cx="100" cy="100" r={r} />
        <circle
          className="wr-ring-fill"
          cx="100"
          cy="100"
          r={r}
          transform="rotate(-90 100 100)"
          style={
            {
              strokeDasharray: length,
              "--len": length,
              "--rest": length * (1 - share),
            } as Vars
          }
        />
      </svg>
      <div className="wr-ring-in">{children}</div>
    </div>
  );
}

function level(share: number): number {
  if (share >= 1) return 4;
  if (share >= 0.9) return 3;
  if (share >= 0.75) return 2;
  if (share >= 0.5) return 1;
  return 0;
}

/** The year as a calendar: a row per month, a cell per day, the warmer the more light. */
export function Calendar({
  from,
  days,
  still = false,
}: {
  from: string;
  days: readonly number[];
  /** The share picture: no animation. */
  still?: boolean;
}) {
  const rows: { key: string; cells: { day: number; share: number; i: number }[] }[] = [];
  days.forEach((share, i) => {
    const date = addDays(from, i);
    const key = date.slice(0, 7);
    let row = rows.at(-1);
    if (!row || row.key !== key) {
      row = { key, cells: [] };
      rows.push(row);
    }
    row.cells.push({ day: Number(date.slice(8, 10)), share, i });
  });
  return (
    <div className={still ? "wr-cal wr-cal-still" : "wr-cal"} aria-hidden="true">
      {rows.map((row) => (
        <div key={row.key} className="wr-cal-row">
          <span className="wr-cal-m">{MONTHS_SHORT[Number(row.key.slice(5, 7)) - 1]}</span>
          <div className="wr-cal-days">
            {row.cells.map((cell) => (
              <i
                key={cell.i}
                className="wr-cell"
                data-l={level(cell.share)}
                style={{ gridColumn: cell.day, "--i": cell.i } as Vars}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/** Months as columns of light; the brightest one glows. */
export function Months({
  bars,
}: {
  bars: { key: string; label: string; share: number; best: boolean }[];
}) {
  return (
    <div className="wr-months" aria-hidden="true">
      {bars.map((bar, i) => (
        <div
          key={bar.key}
          className="wr-mbar"
          data-best={bar.best || undefined}
          style={{ "--h": bar.share.toFixed(3), "--i": i } as Vars}
        >
          <i className="wr-mbar-fill" />
          <span className="wr-mbar-label">{bar.label}</span>
        </div>
      ))}
    </div>
  );
}

/** Days of the longest stretch with light, lighting one after another. */
export function Streak({ days }: { days: number }) {
  const shown = Math.min(days, 60);
  return (
    <div className="wr-streak" aria-hidden="true">
      {Array.from({ length: shown }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: dots are positional
        <i key={i} className="wr-dot" style={{ "--i": i } as Vars} />
      ))}
    </div>
  );
}

/** A switch that flips back on, the bulb above it lighting up. */
export function Switch() {
  return (
    <svg className="wr-switch" viewBox="0 0 200 220" aria-hidden="true">
      <defs>
        <radialGradient id="wr-bulb" cx="0.5" cy="0.45" r="0.6">
          <stop offset="0" stopColor="#ffe2b3" />
          <stop offset="0.5" stopColor="#ffae45" />
          <stop offset="1" stopColor="#ff7a14" />
        </radialGradient>
      </defs>
      <circle className="wr-bulb-halo" cx="100" cy="62" r="54" />
      <circle className="wr-bulb" cx="100" cy="62" r="30" />
      <rect x="88" y="90" width="24" height="16" rx="4" fill="#4a4c53" />
      <rect x="62" y="128" width="76" height="84" rx="18" fill="#2a2c31" stroke="#3a3c42" />
      <g className="wr-toggle">
        <rect x="78" y="140" width="44" height="60" rx="12" fill="#34363c" />
        <rect className="wr-toggle-knob" x="84" y="146" width="32" height="24" rx="8" />
      </g>
    </svg>
  );
}

/** A stopwatch that stops at the shortest outage. */
export function Stopwatch({ ms }: { ms: number }) {
  const seconds = Math.max(1, Math.round(ms / 1000));
  const turn = ((seconds % 60) / 60) * 360 || 360;
  const minutes = Math.floor(seconds / 60);
  return (
    <div className="wr-watch" aria-hidden="true">
      <svg viewBox="0 0 200 220" aria-hidden="true">
        <rect x="88" y="4" width="24" height="14" rx="4" fill="#3a3c42" />
        <circle cx="100" cy="122" r="86" fill="#26282d" stroke="#3a3c42" strokeWidth="3" />
        {Array.from({ length: 60 }, (_, i) => {
          const a = (i / 60) * Math.PI * 2;
          const long = i % 5 === 0;
          return (
            <line
              // biome-ignore lint/suspicious/noArrayIndexKey: ticks are positional
              key={i}
              x1={100 + Math.sin(a) * (long ? 68 : 74)}
              y1={122 - Math.cos(a) * (long ? 68 : 74)}
              x2={100 + Math.sin(a) * 79}
              y2={122 - Math.cos(a) * 79}
              stroke={long ? "#8a8d96" : "#4a4c53"}
              strokeWidth={long ? 3 : 1.5}
              strokeLinecap="round"
            />
          );
        })}
        <g className="wr-watch-hand" style={{ "--turn": `${turn}deg` } as Vars}>
          <line
            x1="100"
            y1="132"
            x2="100"
            y2="54"
            stroke="#ff9a3d"
            strokeWidth="4"
            strokeLinecap="round"
          />
        </g>
        <circle cx="100" cy="122" r="7" fill="#ff9a3d" />
      </svg>
      <b className="wr-watch-time">
        {minutes}:
        <CountUp
          value={seconds % 60}
          ms={1500}
          delay={200}
          format={(n) => String(n).padStart(2, "0")}
        />
      </b>
    </div>
  );
}

/** Hours without light on each weekday over the year; the lightest day glows. */
export function Week({ bars }: { bars: { label: string; hours: number; best: boolean }[] }) {
  const most = Math.max(1, ...bars.map((b) => b.hours));
  return (
    <div className="wr-week" aria-hidden="true">
      {bars.map((bar, i) => (
        <div
          key={bar.label}
          className="wr-wbar"
          data-best={bar.best || undefined}
          style={{ "--w": (bar.hours / most).toFixed(3), "--i": i } as Vars}
        >
          <span className="wr-wbar-day">{bar.label}</span>
          <i className="wr-wbar-fill" />
          <b className="wr-wbar-hours">{num(bar.hours)} год</b>
        </div>
      ))}
      <p className="wr-week-note">годин без світла за рік</p>
    </div>
  );
}

function arc(fromHour: number, toHour: number, r: number): string {
  const point = (h: number) => {
    const a = (h / 24) * Math.PI * 2;
    return [100 + Math.sin(a) * r, 100 - Math.cos(a) * r] as const;
  };
  const [x1, y1] = point(fromHour);
  const [x2, y2] = point(toHour);
  return `M${x1.toFixed(2)},${y1.toFixed(2)} A${r},${r} 0 0 1 ${x2.toFixed(2)},${y2.toFixed(2)}`;
}

/** A day of 24 hours: when the light came back (warm) and when it went (cool). */
export function Clock({ on, off }: { on: number; off: number | null }) {
  return (
    <svg className="wr-clock" viewBox="0 0 200 200" aria-hidden="true">
      <circle cx="100" cy="100" r="88" fill="#24262b" stroke="#34363c" strokeWidth="2" />
      {Array.from({ length: 24 }, (_, h) => {
        const a = (h / 24) * Math.PI * 2;
        const major = h % 6 === 0;
        return (
          <line
            // biome-ignore lint/suspicious/noArrayIndexKey: hours are positional
            key={h}
            x1={100 + Math.sin(a) * (major ? 64 : 68)}
            y1={100 - Math.cos(a) * (major ? 64 : 68)}
            x2={100 + Math.sin(a) * 74}
            y2={100 - Math.cos(a) * 74}
            stroke={major ? "#8a8d96" : "#4a4c53"}
            strokeWidth={major ? 3 : 2}
            strokeLinecap="round"
          />
        );
      })}
      {[0, 6, 12, 18].map((h) => {
        const a = (h / 24) * Math.PI * 2;
        return (
          <text
            key={h}
            x={100 + Math.sin(a) * 50}
            y={100 - Math.cos(a) * 50 + 4}
            textAnchor="middle"
            fill="#a3a5ad"
            fontSize="12"
            fontWeight="700"
          >
            {String(h).padStart(2, "0")}
          </text>
        );
      })}
      {off !== null && <path className="wr-arc wr-arc-off" d={arc(off, off + 2, 82)} />}
      <path className="wr-arc wr-arc-on" d={arc(on, on + 2, 82)} />
      <g className="wr-clock-hand" style={{ "--turn": `${((on + 1) / 24) * 360}deg` } as Vars}>
        <line
          x1="100"
          y1="100"
          x2="100"
          y2="34"
          stroke="#ff9a3d"
          strokeWidth="4"
          strokeLinecap="round"
        />
      </g>
      <circle cx="100" cy="100" r="6" fill="#ff9a3d" />
    </svg>
  );
}

/** The longest pause: a candle in the dark, then the dawn comes up. */
export function Candle() {
  return (
    <div className="wr-candle" aria-hidden="true">
      <div className="wr-dawn" />
      <div className="wr-flame">
        <i className="wr-flame-core" />
      </div>
      <div className="wr-wax" />
    </div>
  );
}

/** The light came back before the window's end: the plan, and the light cutting it short. */
export function Early({ earlyMs }: { earlyMs: number }) {
  const minutes = Math.max(1, Math.round(earlyMs / 60_000));
  const share = Math.min(0.6, Math.max(0.12, minutes / 240));
  return (
    <div className="wr-early" aria-hidden="true">
      <div className="wr-early-row">
        <span>графік</span>
        <i className="wr-early-plan" />
      </div>
      <div className="wr-early-row">
        <span>насправді</span>
        <i className="wr-early-fact" style={{ "--cut": share.toFixed(3) } as Vars} />
      </div>
      <b className="wr-early-gain" style={{ "--cut": share.toFixed(3) } as Vars}>
        −{minutes} хв
      </b>
    </div>
  );
}

/** The thanks to the energy workers: a warm heart, beating slowly. */
export function Heart() {
  return (
    <svg className="wr-heart" viewBox="0 0 200 190" aria-hidden="true">
      <defs>
        <radialGradient id="wr-heart-g" cx="0.4" cy="0.35" r="0.8">
          <stop offset="0" stopColor="#ffe2b3" />
          <stop offset="0.5" stopColor="#ff9a3d" />
          <stop offset="1" stopColor="#e8650f" />
        </radialGradient>
      </defs>
      <circle className="wr-heart-halo" cx="100" cy="95" r="88" />
      <path
        className="wr-heart-shape"
        d="M100 168 C100 168 22 120 22 68 C22 41 43 23 67 23 C84 23 96 33 100 45 C104 33 116 23 133 23 C157 23 178 41 178 68 C178 120 100 168 100 168 Z"
        fill="url(#wr-heart-g)"
      />
    </svg>
  );
}
