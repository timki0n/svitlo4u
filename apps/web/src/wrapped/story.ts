/**
 * «Світловий рік»: the year's numbers (API /wrapped) told as a story — its slides, their words and
 * what each one draws. Words only: every number comes from the core. Mostly light, a little dark,
 * and a joke where it fits.
 */
import type { LightYear, WrappedQuestion } from "../api.ts";
import { duration, zoned } from "../format.ts";

const HOUR = 3_600_000;
const DAY = 86_400_000;

const MONTHS = [
  "січень",
  "лютий",
  "березень",
  "квітень",
  "травень",
  "червень",
  "липень",
  "серпень",
  "вересень",
  "жовтень",
  "листопад",
  "грудень",
];
/** «10 квітня», «з березня» */
const MONTHS_OF = [
  "січня",
  "лютого",
  "березня",
  "квітня",
  "травня",
  "червня",
  "липня",
  "серпня",
  "вересня",
  "жовтня",
  "листопада",
  "грудня",
];
export const MONTHS_SHORT = [
  "січ",
  "лют",
  "бер",
  "кві",
  "тра",
  "чер",
  "лип",
  "сер",
  "вер",
  "жов",
  "лис",
  "гру",
];
const WEEKDAYS = ["понеділок", "вівторок", "середа", "четвер", "п'ятниця", "субота", "неділя"];
/** «у неділю» */
const WEEKDAYS_ON = ["понеділок", "вівторок", "середу", "четвер", "п'ятницю", "суботу", "неділю"];
export const WEEKDAYS_SHORT = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Нд"];

/** 1 день, 2 дні, 5 днів, 11 днів, 21 день */
export function plural(n: number, one: string, few: string, many: string): string {
  const tens = Math.abs(n) % 100;
  const last = tens % 10;
  if (tens >= 11 && tens <= 14) return many;
  if (last === 1) return one;
  if (last >= 2 && last <= 4) return few;
  return many;
}

const NUMBER = new Intl.NumberFormat("uk-UA");
/** 7 560 */
export const num = (n: number): string => NUMBER.format(n);

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** "2026-04-10" → «10 квітня», with the year «10 квітня 2026» */
export function dayMonth(date: string, withYear = false): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return `${d} ${MONTHS_OF[m - 1]}${withYear ? ` ${y}` : ""}`;
}

const monthIndex = (key: string) => Number(key.slice(5, 7)) - 1;
const monthName = (key: string) => MONTHS[monthIndex(key)] as string;
/** «21:00»; the end of a window that runs to midnight is «24:00». */
const clock = (hour: number) => `${String(hour === 24 ? 24 : hour % 24).padStart(2, "0")}:00`;
/** A share as whole percents, never rounded up to a 100 that was not. */
export const percent = (share: number): number => Math.floor(share * 100);

/** What a slide draws. */
export type Visual =
  | { kind: "windows" }
  | { kind: "ring"; share: number }
  | { kind: "calendar"; from: string; days: number[] }
  | { kind: "months"; bars: { key: string; label: string; share: number; best: boolean }[] }
  | { kind: "streak"; days: number }
  | { kind: "switch" }
  | { kind: "stopwatch"; ms: number }
  | { kind: "week"; bars: { label: string; hours: number; best: boolean }[] }
  | { kind: "clock"; on: number; off: number | null }
  | { kind: "candle" }
  | { kind: "early"; earlyMs: number }
  | { kind: "card" }
  /** Words alone. */
  | { kind: "none" }
  | { kind: "heart" }
  | Quiz;

/**
 * A question to the reader: a guess at the year's numbers before they are told (one option is
 * right), or a poll of the neighbours (none is). Answered, it shows how everyone answered.
 */
export type Quiz = {
  kind: "quiz";
  question: WrappedQuestion;
  poll: boolean;
  options: { key: string; label: string; hint?: string; right: boolean }[];
  /** What follows a right guess, and a wrong one (a poll: the thanks). */
  right: string;
  wrong: string;
};

export type Slide = {
  id: string;
  /** The small line above. */
  kicker: string;
  /** The number that counts up, and its unit. */
  big?: { value: number; unit?: string };
  title: string;
  text?: string;
  /** The playful line under it. */
  joke?: string;
  visual: Visual;
  /** The colour of the background. */
  mood: "warm" | "cool" | "night" | "dawn";
  /** How long it stays before the next one; 0: until the reader moves on. */
  ms: number;
};

export type StoryInput = { name: string; tz: string; year: LightYear };

/**
 * How long a slide stays: time to look at its picture (longer for a chart), then to read its words
 * at an easy pace, never under 9 s. A tap moves on sooner.
 */
const LOOK_MS = 4000;
const LOOK_CHART_MS = 5500;
const WORD_MS = 380;
const STAY_MIN_MS = 9000;
const CHARTS: readonly Visual["kind"][] = ["calendar", "months", "week", "clock"];

/** A question waits for its answer; then this long to see how everyone answered. */
export const ANSWERED_MS = 7000;

export function stay(slide: Omit<Slide, "ms">): number {
  if (slide.visual.kind === "card") return 0;
  if (slide.visual.kind === "quiz") return ANSWERED_MS;
  const words = [slide.title, slide.text, slide.joke]
    .join(" ")
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
  const look = CHARTS.includes(slide.visual.kind) ? LOOK_CHART_MS : LOOK_MS;
  return Math.max(STAY_MIN_MS, Math.round((look + words * WORD_MS) / 500) * 500);
}

/** «8 грудня 2025 — 7 грудня 2026» */
export function period(year: Pick<LightYear, "from" | "to">): string {
  return `${dayMonth(year.from, true)} — ${dayMonth(year.to, true)}`;
}

/** The brightest month in a few words: no outage at all, a few minutes of it, or its light. */
function brightest(best: LightYear["months"][number], long: boolean): string {
  const name = capital(monthName(best.key));
  const whole = long ? " за весь місяць" : "";
  if (best.offMs === 0) return `${name} — жодної хвилини без світла`;
  if (best.offMs < 60_000) return `${name} — менше хвилини без світла${whole}`;
  if (best.offMs < HOUR) return `${name} — лише ${duration(best.offMs)} без світла${whole}`;
  const tenths = Math.floor(best.onShare * 1000) / 10;
  const share = tenths >= 99 ? String(tenths).replace(".", ",") : String(Math.floor(tenths));
  return `${name}: ${share}% часу зі світлом`;
}

/** The share picture's lines: the best of the year, three at most. */
export function cardLines(year: LightYear): string[] {
  const lines: string[] = [];
  if (year.lightDays > 0)
    lines.push(
      `${year.lightDays} ${plural(year.lightDays, "день", "дні", "днів")} без жодного відключення`,
    );
  const streak = year.longestLight ? Math.floor(year.longestLight.ms / DAY) : 0;
  if (streak >= 3) lines.push(`${streak} ${plural(streak, "день", "дні", "днів")} світла поспіль`);
  if (year.brightestMonth) lines.push(brightest(year.brightestMonth, false));
  return lines.slice(0, 3);
}

/** What goes with the link when the year is shared. */
export function shareText(name: string, year: LightYear): string {
  const days = year.lightDays;
  return (
    `Світловий рік ${name}: ${percent(year.onShare)}% часу зі світлом` +
    (days > 0 ? `, ${days} ${plural(days, "день", "дні", "днів")} без жодного відключення.` : ".") +
    " Дізнайтеся, як справи зі світлом у вашому будинку."
  );
}

function returnLine(hour: number): string {
  if (hour <= 4) return "Поки всі спали.";
  if (hour <= 8) return "Якраз до ранкової кави.";
  if (hour <= 12) return "Якраз до обіду.";
  if (hour <= 16) return "Якраз до кінця робочого дня.";
  if (hour <= 19) return "Якраз до вечері.";
  return "Якраз до вечірнього серіалу.";
}

/**
 * Guess the share of light: the truth and two guesses near it. The truth is not always in the
 * middle; the answers are counted by how the guess stood to it (lower, right, higher).
 */
export function lightQuiz(year: LightYear): Quiz {
  const truth = percent(year.onShare);
  const schemes: [number, string][][] = [
    [
      [truth - 16, "lower2"],
      [truth - 8, "lower"],
      [truth, "right"],
    ],
    [
      [truth - 12, "lower"],
      [truth, "right"],
      [truth + 6, "higher"],
    ],
    [
      [truth, "right"],
      [truth + 5, "higher"],
      [truth + 11, "higher2"],
    ],
  ];
  const fits = (scheme: [number, string][]) =>
    scheme.every(([value, key]) => key === "right" || (value >= 1 && value <= 99));
  const scheme =
    [truth % 3, 1, 0, 2].map((i) => schemes[i] as [number, string][]).find(fits) ??
    (schemes[0] as [number, string][]);
  return {
    kind: "quiz",
    question: "light",
    poll: false,
    options: scheme.map(([value, key]) => ({ key, label: `${value}%`, right: key === "right" })),
    right: `Влучно! Світло було ${truth}% часу.`,
    wrong: `Майже! Насправді — ${truth}% часу зі світлом.`,
  };
}

/** A month counts among the year's months with at least this many days in it (as in the core). */
const WHOLE_MONTH_DAYS = 20;

/** Guess the brightest month: it and the next two brightest, in calendar order. */
export function monthQuiz(year: LightYear): Quiz | null {
  const best = year.brightestMonth;
  if (!best) return null;
  const others = year.months
    .filter((m) => m.days >= WHOLE_MONTH_DAYS && m.key !== best.key)
    .sort((a, b) => b.onShare - a.onShare)
    .slice(0, 2);
  if (others.length < 2) return null;
  const months = [best, ...others].sort((a, b) => a.key.localeCompare(b.key));
  const names = months.map((m) => capital(monthName(m.key)));
  return {
    kind: "quiz",
    question: "month",
    poll: false,
    options: months.map((m, i) => {
      const name = names[i] as string;
      return {
        key: m.key,
        // two Decembers of one year's story: with their years
        label: names.filter((n) => n === name).length > 1 ? `${name} ${m.key.slice(0, 4)}` : name,
        right: m.key === best.key,
      };
    }),
    right: `Влучно! ${brightest(best, true)}.`,
    wrong: `Не вгадали: найсвітлішим був ${monthName(best.key)}.`,
  };
}

const DAY_PARTS = [
  { key: "night", label: "Уночі", hint: "00–06", until: 6 },
  { key: "morning", label: "Уранці", hint: "06–12", until: 12 },
  { key: "day", label: "Удень", hint: "12–17", until: 17 },
  { key: "evening", label: "Увечері", hint: "17–24", until: 24 },
] as const;

/** Guess the time of day the light came back most often (the middle of its two-hour window). */
export function hourQuiz(year: LightYear): Quiz | null {
  const back = year.returnPeakHour;
  if (back === null) return null;
  const middle = (back + 1) % 24;
  const part = DAY_PARTS.find((p) => middle < p.until) ?? DAY_PARTS[3];
  const window = `між ${clock(back)} і ${clock(back + 2)}`;
  return {
    kind: "quiz",
    question: "hour",
    poll: false,
    options: DAY_PARTS.map((p) => ({
      key: p.key,
      label: p.label,
      hint: p.hint,
      right: p.key === part.key,
    })),
    right: `Влучно! Найчастіше — ${window}.`,
    wrong: `Насправді — ${part.label.toLowerCase()}, ${window}.`,
  };
}

/** The neighbours' poll: no right answer, only how everyone got through. */
export const RESCUE_POLL: Quiz = {
  kind: "quiz",
  question: "rescue",
  poll: true,
  options: [
    { key: "powerbank", label: "Павербанк", right: false },
    { key: "station", label: "Зарядна станція", right: false },
    { key: "candles", label: "Свічки й ліхтарик", right: false },
    { key: "cafe", label: "Кав'ярня з генератором", right: false },
  ],
  right: "Дякуємо! Ось як відповіли сусіди.",
  wrong: "Дякуємо! Ось як відповіли сусіди.",
};

export function story({ name, tz, year }: StoryInput): Slide[] {
  const slides: Omit<Slide, "ms">[] = [];
  const dateOf = (t: number) => zoned(t, tz).date;
  const guess = (id: string, title: string, quiz: Quiz | null) => {
    if (quiz) slides.push({ id, kicker: "Вгадайте", title, visual: quiz, mood: "cool" });
  };

  slides.push({
    id: "intro",
    kicker: name,
    title: "Світловий рік",
    text: period(year),
    joke: "Ні, це не одиниця відстані. Це рік нашого будинку — у світлі й цифрах.",
    visual: { kind: "windows" },
    mood: "night",
  });

  // Before any number: what these numbers are about.
  slides.push({
    id: "context",
    kicker: "Спершу головне",
    title: "Відключення — не досягнення і не привід для гордості",
    text: "Це наслідок російських атак на енергосистему. Цей рік ми прожили разом, тож просто подивімося, яким він був.",
    visual: { kind: "none" },
    mood: "night",
  });

  guess("quiz-light", "Скільки часу цього року будинок був зі світлом?", lightQuiz(year));

  const onHours = Math.floor(year.onMs / HOUR);
  const onDays = Math.floor(year.onMs / DAY);
  slides.push({
    id: "share",
    kicker: "Головне",
    big: { value: percent(year.onShare), unit: "%" },
    title: "часу будинок був зі світлом",
    text: `Це ${num(onHours)} ${plural(onHours, "година", "години", "годин")} світла — ${num(onDays)} ${plural(onDays, "повний день", "повні дні", "повних днів")}.`,
    joke: "Решту часу виручали павербанки, ліхтарики й настільні ігри.",
    visual: { kind: "ring", share: year.onShare },
    mood: "warm",
  });

  if (year.lightDays > 0) {
    const most = year.lightDays * 2 >= year.days;
    slides.push({
      id: "days",
      kicker: "Календар року",
      big: { value: year.lightDays },
      title: `${plural(year.lightDays, "день", "дні", "днів")} без жодного відключення`,
      text: most
        ? "Більше половини року світло навіть не думало зникати."
        : "Дні, коли про графік можна було забути.",
      joke: "Павербанк у ці дні просто лежав і ображався.",
      visual: { kind: "calendar", from: year.from, days: year.dayLight },
      mood: "warm",
    });
  }

  guess("quiz-month", "Який місяць був найсвітлішим?", monthQuiz(year));

  const best = year.brightestMonth;
  if (best) {
    const season = year.brightSeason;
    slides.push({
      id: "months",
      kicker: "Найсвітліший місяць",
      title: brightest(best, true),
      ...(season
        ? {
            text: `${season.months} ${plural(season.months, "місяць", "місяці", "місяців")} поспіль — з ${MONTHS_OF[monthIndex(season.from)]} по ${monthName(season.to)} — світла було понад 97%.`,
          }
        : {}),
      joke:
        best.offMs === 0
          ? "Ідеальний місяць: ліфт їздив, кава варилася, ліхтарик припадав пилом."
          : best.offMs < HOUR
            ? "Майже ідеальний місяць: ліфт їздив, кава варилася, ліхтарик припадав пилом."
            : "Найспокійніший місяць року: можна було забути, де лежить ліхтарик.",
      visual: {
        kind: "months",
        bars: year.months.map((m) => ({
          key: m.key,
          label: MONTHS_SHORT[monthIndex(m.key)] as string,
          share: m.onShare,
          best: m.key === best.key,
        })),
      },
      mood: "warm",
    });
  }

  const light = year.longestLight;
  const streak = light ? Math.floor(light.ms / DAY) : 0;
  if (light && streak >= 3) {
    const until = light.end >= year.range.end;
    slides.push({
      id: "streak",
      kicker: "Найдовша серія",
      big: { value: streak },
      title: `${plural(streak, "день", "дні", "днів")} поспіль зі світлом`,
      text: until
        ? `З ${dayMonth(dateOf(light.start))} — і досі без жодного відключення.`
        : `З ${dayMonth(dateOf(light.start))} по ${dayMonth(dateOf(light.end))} — найдовший світловий марафон року.`,
      joke: "Холодильник уперше за рік спокійно видихнув.",
      visual: { kind: "streak", days: streak },
      mood: "warm",
    });
  }

  if (year.returns > 0) {
    slides.push({
      id: "returns",
      kicker: "Повернення",
      big: { value: year.returns },
      title: `${plural(year.returns, "раз", "рази", "разів")} світло поверталося`,
      text:
        year.returns >= year.outages - 1
          ? "Скільки разів зникало — стільки й поверталося. Щоразу."
          : "Кожне відключення рано чи пізно закінчується.",
      joke: "Найнадійніший сюжет року: «…а потім світло дали».",
      visual: { kind: "switch" },
      mood: "warm",
    });
  }

  const shortest = year.shortestOutage;
  if (shortest && shortest.ms < 30 * 60_000) {
    const seconds = Math.max(1, Math.round(shortest.ms / 1000));
    const quick = year.quickOutages;
    slides.push({
      id: "quick",
      kicker: "Найкоротше відключення",
      title:
        seconds < 60
          ? `Лише ${seconds} ${plural(seconds, "секунда", "секунди", "секунд")}`
          : `Лише ${duration(shortest.ms)}`,
      ...(quick >= 2
        ? {
            text: `А ще ${num(quick)} ${plural(quick, "раз", "рази", "разів")} світло повернулося менш ніж за пів години — швидше, ніж вариться борщ.`,
          }
        : {}),
      joke: seconds < 60 ? "Ліхтарик навіть не встигли знайти." : "Ледь моргнуло — і знову світло.",
      visual: { kind: "stopwatch", ms: shortest.ms },
      mood: "cool",
    });
  }

  const quiet = year.quietestWeekday;
  const busy = year.busiestWeekday;
  if (quiet !== null && busy !== null && quiet !== busy) {
    const share = (i: number) => {
      const w = year.weekdays[i];
      return w && w.totalMs > 0 ? w.offMs / w.totalMs : 0;
    };
    const q = share(quiet);
    const b = share(busy);
    if (q <= b * 0.8) {
      const ratio = q > 0 ? b / q : Number.POSITIVE_INFINITY;
      slides.push({
        id: "weekday",
        kicker: "Тиждень",
        title: `${capital(WEEKDAYS[quiet] as string)} — найсвітліший день тижня`,
        text:
          q === 0
            ? `У ${WEEKDAYS_ON[quiet]} світло не зникало жодного разу.`
            : ratio >= 1.8
              ? `Без світла у ${WEEKDAYS_ON[quiet]} — удвічі менше часу, ніж у ${WEEKDAYS_ON[busy]}.`
              : `Без світла у ${WEEKDAYS_ON[quiet]} — помітно менше часу, ніж у ${WEEKDAYS_ON[busy]}.`,
        joke:
          quiet >= 5
            ? `У ${WEEKDAYS_ON[quiet]} мережа навантажена менше — і світла більше.`
            : `Схоже, ${WEEKDAYS[quiet]} — найщасливіший день цього будинку.`,
        visual: {
          kind: "week",
          bars: year.weekdays.map((w, i) => ({
            label: WEEKDAYS_SHORT[i] as string,
            hours: Math.round(w.offMs / HOUR),
            best: i === quiet,
          })),
        },
        mood: "warm",
      });
    }
  }

  guess("quiz-hour", "Коли світло найчастіше поверталося?", hourQuiz(year));

  const back = year.returnPeakHour;
  if (back !== null) {
    const off = year.offPeakHour;
    slides.push({
      id: "hours",
      kicker: "Улюблена година",
      title: `Найчастіше світло поверталося між ${clock(back)} і ${clock(back + 2)}`,
      text: returnLine(back),
      ...(off !== null && off !== back
        ? { joke: `А зникало найчастіше між ${clock(off)} і ${clock(off + 2)}.` }
        : {}),
      visual: { kind: "clock", on: back, off },
      mood: "cool",
    });
  }

  const longest = year.longestOutage;
  if (longest && longest.ms >= 4 * HOUR) {
    slides.push({
      id: "hardest",
      kicker: "Найдовша пауза",
      title: `${duration(longest.ms)} без світла`,
      text: `${capital(dayMonth(dateOf(longest.start)))}. Довго. Але й вона скінчилася — як і все погане.`,
      joke: "Ми це пережили. Разом.",
      visual: { kind: "candle" },
      mood: "night",
    });
  }

  slides.push({
    id: "poll-rescue",
    kicker: "Голосування сусідів",
    title: "Що найбільше рятувало вас без світла?",
    visual: RESCUE_POLL,
    mood: "warm",
  });

  const plan = year.plan;
  if (plan && plan.returnedEarly >= 3) {
    slides.push({
      id: "plan",
      kicker: "Приємні сюрпризи",
      big: { value: plan.returnedEarly },
      title: `${plural(plan.returnedEarly, "раз", "рази", "разів")} енергетики повернули світло раніше, ніж обіцяв графік`,
      ...(plan.averageEarlyMs !== null
        ? { text: `У середньому — на ${duration(plan.averageEarlyMs)} раніше.` }
        : {}),
      joke: "Рідкісний випадок, коли «раніше запланованого» — це добре.",
      visual: { kind: "early", earlyMs: plan.averageEarlyMs ?? HOUR },
      mood: "dawn",
    });
  }

  // The last word before the picture: to those who brought the light back.
  const returns = year.returns;
  slides.push({
    id: "thanks",
    kicker: "Наостанок",
    title: "Дякуємо енергетикам",
    text:
      returns > 0
        ? `За кожне з ${num(returns)} ${plural(returns, "повернення", "повернень", "повернень")} світла — у мороз, уночі, без вихідних і попри обстріли. Ви тримали наш рік.`
        : "За кожне повернення світла — у мороз, уночі, без вихідних і попри обстріли. Ви тримали наш рік.",
    visual: { kind: "heart" },
    mood: "warm",
  });

  slides.push({
    id: "final",
    kicker: "Ваш світловий рік",
    title: "Ми стежимо за світлом, щоб ви могли не стежити",
    visual: { kind: "card" },
    mood: "warm",
  });

  return slides.map((slide) => ({ ...slide, ms: stay(slide) }));
}
