/**
 * Binds the API contract (contract.ts) to handlers. Input is validated with the contract's Zod
 * schemas; in strict mode (tests) every response is validated too, so the published OpenAPI
 * document is proven against real responses.
 */
import {
  addDays,
  type Interval,
  localDate,
  localMidnight,
  mergeWindows,
  outageBuckets,
  outageIntervals,
  outageSummary,
  overlapMs,
  plannedWindows,
  planVsFact,
  scheduleChangeStats,
  union,
  voltageRollup,
  voltageSummary,
  weeklyHeatmap,
} from "@svitlo/domain";
import type { Store } from "@svitlo/storage";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Bus } from "../runtime/bus.ts";
import type { Clock } from "../runtime/clock.ts";
import { lastFixedSchedule } from "../services/schedule.ts";
import type { SiteStateStore } from "../services/state.ts";
import { NO_WEATHER, type WeatherNow } from "../services/weather.ts";
import type { WrappedService } from "../services/wrapped.ts";
import { defaultSite, type SiteConfig } from "../sites-config.ts";
import { AnswerCache } from "./answers.ts";
import {
  HISTORY_TTL_MS,
  openApiDocument,
  type RangeQuery,
  type ResponseOf,
  type RouteContract,
  type Routes,
  routes,
} from "./contract.ts";
import { dayScheduleView, dayView, stateView, widgetView } from "./views.ts";

export type ApiDeps = {
  /** The live list: a building created by its owner shows up at once. */
  sites: readonly SiteConfig[];
  state: SiteStateStore;
  store: Store;
  clock: Clock;
  bus: Bus;
  /** The weather now (Open-Meteo); absent: nothing falls. */
  weather?: () => WeatherNow;
  /** «Світловий рік»: a building's last 365 days, counted once a day. */
  wrapped: WrappedService;
  /** Validate every response against its schema (tests). */
  strict?: boolean;
};

const DAY = 86_400_000;
/** Kept history answers: «Історія» asks 18 different ones about a building a day (6 × 3 periods). */
const HISTORY_ANSWERS_MAX = 200;
export const MAX_RANGE_DAYS = 400;
export const MAX_HOURLY_RANGE_DAYS = 31;

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message?: string) {
    super(message ?? code);
    this.status = status;
    this.code = code;
  }
}

type Input<R> = {
  params: R extends { params: infer P extends z.ZodType } ? z.infer<P> : Record<string, never>;
  query: R extends { query: infer Q extends z.ZodType } ? z.infer<Q> : Record<string, never>;
};

type Range = { from: string; to: string; range: Interval; days: number };

/** Inclusive local dates → [first midnight, midnight after the last day). */
export function dateRange(
  query: z.infer<typeof RangeQuery>,
  tz: string,
  now: number,
  maxDays = MAX_RANGE_DAYS,
): Range {
  const to = query.to ?? localDate(now, tz);
  const from = query.from ?? addDays(to, -29);
  if (from > to) throw new ApiError(400, "invalid_range", "`from` is after `to`");
  const days = Math.round((Date.parse(to) - Date.parse(from)) / DAY) + 1;
  if (days > maxDays)
    throw new ApiError(400, "invalid_range", `The range is limited to ${maxDays} days`);
  return {
    from,
    to,
    days,
    range: { start: localMidnight(from, tz), end: localMidnight(addDays(to, 1), tz) },
  };
}

export function registerApi(app: FastifyInstance, deps: ApiDeps): void {
  const { state, store, clock, bus } = deps;
  const sites = { has: (id: string) => deps.sites.some((s) => s.id === id) };
  const openapi = openApiDocument();

  function bind<K extends keyof Routes>(
    key: K,
    handler: (input: Input<Routes[K]>, now: number) => ResponseOf<K>,
  ): void {
    const route = routes[key] as RouteContract;
    const url = route.path.replace(/\{(\w+)\}/g, ":$1");
    app.get(url, async (request, reply) => {
      try {
        const params = route.params ? route.params.safeParse(request.params) : null;
        if (params && !params.success) throw new ApiError(404, "unknown_site");
        const siteId = (params?.data as { siteId?: string } | undefined)?.siteId;
        if (siteId !== undefined && !sites.has(siteId)) throw new ApiError(404, "unknown_site");
        const query = route.query ? route.query.safeParse(request.query) : null;
        if (query && !query.success)
          throw new ApiError(400, "invalid_query", z.prettifyError(query.error));
        const input = { params: params?.data ?? {}, query: query?.data ?? {} } as Input<Routes[K]>;
        const result = handler(input, clock.now());
        if (deps.strict) route.response.parse(result);
        return result;
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        return reply.code(error.status).send({
          error: error.code,
          ...(error.message !== error.code ? { message: error.message } : {}),
        });
      }
    });
  }

  // History is counted once for all its readers (contract.ts tells them so). An outage and a
  // schedule are stored before their event, so an answer counted after it has them.
  const history = new AnswerCache({
    ttlMs: HISTORY_TTL_MS,
    max: HISTORY_ANSWERS_MAX,
    now: () => clock.now(),
  });
  bus.on("power.changed", (e) => history.drop(e.siteId));
  bus.on("power.false-alarm", (e) => history.drop(e.siteId));
  bus.on("schedule.updated", (e) => {
    if (e.changed) history.drop(e.siteId);
  });

  function bindHistory<
    K extends "summary" | "daily" | "heatmap" | "planVsFact" | "voltage" | "scheduleChanges",
  >(key: K, handler: (input: Input<Routes[K]>, now: number) => ResponseOf<K>): void {
    bind(key, (input, now) =>
      history.get(input.params.siteId, `${key} ${JSON.stringify(input.query)}`, () =>
        handler(input, now),
      ),
    );
  }

  const site = (siteId: string) => deps.sites.find((s) => s.id === siteId) as SiteConfig;
  const siteView = (s: SiteConfig) => ({
    id: s.id,
    name: s.name,
    tz: s.tz,
    yasnoGroup: s.yasno.group,
    hasPlug: s.plug !== null,
    access: s.access,
    scene: s.scene,
  });
  const records = (siteId: string, range: Interval) => store.outages.list(siteId, range);

  bind("sites", () => ({
    sites: deps.sites.filter((s) => s.access === "public").map(siteView),
    defaultSiteId: defaultSite(deps.sites)?.id ?? null,
  }));
  bind("site", ({ params }) => siteView(site(params.siteId)));

  bind("state", ({ params }, now) => stateView(state, params.siteId, now));

  bind("widget", ({ params }, now) => widgetView(state, store, params.siteId, now));

  bind("schedule", ({ params, query }, now) => {
    const date = query.date ?? localDate(now, site(params.siteId).tz);
    return dayScheduleView(state, store, params.siteId, date, now);
  });

  bind("day", ({ params, query }, now) => dayView(state, store, params.siteId, query.date, now));

  bind("outages", ({ params, query }, now) => {
    const { range } = dateRange(query, site(params.siteId).tz, now);
    return {
      siteId: params.siteId,
      range,
      outages: records(params.siteId, range)
        .filter((o) => !o.falseAlarm)
        .map((o) => ({ start: o.start, end: o.end, durationMs: (o.end ?? now) - o.start })),
    };
  });

  bindHistory("summary", ({ params, query }, now) => {
    const { range } = dateRange(query, site(params.siteId).tz, now);
    return {
      siteId: params.siteId,
      range,
      ...outageSummary(records(params.siteId, range), { range, now }),
    };
  });

  bindHistory("daily", ({ params, query }, now) => {
    const { tz } = site(params.siteId);
    const { range } = dateRange(query, tz, now);
    return {
      siteId: params.siteId,
      range,
      granularity: query.granularity,
      buckets: outageBuckets(records(params.siteId, range), {
        range,
        tz,
        now,
        granularity: query.granularity,
      }),
    };
  });

  /** Planned windows of the range, from the final version of every stored day. */
  const planned = (siteId: string, r: Range) => {
    const days = store.schedules
      .finalDays(siteId, addDays(r.from, -1), r.to)
      .map(({ date, day }) => ({ date, day }));
    return plannedWindows(days, site(siteId).tz);
  };

  bindHistory("heatmap", ({ params, query }, now) => {
    const { tz } = site(params.siteId);
    const r = dateRange(query, tz, now);
    const past = { start: r.range.start, end: Math.max(r.range.start, Math.min(r.range.end, now)) };
    const intervals =
      query.source === "actual"
        ? union(outageIntervals(records(params.siteId, r.range), now))
        : planned(params.siteId, r);
    return {
      siteId: params.siteId,
      range: past,
      source: query.source,
      ...weeklyHeatmap(intervals, { range: past, tz }),
    };
  });

  bindHistory("planVsFact", ({ params, query }, now) => {
    const s = site(params.siteId);
    const r = dateRange(query, s.tz, now);
    const outages = records(params.siteId, r.range);
    const result = planVsFact(planned(params.siteId, r), outages, { range: r.range, now });
    // R15: plans that emergency shutdowns cancelled stay visible next to what really happened.
    const actual = union(outageIntervals(outages, now));
    const past = Math.min(r.range.end, now);
    const cancelledByEmergency = store.schedules
      .finalDays(params.siteId, r.from, r.to)
      .filter(({ day }) => day.status === "EmergencyShutdowns")
      .flatMap(({ date }) => {
        const fixed = lastFixedSchedule(store, s, date);
        if (!fixed) return [];
        return mergeWindows(fixed.outages)
          .filter((w) => w.start < past)
          .map((w) => ({
            date,
            publishedAt: fixed.publishedAt,
            plan: { start: w.start, end: w.end },
            coveredMs: overlapMs(actual, [{ start: w.start, end: Math.min(w.end, past) }]),
          }));
      });
    return { siteId: params.siteId, range: r.range, ...result, cancelledByEmergency };
  });

  bindHistory("voltage", ({ params, query }, now) => {
    const { tz } = site(params.siteId);
    const max = query.granularity === "hour" ? MAX_HOURLY_RANGE_DAYS : MAX_RANGE_DAYS;
    const { range } = dateRange(query, tz, now, max);
    const samples = store.voltage.list(params.siteId, range);
    return {
      siteId: params.siteId,
      range,
      granularity: query.granularity,
      summary: voltageSummary(samples),
      buckets: voltageRollup(samples, { range, tz, granularity: query.granularity }),
    };
  });

  bindHistory("scheduleChanges", ({ params, query }, now) => {
    const { tz } = site(params.siteId);
    const r = dateRange(query, tz, now);
    return {
      siteId: params.siteId,
      ...scheduleChangeStats(store.schedules.versions(params.siteId, r.from, r.to), { tz }),
    };
  });

  bind("wrapped", ({ params }, now) => {
    const year = deps.wrapped.of(params.siteId, now);
    return {
      siteId: params.siteId,
      votes: deps.wrapped.votes(params.siteId),
      ready: year !== null,
      year,
    };
  });

  bind("weather", () => ({
    ...(deps.weather?.() ?? NO_WEATHER),
    source: "open-meteo.com" as const,
  }));

  bind("openapi", () => openapi);
}
