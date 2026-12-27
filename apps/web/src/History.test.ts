/**
 * «Історія» is five blocks, each with a request of its own (block.test.ts: when it is made). In
 * December 2026 one request of the page began to fail and took all the others down with it, and the
 * previous period's numbers stayed under the new dates; neither may happen again.
 */
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Daily, Heatmap, PlanVsFact, ScheduleChanges, Site, Summary } from "./api.ts";
import type { Block } from "./block.ts";

const H = 3_600_000;
const start = Date.parse("2026-11-09T00:00:00+02:00");
const range = { start, end: start + 48 * H };

/** Two days: 09.11 without light for 6 hours (emergency shutdowns), 10.11 with light all day. */
const summary: Summary = {
  siteId: "4u",
  range,
  durationMs: 48 * H,
  offMs: 6 * H,
  onMs: 42 * H,
  offShare: 0.125,
  outages: 3,
  longestOutageMs: 4 * H,
  averageOutageMs: 2 * H,
  longestLightOnMs: 30 * H,
};
const daily: Daily = {
  siteId: "4u",
  range,
  granularity: "day",
  buckets: [6, 0].map((off, i) => ({
    key: `2026-11-${String(9 + i).padStart(2, "0")}`,
    start: start + i * 24 * H,
    end: start + (i + 1) * 24 * H,
    durationMs: 24 * H,
    offMs: off * H,
    offShare: off / 24,
    outages: off ? 3 : 0,
    longestOutageMs: off ? 4 * H : 0,
  })),
};
const changes: ScheduleChanges = {
  siteId: "4u",
  days: [
    {
      date: "2026-11-09",
      versions: 2,
      changesAfterPublish: 1,
      firstPublishedAt: start - 2 * H,
      publishLeadMs: 2 * H,
      finalStatus: "EmergencyShutdowns",
      hadEmergency: true,
    },
  ],
  totals: {
    days: 1,
    publishedDays: 1,
    changedDays: 1,
    totalChanges: 1,
    emergencyDays: 1,
    medianPublishLeadMs: 2 * H,
  },
};
const pvf: PlanVsFact = {
  siteId: "4u",
  range,
  matches: [],
  unplanned: [],
  cancelledByEmergency: [],
  totals: {
    plannedMs: 8 * H,
    actualMs: 6 * H,
    overlapMs: 6 * H,
    offScheduleMs: 0,
    plannedButLightMs: 2 * H,
    executedShare: 0.75,
    windows: 4,
    executedWindows: 3,
    averageStartDeviationMs: 0,
    averageEndDeviationMs: 0,
    outcomes: {
      asPlanned: 2,
      returnedEarly: 1,
      returnedLate: 0,
      noOutage: 1,
      averageEarlyMs: H,
      averageLateMs: null,
    },
  },
};
const heatmap: Heatmap = {
  siteId: "4u",
  range,
  source: "actual",
  offMs: Array.from({ length: 7 }, () => Array(24).fill(0)),
  totalMs: Array.from({ length: 7 }, () => Array(24).fill(H)),
  share: Array.from({ length: 7 }, (_, d) => Array(24).fill(d === 0 ? 0.25 : null)),
};
const voltage = (min: number | null) => ({
  siteId: "4u",
  range,
  granularity: "day" as const,
  summary: {
    count: min === null ? 0 : 5000,
    min,
    max: min === null ? null : 251,
    avg: min === null ? null : 219,
    below: 0,
    above: 0,
    belowShare: 0,
    aboveShare: 0,
  },
  buckets: [],
});

let page: typeof import("./History.tsx");
beforeAll(async () => {
  // telegram.ts reads the address as it loads; there is no page here
  vi.stubGlobal("location", { hash: "", pathname: "/", search: "" });
  page = await import("./History.tsx");
});

const html = (element: ReactElement) => renderToStaticMarkup(element);
const titles = (text: string) => [...text.matchAll(/<h2[^>]*>([^<]*)<\/h2>/g)].map((m) => m[1]);
const times = (text: string, what: string) => text.split(what).length - 1;
const FAILED = "Не вдалося завантажити. Спробуйте трохи пізніше.";
const TITLES = [
  "Години без світла по днях",
  "Як справджувався графік",
  "Коли найчастіше без світла",
  "Напруга",
];

/** What a block may be: on its way, here, another period's while the new one is on its way, failed. */
const block = <T>(state: "waiting" | "ready" | "stale" | "failed", data: T): Block<T> => ({
  ref: () => {},
  busy: state === "waiting" || state === "stale",
  data: state === "ready" || state === "stale" ? data : null,
  of: state === "waiting" ? null : "4u 2026-11-09 2026-11-10",
});

describe("the page before anything has loaded", () => {
  const site: Site = {
    id: "4u",
    name: "ЖК 4U",
    tz: "Europe/Kyiv",
    yasnoGroup: "12.1",
    hasPlug: true,
    access: "public",
    scene: "4u",
  };

  it("has every title and room for every number: the lower blocks stay off the screen", () => {
    const text = html(createElement(page.HistoryScreen, { site, now: start + 30 * H }));
    expect(text).toContain("12.10 — 10.11");
    expect(titles(text)).toEqual(TITLES);
    expect(text).toContain("часу зі світлом");
    expect(times(text, "awaited")).toBe(4 + 4); // the tiles and the cards
    expect(text).not.toContain(FAILED);
    expect(text).not.toMatch(/\d%<|\d В/);
  });

  it("the same while the building is not known yet, only without dates", () => {
    const text = html(createElement(page.HistoryScreen, { site: null, now: start }));
    expect(titles(text)).toEqual(TITLES);
    expect(times(text, "awaited")).toBe(8);
    expect(text).not.toMatch(/\d\d\.\d\d — /);
  });
});

describe("a card", () => {
  const card = (state: Parameters<typeof block>[0]) =>
    html(
      createElement(page.Card<string>, {
        id: "volt-h",
        title: "Напруга",
        room: { minHeight: 104 },
        block: block(state, "219 В"),
        // biome-ignore lint/correctness/noChildrenProp: no JSX in a .ts file
        children: (data: string) => createElement("p", null, data),
      }),
    );

  it("on its way: the title and room for the numbers", () => {
    const text = card("waiting");
    expect(titles(text)).toEqual(["Напруга"]);
    expect(text).toContain(
      '<div class="numbers awaited" style="min-height:104px" aria-busy="true"></div>',
    );
    expect(text).not.toContain(FAILED);
  });

  it("here: the numbers", () => {
    expect(card("ready")).toContain('<div class="numbers" aria-busy="false"><p>219 В</p></div>');
  });

  it("another period is on its way: the old numbers are leaving", () => {
    expect(card("stale")).toContain(
      '<div class="numbers awaited" aria-busy="true"><p>219 В</p></div>',
    );
  });

  it("failed: says so under its title", () => {
    const text = card("failed");
    expect(titles(text)).toEqual(["Напруга"]);
    expect(times(text, FAILED)).toBe(1);
    expect(text).not.toContain("219");
    expect(text).not.toContain("awaited");
  });
});

describe("the totals", () => {
  const tiles = (state: Parameters<typeof block>[0]) =>
    html(createElement(page.TilesView, { block: block(state, summary) }));

  it("the labels are there from the start, the numbers when they come", () => {
    for (const state of ["waiting", "ready", "stale"] as const)
      expect(times(tiles(state), 'class="tile-label"')).toBe(4);
    expect(tiles("waiting")).not.toMatch(/\d%<|год/);
    const text = tiles("ready");
    expect(text).toContain('<span class="glow">88%</span>');
    for (const value of ["3", "4 год", "2 год"]) expect(text).toContain(`<span>${value}</span>`);
    expect(times(text, "awaited")).toBe(0);
    expect(times(tiles("stale"), "awaited")).toBe(4);
  });

  it("failed: a card in their place", () => {
    const text = tiles("failed");
    expect(titles(text)).toEqual(["Підсумок"]);
    expect(times(text, FAILED)).toBe(1);
    expect(text).not.toContain("tile");
  });
});

describe("the numbers of the cards", () => {
  it("hours without light by day, with the days of emergency shutdowns", () => {
    const chart = (table: boolean, known: ScheduleChanges | null = changes) =>
      html(createElement(page.DailyChart, { daily, changes: known, table }));
    expect(chart(false)).toContain("У середньому 3 год на день");
    expect(chart(false)).toContain("екстрені");
    expect(times(chart(false), "<circle")).toBe(1);
    expect(chart(true)).toContain("09.11 · екстрені");
    // the schedule's changes failed: still a chart, and it does not pass for one without emergencies
    expect(chart(false, null)).toContain("дні екстрених не завантажилися");
    expect(times(chart(false, null), "<path")).toBe(1);
  });

  it("how the schedule came true", () => {
    const text = html(createElement(page.Outcomes, { pvf }));
    expect(text).toContain("4 планових вікон");
    expect(text).toContain("Раніше — у середньому на 1 год");
    const none = { asPlanned: 0, returnedEarly: 0, noOutage: 0, averageEarlyMs: null };
    const quiet = {
      ...pvf,
      totals: { ...pvf.totals, outcomes: { ...pvf.totals.outcomes, ...none } },
    };
    expect(html(createElement(page.Outcomes, { pvf: quiet }))).toContain(
      "планових відключень не було",
    );
  });

  it("the week and the voltage", () => {
    expect(times(html(createElement(page.Week, { heatmap })), "25% часу без світла")).toBe(24);
    const text = html(createElement(page.VoltageRange, { voltage: voltage(184) }));
    expect(text).toContain("Мін 184 В · середня 219 В · макс 251 В");
    expect(html(createElement(page.VoltageRange, { voltage: voltage(null) }))).toContain(
      "даних про напругу немає",
    );
  });
});

describe("the chart's two requests", () => {
  const days = { site: "4u", from: "2026-11-09", to: "2026-11-10" };
  const errors = vi.spyOn(console, "error");
  afterEach(() => {
    errors.mockReset();
    vi.unstubAllGlobals();
  });
  /** Answers by path; a missing one is a 500. */
  const server = (answers: Record<string, unknown>) =>
    vi.stubGlobal("fetch", async (path: string) => {
      const name = path.replace(/^.*\/analytics\/|\?.*$/g, "");
      return name in answers
        ? Response.json(answers[name])
        : new Response("no", { status: 500, statusText: "broken" });
    });

  it("without the schedule's changes there is still a chart; without the days there is none", async () => {
    errors.mockImplementation(() => {});
    const { signal } = new AbortController();
    server({ daily, "schedule-changes": changes });
    expect(await page.loadDaily(days, signal)).toEqual({ daily, changes });
    expect(errors).not.toHaveBeenCalled();
    server({ daily });
    expect(await page.loadDaily(days, signal)).toEqual({ daily, changes: null });
    expect(errors).toHaveBeenCalledTimes(1);
    server({ "schedule-changes": changes });
    await expect(page.loadDaily(days, signal)).rejects.toThrow("500");
  });
});
