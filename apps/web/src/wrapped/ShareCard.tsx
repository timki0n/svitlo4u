/**
 * The share picture of «Світловий рік»: the year in a few lines and the address, for a story (9:16)
 * or a link preview (1200×630). The last slide shows it; the core screenshots it (#/render/wrapped).
 */
import type { LightYear, WrappedFormat } from "../api.ts";
import { cardLines, percent, period } from "./story.ts";
import { Calendar } from "./visuals.tsx";

/** The site's icon (public/icon.svg), inline: drawn at once in a screenshot. */
function BrandMark() {
  return (
    <svg className="wr-card-mark" viewBox="0 0 120 120" aria-hidden="true">
      <defs>
        <radialGradient id="wr-mark" cx="0.38" cy="0.32" r="0.85">
          <stop offset="0" stopColor="#ffd59a" />
          <stop offset="0.6" stopColor="#ff9a3d" />
          <stop offset="1" stopColor="#ff7a14" />
        </radialGradient>
      </defs>
      <rect width="120" height="120" rx="28" fill="#1f2024" />
      <path
        d="M23 57 L60 27 L97 57"
        fill="none"
        stroke="#f2efea"
        strokeWidth="10"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect x="41" y="57" width="38" height="38" rx="8" fill="url(#wr-mark)" />
    </svg>
  );
}

export function ShareCard({
  name,
  year,
  format,
}: {
  name: string;
  year: LightYear;
  format: WrappedFormat;
}) {
  const lines = cardLines(year);
  return (
    <div className="wr-card" data-format={format}>
      <div className="wr-card-glow" />
      <header className="wr-card-head">
        <BrandMark />
        <span className="wr-card-brand">Світло4U</span>
        <span className="wr-card-name">{name}</span>
      </header>
      <div className="wr-card-main">
        <div className="wr-card-top">
          <p className="wr-card-kicker">Світловий рік</p>
          <p className="wr-card-period">{period(year)}</p>
          <p className="wr-card-big">
            <b className="wr-card-percent">{percent(year.onShare)}%</b>
            <span className="wr-card-sub">часу зі світлом</span>
          </p>
        </div>
        <div className="wr-card-facts">
          <ul className="wr-card-lines">
            {lines.map((line) => (
              <li key={line} className="wr-card-line">
                {line}
              </li>
            ))}
          </ul>
        </div>
      </div>
      {format === "story" && <Calendar from={year.from} days={year.dayLight} still />}
      <footer className="wr-card-foot">
        <span className="wr-card-ask">Дізнайтеся, як справи зі світлом у вашому будинку</span>
        <b className="wr-card-url">svitlo4u.info</b>
      </footer>
    </div>
  );
}
