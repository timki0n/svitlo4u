/**
 * «Світловий рік»: a building's year in light — the numbers its Wrapped story tells. Pure: real
 * outages, the planned windows and the days in; totals and the year's highlights out. The web turns
 * them into words; nothing here is a sentence.
 */
import { type OutageRecord, outageIntervals, planVsFact } from "./analytics.ts";
import {
  calendarBuckets,
  clip,
  type Interval,
  overlapMs,
  subtract,
  union,
  weekdayOf,
} from "./intervals.ts";
import { addDays, localMidnight, toZoned } from "./time.ts";

const DAY = 86_400_000;

/** The story looks back this many days, up to yesterday. */
export const LIGHT_YEAR_DAYS = 365;
/** A building needs this many days of history for a story. */
export const LIGHT_YEAR_MIN_DAYS = 60;
/** An outage shorter than this is a quick one. */
export const QUICK_OUTAGE_MS = 30 * 60_000;
/** A month is one of the year's months when the range holds at least this many of its days. */
const MONTH_MIN_DAYS = 20;
/** Months in a row with at least this share of light make the bright season. */
export const BRIGHT_MONTH_SHARE = 0.97;

export type Stretch = { start: number; end: number; ms: number };

export type LightMonth = {
  /** "2026-09" */
  key: string;
  /** Its days inside the range. */
  days: number;
  onShare: number;
  offMs: number;
};

export type LightYear = {
  /** First and last local day, inclusive. */
  from: string;
  to: string;
  days: number;
  range: Interval;
  onMs: number;
  offMs: number;
  onShare: number;
  /** Outages that began inside the range. */
  outages: number;
  /** Times the light came back inside the range. */
  returns: number;
  /** Days without a minute of outage. */
  lightDays: number;
  /** Every day in order: its share with light, rounded down to hundredths (1 = not a minute off). */
  dayLight: number[];
  months: LightMonth[];
  /** The month with the most light, of those the range holds at least 20 days of. */
  brightestMonth: LightMonth | null;
  /** The longest run of such months with at least 97 % light (three or more), else null. */
  brightSeason: { from: string; to: string; months: number; onShare: number } | null;
  longestLight: Stretch | null;
  /** The longest outage that began inside the range (an ongoing one: until now). */
  longestOutage: Stretch | null;
  /** The shortest finished outage that began inside the range. */
  shortestOutage: Stretch | null;
  /** Finished outages shorter than 30 minutes. */
  quickOutages: number;
  /** Monday…Sunday: time without light, and all the time of that weekday in the range. */
  weekdays: { offMs: number; totalMs: number }[];
  quietestWeekday: number | null;
  busiestWeekday: number | null;
  /** Outages that began at each local hour (0…23); returns of the light at each hour. */
  offHours: number[];
  returnHours: number[];
  /** The two-hour window (its first hour) when the light most often went or came back. */
  offPeakHour: number | null;
  returnPeakHour: number | null;
  /** How the planned windows went; null without a schedule. */
  plan: {
    windows: number;
    asPlanned: number;
    returnedEarly: number;
    returnedLate: number;
    noOutage: number;
    averageEarlyMs: number | null;
  } | null;
};

export type LightYearInput = {
  /** First and last local day, inclusive (see {@link lightYearDays}). */
  from: string;
  to: string;
  tz: string;
  now: number;
  outages: readonly OutageRecord[];
  /** Planned outage windows of those days (empty: no schedule). */
  plan: readonly Interval[];
};

const dayCount = (from: string, to: string) =>
  Math.round((Date.parse(to) - Date.parse(from)) / DAY) + 1;

/**
 * The days a story covers: the last 365 up to yesterday, and only those the building was watched
 * on in full (from the day after its first record). Null: less than 60 such days.
 */
export function lightYearDays(
  today: string,
  firstRecordDay: string | null,
): { from: string; to: string; days: number } | null {
  if (firstRecordDay === null) return null;
  const to = addDays(today, -1);
  const yearStart = addDays(to, -(LIGHT_YEAR_DAYS - 1));
  const watched = addDays(firstRecordDay, 1);
  const from = watched.localeCompare(yearStart) > 0 ? watched : yearStart;
  const days = dayCount(from, to);
  return days >= LIGHT_YEAR_MIN_DAYS ? { from, to, days } : null;
}

function longest(intervals: readonly Interval[]): Stretch | null {
  let best: Stretch | null = null;
  for (const i of intervals) {
    const ms = i.end - i.start;
    if (!best || ms > best.ms) best = { start: i.start, end: i.end, ms };
  }
  return best;
}

/**
 * The first hour of the two-hour window with the most of `counts` (of equal ones, the window that
 * starts with more); null when all are zero.
 */
function peakHour(counts: readonly number[]): number | null {
  const at = (h: number) => counts[h % 24] ?? 0;
  let best: number | null = null;
  for (let h = 0; h < 24; h++) {
    const sum = at(h) + at(h + 1);
    if (sum === 0) continue;
    const top = best === null ? -1 : at(best) + at(best + 1);
    if (sum > top || (sum === top && at(h) > at(best as number))) best = h;
  }
  return best;
}

export function lightYear(input: LightYearInput): LightYear {
  const { tz, now } = input;
  const start = localMidnight(input.from, tz);
  const end = Math.max(start, Math.min(localMidnight(addDays(input.to, 1), tz), now));
  const range = { start, end };
  const all = union(outageIntervals(input.outages, now));
  const inside = all.map((i) => clip(i, range)).filter((i): i is Interval => i !== null);
  const offMs = inside.reduce((sum, i) => sum + (i.end - i.start), 0);
  const durationMs = end - start;
  const started = all.filter((i) => i.start >= start && i.start < end);
  const finished = union(
    input.outages
      .filter((r) => !r.falseAlarm && r.end !== null)
      .map((r) => ({ start: r.start, end: r.end as number })),
  );
  const returns = finished.filter((i) => i.end > start && i.end <= end);
  const startedFinished = finished.filter((i) => i.start >= start && i.start < end);
  const hourOf = (t: number) => toZoned(t, tz).hour;

  // Days: the calendar of the year, its fully lit days and the weekdays.
  const weekdays = Array.from({ length: 7 }, () => ({ offMs: 0, totalMs: 0 }));
  const dayLight: number[] = [];
  let lightDays = 0;
  let pointer = 0;
  for (const bucket of calendarBuckets(range, tz, "day")) {
    while (pointer < inside.length && (inside[pointer] as Interval).end <= bucket.start) pointer++;
    let off = 0;
    for (let k = pointer; k < inside.length && (inside[k] as Interval).start < bucket.end; k++) {
      const part = clip(inside[k] as Interval, bucket);
      if (part) off += part.end - part.start;
    }
    const length = bucket.end - bucket.start;
    if (off === 0) lightDays += 1;
    dayLight.push(Math.floor((1 - off / length) * 100) / 100);
    const weekday = weekdays[weekdayOf(bucket.key)] as { offMs: number; totalMs: number };
    weekday.offMs += off;
    weekday.totalMs += length;
  }
  const shares = weekdays.map((w) => (w.totalMs > 0 ? w.offMs / w.totalMs : null));
  const pick = (better: (a: number, b: number) => boolean): number | null => {
    let best: number | null = null;
    for (let i = 0; i < 7; i++) {
      const share = shares[i];
      if (share === null || share === undefined) continue;
      if (best === null || better(share, shares[best] as number)) best = i;
    }
    return best;
  };

  // Months: their light, the brightest one and the bright season.
  const monthBuckets = calendarBuckets(range, tz, "month");
  const months: LightMonth[] = monthBuckets.map((bucket) => {
    const off = overlapMs(inside, [bucket]);
    const length = bucket.end - bucket.start;
    return {
      key: bucket.key,
      days: Math.round(length / DAY),
      onShare: length > 0 ? 1 - off / length : 1,
      offMs: off,
    };
  });
  const lengthOf = new Map(monthBuckets.map((b) => [b.key, b.end - b.start]));
  let brightestMonth: LightMonth | null = null;
  for (const m of months) {
    if (m.days < MONTH_MIN_DAYS) continue;
    if (!brightestMonth || m.onShare > brightestMonth.onShare) brightestMonth = m;
  }
  let season: LightMonth[] = [];
  let run: LightMonth[] = [];
  for (const m of months) {
    if (m.days >= MONTH_MIN_DAYS && m.onShare >= BRIGHT_MONTH_SHARE) run.push(m);
    else run = [];
    if (run.length > season.length) season = [...run];
  }
  const seasonMs = season.reduce((sum, m) => sum + (lengthOf.get(m.key) ?? 0), 0);
  const seasonOff = season.reduce((sum, m) => sum + m.offMs, 0);

  // Hours: when the light went and when it came back.
  const offHours = new Array<number>(24).fill(0);
  const returnHours = new Array<number>(24).fill(0);
  for (const i of started) offHours[hourOf(i.start)] = (offHours[hourOf(i.start)] ?? 0) + 1;
  for (const i of returns) returnHours[hourOf(i.end)] = (returnHours[hourOf(i.end)] ?? 0) + 1;

  let shortestOutage: Stretch | null = null;
  for (const i of startedFinished) {
    const ms = i.end - i.start;
    if (!shortestOutage || ms < shortestOutage.ms)
      shortestOutage = { start: i.start, end: i.end, ms };
  }

  const pvf = input.plan.length > 0 ? planVsFact(input.plan, input.outages, { range, now }) : null;

  return {
    from: input.from,
    to: input.to,
    days: dayLight.length,
    range,
    onMs: durationMs - offMs,
    offMs,
    onShare: durationMs > 0 ? 1 - offMs / durationMs : 1,
    outages: started.length,
    returns: returns.length,
    lightDays,
    dayLight,
    months,
    brightestMonth,
    brightSeason:
      season.length >= 3
        ? {
            from: (season[0] as LightMonth).key,
            to: (season.at(-1) as LightMonth).key,
            months: season.length,
            onShare: seasonMs > 0 ? 1 - seasonOff / seasonMs : 1,
          }
        : null,
    longestLight: longest(subtract([range], inside)),
    longestOutage: longest(started),
    shortestOutage,
    quickOutages: startedFinished.filter((i) => i.end - i.start < QUICK_OUTAGE_MS).length,
    weekdays,
    quietestWeekday: pick((a, b) => a < b),
    busiestWeekday: pick((a, b) => a > b),
    offHours,
    returnHours,
    offPeakHour: peakHour(offHours),
    returnPeakHour: peakHour(returnHours),
    plan: pvf
      ? {
          windows: pvf.totals.windows,
          asPlanned: pvf.totals.outcomes.asPlanned,
          returnedEarly: pvf.totals.outcomes.returnedEarly,
          returnedLate: pvf.totals.outcomes.returnedLate,
          noOutage: pvf.totals.outcomes.noOutage,
          averageEarlyMs: pvf.totals.outcomes.averageEarlyMs,
        }
      : null,
  };
}
