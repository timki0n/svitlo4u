import { describe, expect, it } from "vitest";
import type { LightYear } from "../api.ts";
import {
  ANSWERED_MS,
  cardLines,
  dayMonth,
  hourQuiz,
  lightQuiz,
  monthQuiz,
  period,
  plural,
  RESCUE_POLL,
  shareText,
  stay,
  story,
} from "./story.ts";

const H = 3_600_000;
const D = 24 * H;
const tz = "Europe/Kyiv";
/** Kyiv winter time: UTC+2. */
const kyiv = (date: string, hh = 0, mm = 0) =>
  Date.parse(`${date}T00:00:00+02:00`) + hh * H + mm * 60_000;

/** A year like ЖК 4U's: dark winters, a bright spring and summer. */
function year(changes: Partial<LightYear> = {}): LightYear {
  const start = kyiv("2025-12-08");
  const end = kyiv("2026-12-08");
  const durationMs = end - start;
  const offMs = 1200 * H;
  return {
    from: "2025-12-08",
    to: "2026-12-07",
    days: 365,
    range: { start, end },
    onMs: durationMs - offMs,
    offMs,
    onShare: 1 - offMs / durationMs,
    outages: 346,
    returns: 346,
    lightDays: 194,
    dayLight: Array.from({ length: 365 }, (_, i) => (i % 2 ? 1 : 0.8)),
    months: [
      { key: "2025-12", days: 24, onShare: 0.63, offMs: 213 * H },
      { key: "2026-01", days: 31, onShare: 0.6, offMs: 301 * H },
      { key: "2026-09", days: 30, onShare: 1, offMs: 0 },
      { key: "2026-12", days: 7, onShare: 0.62, offMs: 63 * H },
    ],
    brightestMonth: { key: "2026-09", days: 30, onShare: 1, offMs: 0 },
    brightSeason: { from: "2026-03", to: "2026-09", months: 7, onShare: 0.99 },
    longestLight: {
      start: kyiv("2026-04-10", 16, 35) - H,
      end: kyiv("2026-05-16", 21, 33) - H,
      ms: 36.2 * D,
    },
    longestOutage: { start: kyiv("2026-10-09", 6, 57) - H, end: 0, ms: 23 * H + 32 * 60_000 },
    shortestOutage: { start: kyiv("2026-08-31", 17, 27), end: 0, ms: 24_000 },
    quickOutages: 58,
    weekdays: [163, 185, 204, 195, 181, 171, 102].map((h) => ({ offMs: h * H, totalMs: 52 * D })),
    quietestWeekday: 6,
    busiestWeekday: 2,
    offHours: new Array(24).fill(0),
    returnHours: new Array(24).fill(0),
    offPeakHour: 13,
    returnPeakHour: 21,
    plan: {
      windows: 400,
      asPlanned: 150,
      returnedEarly: 41,
      returnedLate: 60,
      noOutage: 149,
      averageEarlyMs: 41 * 60_000,
    },
    ...changes,
  };
}

describe("words", () => {
  it("plurals", () => {
    expect(
      [1, 2, 5, 11, 12, 21, 22, 25, 111, 194, 346].map((n) => plural(n, "день", "дні", "днів")),
    ).toEqual([
      "день",
      "дні",
      "днів",
      "днів",
      "днів",
      "день",
      "дні",
      "днів",
      "днів",
      "дні",
      "днів",
    ]);
  });

  it("dates and the period", () => {
    expect(dayMonth("2026-04-10")).toBe("10 квітня");
    expect(dayMonth("2025-12-08", true)).toBe("8 грудня 2025");
    expect(period(year())).toBe("8 грудня 2025 — 7 грудня 2026");
  });
});

describe("the story of a year", () => {
  const slides = story({ name: "ЖК 4U", tz, year: year() });
  const slide = (id: string) => {
    const found = slides.find((s) => s.id === id);
    if (!found) throw new Error(`no slide ${id}`);
    return found;
  };

  it("goes from the intro to the share picture, the bright before the dark", () => {
    expect(slides.map((s) => s.id)).toEqual([
      "intro",
      "context",
      "quiz-light",
      "share",
      "days",
      "quiz-month",
      "months",
      "streak",
      "returns",
      "quick",
      "weekday",
      "quiz-hour",
      "hours",
      "hardest",
      "poll-rescue",
      "plan",
      "thanks",
      "final",
    ]);
    expect(slides.at(-1)?.ms).toBe(0);
    // A question waits for its answer, then stays a while to show how everyone answered.
    const questions = slides.filter((s) => s.visual.kind === "quiz");
    expect(questions.map((s) => s.ms)).toEqual([7000, 7000, 7000, 7000]);
    expect(ANSWERED_MS).toBe(7000);
    // Time to read every other slide: never under 9 s, the wordier and the charts longer.
    expect(slides.slice(0, -1).every((s) => s.visual.kind === "quiz" || s.ms >= 9000)).toBe(true);
    expect(slides.find((s) => s.id === "months")?.ms).toBeGreaterThan(
      slides.find((s) => s.id === "returns")?.ms ?? 0,
    );
  });

  it("the numbers, in words that agree with them", () => {
    expect(slide("intro")).toMatchObject({ kicker: "ЖК 4U", title: "Світловий рік" });
    expect(slide("share")).toMatchObject({
      big: { value: 86, unit: "%" },
      title: "часу будинок був зі світлом",
    });
    expect(slide("share").text).toMatch(/^Це 7\s560 годин світла — 315 повних днів\.$/);
    expect(slide("days")).toMatchObject({
      big: { value: 194 },
      title: "дні без жодного відключення",
      text: "Більше половини року світло навіть не думало зникати.",
    });
    expect(slide("months")).toMatchObject({
      title: "Вересень — жодної хвилини без світла",
      text: "7 місяців поспіль — з березня по вересень — світла було понад 97%.",
    });
    expect(slide("streak")).toMatchObject({
      big: { value: 36 },
      title: "днів поспіль зі світлом",
      text: "З 10 квітня по 16 травня — найдовший світловий марафон року.",
    });
    expect(slide("returns")).toMatchObject({
      big: { value: 346 },
      title: "разів світло поверталося",
    });
    expect(slide("quick")).toMatchObject({
      kicker: "Найкоротше відключення",
      title: "Лише 24 секунди",
    });
    expect(slide("quick").text).toContain("58 разів світло повернулося менш ніж за пів години");
    expect(slide("weekday")).toMatchObject({
      title: "Неділя — найсвітліший день тижня",
      text: "Без світла у неділю — удвічі менше часу, ніж у середу.",
      joke: "У неділю мережа навантажена менше — і світла більше.",
    });
    expect(slide("hours")).toMatchObject({
      title: "Найчастіше світло поверталося між 21:00 і 23:00",
      text: "Якраз до вечірнього серіалу.",
      joke: "А зникало найчастіше між 13:00 і 15:00.",
    });
    expect(slide("hardest")).toMatchObject({
      title: "23 год 32 хв без світла",
      text: "9 жовтня. Довго. Але й вона скінчилася — як і все погане.",
      mood: "night",
    });
    expect(slide("plan")).toMatchObject({
      big: { value: 41 },
      title: "раз енергетики повернули світло раніше, ніж обіцяв графік",
      text: "У середньому — на 41 хв раніше.",
    });
  });

  it("says first that outages are nothing to be proud of, and thanks the energy workers last", () => {
    expect(slide("context")).toMatchObject({
      kicker: "Спершу головне",
      title: "Відключення — не досягнення і не привід для гордості",
      text: "Це наслідок російських атак на енергосистему. Цей рік ми прожили разом, тож просто подивімося, яким він був.",
    });
    expect(slide("thanks")).toMatchObject({
      title: "Дякуємо енергетикам",
      text: "За кожне з 346 повернень світла — у мороз, уночі, без вихідних і попри обстріли. Ви тримали наш рік.",
    });
    expect(slides.at(-2)?.id).toBe("thanks");
    // Nothing that laughs at why the light went.
    const words = slides.map((s) => `${s.title} ${s.text ?? ""} ${s.joke ?? ""}`).join(" ");
    expect(words).not.toMatch(/обідн|чайник|бувають вихідні|рекорд/i);
  });

  it("a calmer year: no dark slide, no weekday nobody would notice", () => {
    const calm = story({
      name: "Дім",
      tz,
      year: year({
        longestOutage: { start: kyiv("2026-06-01", 10), end: 0, ms: 2 * H },
        weekdays: Array.from({ length: 7 }, () => ({ offMs: 10 * H, totalMs: 52 * D })),
        plan: null,
        shortestOutage: { start: kyiv("2026-06-01", 10), end: 0, ms: 2 * H },
      }),
    }).map((s) => s.id);
    expect(calm).not.toContain("hardest");
    expect(calm).not.toContain("weekday");
    expect(calm).not.toContain("plan");
    expect(calm).not.toContain("quick");
  });

  it("a month nearly without outages says how little there was", () => {
    const month = (offMs: number) => ({
      key: "2026-09",
      days: 30,
      onShare: 1 - offMs / (30 * D),
      offMs,
    });
    const title = (offMs: number) =>
      story({ name: "Дім", tz, year: year({ brightestMonth: month(offMs) }) }).find(
        (s) => s.id === "months",
      )?.title;
    expect(title(97_733)).toBe("Вересень — лише 2 хв без світла за весь місяць");
    expect(title(20_000)).toBe("Вересень — менше хвилини без світла за весь місяць");
    expect(title(5 * H)).toBe("Вересень: 99,3% часу зі світлом");
    expect(title(40 * H)).toBe("Вересень: 94% часу зі світлом");
    expect(cardLines(year({ brightestMonth: month(97_733) }))[2]).toBe(
      "Вересень — лише 2 хв без світла",
    );
  });

  it("guesses: the truth among two near it, not always in the middle; a month; a time of day", () => {
    const light = (onShare: number) => {
      const quiz = lightQuiz(year({ onShare }));
      return quiz.options.map((o) => `${o.label}${o.right ? "✓" : ""}:${o.key}`).join(" ");
    };
    expect(light(0.863)).toBe("86%✓:right 91%:higher 97%:higher2");
    expect(light(0.996)).toBe("83%:lower2 91%:lower 99%✓:right");
    expect(light(1)).toBe("84%:lower2 92%:lower 100%✓:right");
    expect(light(0.03)).toBe("3%✓:right 8%:higher 14%:higher2");
    expect(lightQuiz(year()).wrong).toBe("Майже! Насправді — 86% часу зі світлом.");

    const month = monthQuiz(year());
    expect(month?.options.map((o) => [o.label, o.right])).toEqual([
      ["Грудень", false],
      ["Січень", false],
      ["Вересень", true],
    ]);
    expect(month?.right).toBe("Влучно! Вересень — жодної хвилини без світла.");
    expect(month?.wrong).toBe("Не вгадали: найсвітлішим був вересень.");
    // Too few months to choose from: no such question.
    expect(monthQuiz(year({ months: year().months.slice(2) }))).toBeNull();

    const hour = hourQuiz(year());
    expect(hour?.options.map((o) => `${o.label} ${o.hint}${o.right ? " ✓" : ""}`)).toEqual([
      "Уночі 00–06",
      "Уранці 06–12",
      "Удень 12–17",
      "Увечері 17–24 ✓",
    ]);
    expect(hour?.wrong).toBe("Насправді — увечері, між 21:00 і 23:00.");
    expect(hourQuiz(year({ returnPeakHour: null }))).toBeNull();

    expect(RESCUE_POLL.poll).toBe(true);
    expect(RESCUE_POLL.options.some((o) => o.right)).toBe(false);
  });

  it("a slide stays as long as its words and its picture take to see", () => {
    const words = (n: number) => Array.from({ length: n }, () => "слово").join(" ");
    const slide = (n: number, kind: "switch" | "calendar") => ({
      id: "x",
      kicker: "К",
      title: words(n),
      visual: kind === "calendar" ? { kind, from: "2026-01-01", days: [] } : { kind },
      mood: "warm" as const,
    });
    expect(stay(slide(5, "switch"))).toBe(9000); // 4 s + 1.9 s, but never under 9 s
    expect(stay(slide(20, "switch"))).toBe(11500); // 4 s + 7.6 s
    expect(stay(slide(20, "calendar"))).toBe(13000); // a chart: 5.5 s + 7.6 s
    expect(stay({ ...slide(20, "switch"), visual: { kind: "card" } })).toBe(0);
  });

  it("the share picture's lines and the text that goes with the link", () => {
    expect(cardLines(year())).toEqual([
      "194 дні без жодного відключення",
      "36 днів світла поспіль",
      "Вересень — жодної хвилини без світла",
    ]);
    expect(shareText("ЖК 4U", year())).toBe(
      "Світловий рік ЖК 4U: 86% часу зі світлом, 194 дні без жодного відключення. Дізнайтеся, як справи зі світлом у вашому будинку.",
    );
  });
});
