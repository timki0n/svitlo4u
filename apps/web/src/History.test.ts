/**
 * «Історія» makes six requests. In December 2026 one of them (the voltage of 90 days) began to fail,
 * and the page threw away the other five and kept the numbers of the previous period under the new
 * dates. Each part stands on its own now.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Loaded } from "./History.tsx";
import { settled } from "./settled.ts";

const H = 3_600_000;
const start = Date.parse("2026-11-09T00:00:00+02:00");
const range = { start, end: start + 48 * H };

/** Two days: 09.11 without light for 6 hours (emergency shutdowns), 10.11 with light all day. */
const full: Loaded = {
  siteId: "4u",
  from: "2026-11-09",
  to: "2026-11-10",
  summary: {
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
  },
  daily: {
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
  },
  pvf: {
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
  },
  heatmap: {
    siteId: "4u",
    range,
    source: "actual",
    offMs: Array.from({ length: 7 }, () => Array(24).fill(0)),
    totalMs: Array.from({ length: 7 }, () => Array(24).fill(H)),
    share: Array.from({ length: 7 }, () => Array(24).fill(0)),
  },
  voltage: {
    siteId: "4u",
    range,
    granularity: "day",
    summary: {
      count: 5000,
      min: 184,
      max: 251,
      avg: 219,
      below: 40,
      above: 0,
      belowShare: 0.008,
      aboveShare: 0,
    },
    buckets: [],
  },
  changes: {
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
  },
};

const TITLES = [
  "Години без світла по днях",
  "Як справджувався графік",
  "Коли найчастіше без світла",
  "Напруга",
];
const FAILED = "Не вдалося завантажити. Спробуйте трохи пізніше.";

let cards: (loaded: Loaded) => string;
beforeAll(async () => {
  // telegram.ts reads the address as it loads; there is no page here
  vi.stubGlobal("location", { hash: "", pathname: "/", search: "" });
  const { HistoryCards } = await import("./History.tsx");
  cards = (loaded) => renderToStaticMarkup(createElement(HistoryCards, { loaded }));
});

const titles = (html: string) => [...html.matchAll(/<h2[^>]*>([^<]*)<\/h2>/g)].map((m) => m[1]);
const times = (html: string, text: string) => html.split(text).length - 1;

describe("the cards of «Історія»", () => {
  it("everything loaded: the numbers and every card, nothing failed", () => {
    const html = cards(full);
    expect(html).toContain("88%");
    expect(titles(html)).toEqual(TITLES);
    expect(html).toContain("184 В · середня 219 В · макс 251 В");
    expect(html).toContain("екстрені");
    expect(html).not.toContain("Не вдалося");
    expect(html).not.toContain("не завантажилися");
  });

  it("the voltage failed: its card says so, all the others show their numbers", () => {
    const html = cards({ ...full, voltage: null });
    expect(titles(html)).toEqual(TITLES);
    expect(times(html, FAILED)).toBe(1);
    expect(html).toContain("88%");
    expect(html).toContain("4 планових вікон");
    expect(html).not.toContain("Не вдалося завантажити історію");
  });

  it.each(["daily", "pvf", "heatmap", "voltage"] as const)(
    "%s failed: the same cards under the same titles, one of them empty",
    (part) => {
      const html = cards({ ...full, [part]: null });
      expect(titles(html)).toEqual(TITLES);
      expect(times(html, FAILED)).toBe(1);
    },
  );

  it("the totals failed: a card in place of the tiles", () => {
    const html = cards({ ...full, summary: null });
    expect(titles(html)).toEqual(["Підсумок", ...TITLES]);
    expect(html).not.toContain("часу зі світлом");
  });

  it("the schedule's changes failed: the chart stays and says its emergency days are missing", () => {
    const html = cards({ ...full, changes: null });
    expect(titles(html)).toEqual(TITLES);
    expect(html).toContain("дні екстрених не завантажилися");
    expect(times(html, FAILED)).toBe(0);
  });

  it("nothing loaded: one notice and no cards", () => {
    const html = cards({
      ...full,
      summary: null,
      daily: null,
      pvf: null,
      heatmap: null,
      voltage: null,
      changes: null,
    });
    expect(html).toContain("Не вдалося завантажити історію");
    expect(titles(html)).toEqual([]);
    expect(html).not.toContain("%");
  });
});

describe("settled", () => {
  it("a failed request gives null and its error, the others their data", async () => {
    const errors: unknown[] = [];
    const broken = new Error("500 /analytics/voltage");
    const parts = await settled(
      {
        slow: new Promise<number>((resolve) => setTimeout(() => resolve(7), 5)),
        voltage: Promise.reject(broken) as Promise<string>,
        word: Promise.resolve("ok"),
      },
      (e) => errors.push(e),
    );
    expect(parts).toEqual({ slow: 7, voltage: null, word: "ok" });
    expect(errors).toEqual([broken]);
  });
});
