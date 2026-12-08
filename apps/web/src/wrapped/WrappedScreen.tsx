/**
 * «Світловий рік» (svitlo4u.info/<building>/wrapped): a building's last 365 days told as a story,
 * slide after slide — tap right for the next, left for the one before, hold to pause. The last one
 * is the share picture, to send to neighbours and friends. Some slides ask first: the reader guesses
 * a number of the year before it is told, or votes with the neighbours; the answer shows how
 * everyone answered. #/render/wrapped/<building>/<format> is the share picture alone, for the
 * core's headless browser.
 */
import "./wrapped.css";
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type LightYear,
  type Site,
  type WrappedFormat,
  type WrappedQuestion,
  type WrappedVotes,
} from "../api.ts";
import { inMiniApp, openTelegramLink, shareToStory } from "../telegram.ts";
import { Icon } from "../ui.tsx";
import { ShareCard } from "./ShareCard.tsx";
import { fetchPicture, shareYear } from "./share.ts";
import { type Quiz, type Slide, shareText, story, type Visual } from "./story.ts";
import {
  Calendar,
  Candle,
  Clock,
  CountUp,
  Early,
  Heart,
  Months,
  Ring,
  Stopwatch,
  Streak,
  Switch,
  Week,
  Windows,
} from "./visuals.tsx";

type Loaded = { site: Site; year: LightYear | null; votes: WrappedVotes };

function useYear(siteId: string): { data: Loaded | null; failed: boolean } {
  const [data, setData] = useState<Loaded | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const ctrl = new AbortController();
    Promise.all([api.site(siteId, ctrl.signal), api.wrapped(siteId, ctrl.signal)])
      .then(([site, wrapped]) => setData({ site, year: wrapped.year, votes: wrapped.votes }))
      .catch((e: unknown) => {
        if (ctrl.signal.aborted) return;
        console.error(e);
        setFailed(true);
      });
    return () => ctrl.abort();
  }, [siteId]);
  return { data, failed };
}

/** Back to the building: where the reader came from, else its page. */
function leave(siteId: string): void {
  if (document.referrer.startsWith(location.origin) && history.length > 1) history.back();
  else location.assign(`/${siteId}`);
}

export default function WrappedScreen({ siteId }: { siteId: string }) {
  const { data, failed } = useYear(siteId);
  const close = useCallback(() => leave(siteId), [siteId]);

  useEffect(() => {
    document.title = data ? `Світловий рік · ${data.site.name}` : "Світловий рік";
  }, [data]);

  if (failed || (data && !data.year)) {
    return (
      <div className="wr" data-mood="night">
        <Sky />
        <div className="wr-top">
          <div className="wr-tools">
            <span className="wr-brand">Світло4U</span>
            <button type="button" className="wr-tool" aria-label="Закрити" onClick={close}>
              <Icon name="close" />
            </button>
          </div>
        </div>
        <main className="wr-slide">
          <div className="wr-content">
            <p className="wr-kicker">Світловий рік</p>
            <h1 className="wr-title">
              {failed ? "Не вдалося завантажити" : "Світловий рік ще попереду"}
            </h1>
            <p className="wr-text">
              {failed
                ? "Перевірте з'єднання й спробуйте ще раз."
                : "Він з'явиться, коли за світлом цього будинку стежитимемо хоча б 60 днів."}
            </p>
          </div>
        </main>
      </div>
    );
  }
  if (!data?.year) {
    return (
      <div className="wr" data-mood="night" aria-busy="true">
        <Sky />
        <div className="wr-loading" role="status">
          <span className="sr-only">Завантаження</span>
          <i className="wr-loading-dot" />
        </div>
      </div>
    );
  }
  return <Story site={data.site} year={data.year} votes={data.votes} onClose={close} />;
}

function Sky() {
  return (
    <div className="wr-sky" aria-hidden="true">
      <i data-mood="warm" />
      <i data-mood="cool" />
      <i data-mood="night" />
      <i data-mood="dawn" />
    </div>
  );
}

/** Specks of warm light drifting up. */
function Dust() {
  const specks = useMemo(
    () =>
      Array.from({ length: 14 }, (_, i) => ({
        x: `${((i * 37) % 100) + 0.5}%`,
        t: `${9 + ((i * 7) % 8)}s`,
        d: `${-((i * 13) % 11)}s`,
        s: `${2 + (i % 3)}px`,
      })),
    [],
  );
  return (
    <div className="wr-dust" aria-hidden="true">
      {specks.map((s, i) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: specks are positional
          key={i}
          className="wr-speck"
          style={{ "--x": s.x, "--t": s.t, "--d": s.d, "--s": s.s } as CSSProperties}
        />
      ))}
    </div>
  );
}

function PauseIcon({ paused }: { paused: boolean }) {
  return (
    <svg width={18} height={18} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      {paused ? (
        <path d="M8 5.5v13a1 1 0 0 0 1.5.86l11-6.5a1 1 0 0 0 0-1.72l-11-6.5A1 1 0 0 0 8 5.5z" />
      ) : (
        <>
          <rect x="6" y="5" width="4" height="14" rx="1.5" />
          <rect x="14" y="5" width="4" height="14" rx="1.5" />
        </>
      )}
    </svg>
  );
}

type Answers = Partial<Record<WrappedQuestion, string>>;
const answersKey = (siteId: string) => `svitlo4u.wrapped.${siteId}`;

/** What this browser answered before: a question is asked once. */
function loadAnswers(siteId: string): Answers {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(answersKey(siteId)) ?? "{}");
    return saved && typeof saved === "object" ? (saved as Answers) : {};
  } catch {
    return {};
  }
}

function saveAnswers(siteId: string, answers: Answers): void {
  try {
    localStorage.setItem(answersKey(siteId), JSON.stringify(answers));
  } catch {
    // storage blocked: the answers live as long as the page
  }
}

/** The random id this browser answers under: nothing else about the person goes with a vote. */
function voterId(): string {
  try {
    let id = localStorage.getItem("svitlo4u.voter");
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem("svitlo4u.voter", id);
    }
    return id;
  } catch {
    return crypto.randomUUID();
  }
}

function Story({
  site,
  year,
  votes,
  onClose,
}: {
  site: Site;
  year: LightYear;
  votes: WrappedVotes;
  onClose: () => void;
}) {
  const slides = useMemo(() => story({ name: site.name, tz: site.tz, year }), [site, year]);
  const [index, setIndex] = useState(0);
  const [answers, setAnswers] = useState<Answers>(() => loadAnswers(site.id));
  const [tallies, setTallies] = useState<WrappedVotes>(votes);
  const [paused, setPaused] = useState(false);
  const [held, setHeld] = useState(false);
  const [hidden, setHidden] = useState(() => document.hidden);
  const holdTimer = useRef<number | null>(null);
  const wasHold = useRef(false);
  const slide = slides[index] as Slide;
  const last = index === slides.length - 1;
  const stopped = paused || held || hidden;
  const quiz = slide.visual.kind === "quiz" ? slide.visual : null;
  /** A question waits for its answer before the story goes on. */
  const waiting = quiz !== null && answers[quiz.question] === undefined;

  const answer = (question: WrappedQuestion, choice: string) => {
    const next = { ...answers, [question]: choice };
    setAnswers(next);
    saveAnswers(site.id, next);
    // Counted here at once; the core's count replaces it when it answers.
    setTallies((t) => ({
      ...t,
      [question]: { ...t[question], [choice]: (t[question][choice] ?? 0) + 1 },
    }));
    api
      .vote(site.id, question, choice, voterId())
      .then((counted) => setTallies((t) => ({ ...t, [counted.question]: counted.votes })))
      .catch(() => {});
  };

  const go = useCallback(
    (step: number) => setIndex((i) => Math.min(slides.length - 1, Math.max(0, i + step))),
    [slides.length],
  );

  useEffect(() => {
    const onVisibility = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowRight") go(1);
      else if (e.key === "ArrowLeft") go(-1);
      else if (e.key === "Escape") onClose();
      else if (e.key === " " && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        setPaused((p) => !p);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go, onClose]);

  // Press and hold: the slide waits while the finger is down.
  const press = () => {
    wasHold.current = false;
    holdTimer.current = window.setTimeout(() => {
      wasHold.current = true;
      setHeld(true);
    }, 220);
  };
  const release = () => {
    if (holdTimer.current !== null) window.clearTimeout(holdTimer.current);
    holdTimer.current = null;
    setHeld(false);
  };
  const tap = (step: number) => () => {
    if (wasHold.current) {
      wasHold.current = false;
      return;
    }
    go(step);
  };
  const holdHandlers = {
    onPointerDown: press,
    onPointerUp: release,
    onPointerLeave: release,
    onPointerCancel: release,
  };

  return (
    <div className="wr" data-mood={slide.mood}>
      <Sky />
      <Dust />
      <div className="wr-top">
        <div className="wr-bars" aria-hidden="true">
          {slides.map((s, i) => (
            <span key={s.id} className="wr-bar">
              <i
                className="wr-bar-fill"
                key={i === index ? `now-${index}-${waiting}` : s.id}
                data-state={i < index ? "done" : i === index ? (waiting ? "wait" : "now") : "next"}
                style={{
                  animationDuration: `${s.ms}ms`,
                  animationPlayState: stopped ? "paused" : "running",
                }}
                onAnimationEnd={i === index && !last && !waiting ? () => go(1) : undefined}
              />
            </span>
          ))}
        </div>
        <div className="wr-tools">
          <span className="wr-brand">Світло4U · {site.name}</span>
          {!last && (
            <button
              type="button"
              className="wr-tool"
              aria-label={paused ? "Продовжити" : "Пауза"}
              aria-pressed={paused}
              onClick={() => setPaused((p) => !p)}
            >
              <PauseIcon paused={paused} />
            </button>
          )}
          <button type="button" className="wr-tool" aria-label="Закрити" onClick={onClose}>
            <Icon name="close" />
          </button>
        </div>
      </div>
      <div className="wr-taps">
        <button
          type="button"
          className="wr-tap wr-tap-prev"
          aria-label="Попередній слайд"
          disabled={index === 0}
          onClick={tap(-1)}
          {...holdHandlers}
        />
        <button
          type="button"
          className="wr-tap wr-tap-next"
          aria-label="Наступний слайд"
          disabled={last}
          onClick={tap(1)}
          {...holdHandlers}
        />
      </div>
      <main
        key={slide.id}
        className="wr-slide"
        aria-roledescription="слайд"
        aria-label={`${index + 1} з ${slides.length}`}
        aria-live="polite"
      >
        {quiz ? (
          <QuizView
            slide={slide}
            quiz={quiz}
            answer={answers[quiz.question]}
            votes={tallies[quiz.question]}
            onAnswer={(choice) => answer(quiz.question, choice)}
          />
        ) : slide.visual.kind === "card" ? (
          <Final slide={slide} site={site} year={year} onRestart={() => setIndex(0)} />
        ) : (
          <SlideView slide={slide} />
        )}
      </main>
    </div>
  );
}

const delay = (seconds: number) => ({ "--d": seconds }) as CSSProperties;

/** Fewer answers than this: no shares yet, they would say little. */
const SHOWN_FROM = 5;

/** A question: the options, then whether the guess was right and how everyone answered. */
function QuizView({
  slide,
  quiz,
  answer,
  votes,
  onAnswer,
}: {
  slide: Slide;
  quiz: Quiz;
  answer: string | undefined;
  votes: Record<string, number>;
  onAnswer: (choice: string) => void;
}) {
  const answered = answer !== undefined;
  const counts = quiz.options.map((option) => votes[option.key] ?? 0);
  const total = counts.reduce((sum, n) => sum + n, 0);
  const shown = answered && total >= SHOWN_FROM;
  const guessedRight = quiz.options.some((option) => option.key === answer && option.right);
  const verdict = quiz.poll
    ? shown
      ? quiz.right
      : "Дякуємо за голос! Ви серед перших, хто відповів."
    : `${guessedRight ? quiz.right : quiz.wrong}${shown ? "" : " Ви серед перших, хто відповів."}`;
  return (
    <div className="wr-content" data-kind="quiz">
      <p className="wr-kicker rise" style={delay(0.1)}>
        {slide.kicker}
      </p>
      <h1 className="wr-title rise" style={delay(0.25)}>
        {slide.title}
      </h1>
      <fieldset className="wr-quiz rise" style={delay(0.5)} data-answered={answered || undefined}>
        <legend className="sr-only">{slide.title}</legend>
        {quiz.options.map((option, i) => {
          const state = !answered
            ? "open"
            : option.right && !quiz.poll
              ? "right"
              : option.key === answer
                ? "picked"
                : "other";
          const share = total > 0 ? (counts[i] ?? 0) / total : 0;
          return (
            <button
              key={option.key}
              type="button"
              className="wr-option"
              data-state={state}
              disabled={answered}
              aria-pressed={option.key === answer}
              onClick={() => onAnswer(option.key)}
              style={{ "--share": shown ? share.toFixed(3) : 0 } as CSSProperties}
            >
              <span className="wr-option-fill" />
              <span className="wr-option-text">
                {option.label}
                {option.hint && <small className="wr-option-hint">{option.hint}</small>}
              </span>
              {option.key === answer && <span className="wr-option-mine">ваш вибір</span>}
              {state === "right" && <Icon name="check" size={18} />}
              {shown && <b className="wr-option-share">{Math.round(share * 100)}%</b>}
            </button>
          );
        })}
      </fieldset>
      {answered ? (
        <p className="wr-text wr-verdict" role="status">
          {verdict}
        </p>
      ) : (
        <p className="wr-joke rise" style={delay(0.9)}>
          {quiz.poll
            ? "Оберіть своє — і побачите, що обрали сусіди."
            : "Оберіть відповідь — і побачите, чи вгадали та що обрали сусіди."}
        </p>
      )}
    </div>
  );
}

function Big({ big }: { big: NonNullable<Slide["big"]> }) {
  return (
    <p className="wr-big">
      <CountUp value={big.value} />
      {big.unit && <small className="wr-unit">{big.unit}</small>}
    </p>
  );
}

function picture(visual: Visual, big: Slide["big"]) {
  switch (visual.kind) {
    case "windows":
      return <Windows />;
    case "ring":
      return <Ring share={visual.share}>{big && <Big big={big} />}</Ring>;
    case "calendar":
      return <Calendar from={visual.from} days={visual.days} />;
    case "months":
      return <Months bars={visual.bars} />;
    case "streak":
      return <Streak days={visual.days} />;
    case "switch":
      return <Switch />;
    case "stopwatch":
      return <Stopwatch ms={visual.ms} />;
    case "week":
      return <Week bars={visual.bars} />;
    case "clock":
      return <Clock on={visual.on} off={visual.off} />;
    case "candle":
      return <Candle />;
    case "early":
      return <Early earlyMs={visual.earlyMs} />;
    case "heart":
      return <Heart />;
    case "card":
    case "quiz":
    case "none":
      return null;
  }
}

function SlideView({ slide }: { slide: Slide }) {
  const inRing = slide.visual.kind === "ring";
  const drawn = picture(slide.visual, slide.big);
  return (
    <div className="wr-content" data-kind={slide.visual.kind}>
      <p className="wr-kicker rise" style={delay(0.1)}>
        {slide.kicker}
      </p>
      {drawn && (
        <div className="wr-visual rise" style={delay(0.2)}>
          {drawn}
        </div>
      )}
      {slide.big && !inRing && (
        <div className="rise" style={delay(0.45)}>
          <Big big={slide.big} />
        </div>
      )}
      <h1 className="wr-title rise" style={delay(0.7)}>
        {slide.title}
      </h1>
      {slide.text && (
        <p className="wr-text rise" style={delay(1.1)}>
          {slide.text}
        </p>
      )}
      {slide.joke && (
        <p className="wr-joke rise" style={delay(1.7)}>
          {slide.joke}
        </p>
      )}
    </div>
  );
}

/** The last slide: the share picture, and the ways to send it. */
function Final({
  slide,
  site,
  year,
  onRestart,
}: {
  slide: Slide;
  site: Site;
  year: LightYear;
  onRestart: () => void;
}) {
  const mini = inMiniApp();
  const page = new URL(api.wrappedPage(site.id), location.origin).href;
  const image = api.wrappedImage(site.id, "story");
  const name = `svitlovyi-rik-${site.id}.png`;
  const text = shareText(site.name, year);
  const [file, setFile] = useState<File | null>(null);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void fetchPicture(image, name).then((picture) => {
      if (alive) setFile(picture);
    });
    return () => {
      alive = false;
    };
  }, [image, name]);

  const share = async () => {
    if (mini) {
      openTelegramLink(
        `https://t.me/share/url?url=${encodeURIComponent(page)}&text=${encodeURIComponent(text)}`,
      );
      return;
    }
    const outcome = await shareYear({ url: page, text, file });
    setNote(
      outcome === "copied"
        ? "Посилання скопійовано: надішліть його кому завгодно"
        : outcome === "failed"
          ? "Не вдалося поділитися. Скопіюйте адресу сторінки"
          : null,
    );
  };

  return (
    <div className="wr-content wr-final">
      <p className="wr-kicker rise" style={delay(0.1)}>
        {slide.kicker}
      </p>
      <div className="wr-card-frame rise" style={delay(0.2)}>
        <ShareCard name={site.name} year={year} format="story" />
      </div>
      <div className="wr-actions rise" style={delay(0.5)}>
        <button type="button" className="button" data-kind="primary" onClick={share}>
          <Icon name="megaphone" size={16} />
          {mini ? "Надіслати в чат" : "Поділитися"}
        </button>
        {file && mini && (
          <button
            type="button"
            className="button"
            onClick={() =>
              shareToStory(new URL(image, location.origin).href, `Світловий рік ${site.name}`)
            }
          >
            У сторіз
          </button>
        )}
        {file && !mini && (
          <a className="button" href={image} download={name}>
            Зберегти картинку
          </a>
        )}
      </div>
      {note && (
        <p className="wr-note" role="status">
          {note}
        </p>
      )}
      <p className="wr-final-line rise" style={delay(0.8)}>
        {slide.title}
      </p>
      <div className="wr-actions rise" style={delay(1)}>
        <a className="button" data-kind="quiet" href="/#/add">
          <Icon name="search" size={16} />
          Знайти мій будинок
        </a>
        <button type="button" className="button" data-kind="quiet" onClick={onRestart}>
          <Icon name="refresh" size={16} />
          Ще раз
        </button>
      </div>
    </div>
  );
}

/** The share picture alone, for the core's headless browser: [data-ready] once it is drawn. */
export function RenderWrapped({ siteId, format }: { siteId: string; format: WrappedFormat }) {
  const { data, failed } = useYear(siteId);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    document.documentElement.dataset.render = "";
  }, []);

  useEffect(() => {
    if (!data && !failed) return;
    void document.fonts.ready.then(() =>
      requestAnimationFrame(() => root.current?.setAttribute("data-ready", "")),
    );
  }, [data, failed]);

  if (failed || !data?.year) return <div ref={root} data-render="" data-empty="" />;
  return (
    <div ref={root} className="wr-render" data-render="">
      <ShareCard name={data.site.name} year={data.year} format={format} />
    </div>
  );
}
