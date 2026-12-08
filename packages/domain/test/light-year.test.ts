import { describe, expect, it } from "vitest";
import {
  type Interval,
  KYIV_TZ,
  LIGHT_YEAR_MIN_DAYS,
  lightYear,
  lightYearDays,
  localMidnight,
  type OutageRecord,
  zonedToEpoch,
} from "../src/index.ts";

const tz = KYIV_TZ;
const H = 3_600_000;
const M = 60_000;
/** "2026-03-02 13:00" (or with seconds) → instant (Kyiv). */
function at(value: string): number {
  const [date, time] = value.split(" ") as [string, string];
  const [h, m, s = 0] = time.split(":").map(Number) as [number, number, number?];
  return zonedToEpoch(date, h * 60 + m, tz) + s * 1000;
}
const out = (a: string, b: string | null, falseAlarm = false): OutageRecord => ({
  start: at(a),
  end: b === null ? null : at(b),
  falseAlarm,
});
const iv = (a: string, b: string): Interval => ({ start: at(a), end: at(b) });

describe("lightYearDays", () => {
  it("the last 365 days up to yesterday", () => {
    expect(lightYearDays("2026-12-08", "2025-11-07")).toEqual({
      from: "2025-12-08",
      to: "2026-12-07",
      days: 365,
    });
  });

  it("a newer building: from the day after its first record; too new: none", () => {
    expect(lightYearDays("2026-12-08", "2026-09-01")).toEqual({
      from: "2026-09-02",
      to: "2026-12-07",
      days: 97,
    });
    expect(lightYearDays("2026-12-08", "2026-11-27")).toBeNull();
    expect(lightYearDays("2026-12-08", null)).toBeNull();
    // exactly the minimum is enough
    const first = "2026-10-08";
    expect(lightYearDays("2026-12-08", first)?.days).toBe(LIGHT_YEAR_MIN_DAYS);
  });
});

describe("lightYear", () => {
  // Sun 2026-03-01 … Sun 2026-05-31: 92 days.
  const outages = [
    out("2026-02-28 23:00", "2026-03-01 01:00"), // began before: 1 h inside, a return inside
    out("2026-03-02 13:00", "2026-03-02 16:00"),
    out("2026-03-05 21:00", "2026-03-05 21:00:24"), // 24 s
    out("2026-03-10 09:00", "2026-03-10 09:00:40", true), // a false alarm: never counts
    out("2026-04-10 06:00", "2026-04-11 05:30"), // 23.5 h
    out("2026-05-20 13:10", "2026-05-20 13:35"), // 25 min
  ];
  const plan = [
    iv("2026-03-02 12:00", "2026-03-02 16:00"),
    iv("2026-05-20 12:00", "2026-05-20 14:00"),
  ];
  const year = lightYear({
    from: "2026-03-01",
    to: "2026-05-31",
    tz,
    now: at("2026-06-01 10:00"),
    outages,
    plan,
  });

  it("totals: light, outages begun inside, returns inside", () => {
    const off = 1 * H + 3 * H + 24_000 + 23.5 * H + 25 * M;
    expect(year.days).toBe(92);
    expect(year.range).toEqual({
      start: localMidnight("2026-03-01", tz),
      end: localMidnight("2026-06-01", tz),
    });
    expect(year.offMs).toBe(off);
    expect(year.onMs).toBe(year.range.end - year.range.start - off);
    expect(year.onShare).toBeCloseTo(1 - off / (year.range.end - year.range.start), 10);
    expect(year.outages).toBe(4);
    expect(year.returns).toBe(5);
  });

  it("the calendar: a share of light per day, and the days without a minute off", () => {
    expect(year.dayLight).toHaveLength(92);
    expect(year.dayLight[0]).toBe(0.95); // Mar 1: 1 h off
    expect(year.dayLight[1]).toBe(0.87); // Mar 2: 3 h off
    expect(year.dayLight[4]).toBe(0.99); // Mar 5: 24 s off — not a full day of light
    expect(year.dayLight[9]).toBe(1); // Mar 10: only a false alarm
    expect(year.lightDays).toBe(92 - 6);
    expect(year.dayLight.filter((d) => d === 1)).toHaveLength(year.lightDays);
  });

  it("the longest stretch of light, the longest, shortest and quick outages", () => {
    expect(year.longestLight).toEqual({
      start: at("2026-04-11 05:30"),
      end: at("2026-05-20 13:10"),
      ms: at("2026-05-20 13:10") - at("2026-04-11 05:30"),
    });
    expect(year.longestOutage?.ms).toBe(23.5 * H);
    expect(year.longestOutage?.start).toBe(at("2026-04-10 06:00"));
    expect(year.shortestOutage?.ms).toBe(24_000);
    expect(year.quickOutages).toBe(2); // 24 s and 25 min
  });

  it("months: the brightest one; no bright season when a month breaks the run", () => {
    expect(year.months.map((m) => [m.key, m.days])).toEqual([
      ["2026-03", 31],
      ["2026-04", 30],
      ["2026-05", 31],
    ]);
    expect(year.brightestMonth?.key).toBe("2026-05");
    expect(year.brightestMonth?.offMs).toBe(25 * M);
    expect(year.brightSeason).toBeNull(); // April has 96.7 % light
  });

  it("weekdays and the hours the light went and came back", () => {
    const total = year.weekdays.reduce((sum, w) => sum + w.totalMs, 0);
    expect(total).toBe(year.range.end - year.range.start);
    expect(year.weekdays.reduce((sum, w) => sum + w.offMs, 0)).toBe(year.offMs);
    expect(year.quietestWeekday).toBe(1); // Tuesday: never off
    expect(year.busiestWeekday).toBe(4); // Friday: Apr 10 from 06:00
    expect(year.offHours[13]).toBe(2);
    expect(year.offPeakHour).toBe(13); // 13:00–15:00 beats 12:00–14:00 that starts with none
    expect(year.returnHours.reduce((a, b) => a + b, 0)).toBe(5);
  });

  it("the plan: kept windows and earlier returns", () => {
    expect(year.plan).toMatchObject({ windows: 2, asPlanned: 1, returnedEarly: 1 });
    expect(year.plan?.averageEarlyMs).toBe(25 * M);
  });

  it("a bright season: three months in a row with at least 97 % light", () => {
    const calm = lightYear({
      from: "2026-06-01",
      to: "2026-09-30",
      tz,
      now: at("2026-10-01 12:00"),
      outages: [out("2026-07-14 10:00", "2026-07-14 12:00")],
      plan: [],
    });
    expect(calm.brightSeason).toMatchObject({ from: "2026-06", to: "2026-09", months: 4 });
    expect(calm.brightSeason?.onShare).toBeCloseTo(1 - (2 * H) / (122 * 24 * H), 10);
    expect(calm.brightestMonth?.key).toBe("2026-06"); // the first of equals
    expect(calm.plan).toBeNull();
    expect(calm.shortestOutage?.ms).toBe(2 * H);
  });

  it("an outage going on now: counted until now, no return", () => {
    const now = at("2026-11-20 18:00");
    const live = lightYear({
      from: "2026-11-01",
      to: "2026-11-30",
      tz,
      now,
      outages: [out("2026-11-20 16:00", null)],
      plan: [],
    });
    expect(live.range.end).toBe(now);
    expect(live.offMs).toBe(2 * H);
    expect(live.outages).toBe(1);
    expect(live.returns).toBe(0);
    expect(live.longestOutage?.ms).toBe(2 * H);
    expect(live.shortestOutage).toBeNull();
    expect(live.returnPeakHour).toBeNull();
  });
});
