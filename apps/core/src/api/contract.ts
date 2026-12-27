/**
 * Public API contract (v1): every route with its Zod schemas. Handlers are bound in routes.ts;
 * the OpenAPI document (docs/openapi.json) is generated from this file, so the code and the
 * published contract cannot drift apart.
 *
 * Conventions: instants are Unix time in milliseconds, calendar dates are local "YYYY-MM-DD" in the
 * site's time zone, durations are milliseconds. Live data is never cached (Cache-Control: no-store);
 * history is counted anew every HISTORY_TTL_MS, sooner when the building's status changes.
 */
import { SCHEDULE_STATUSES } from "@svitlo/domain";
import { z } from "zod";

/** Contract version: bump the major for breaking changes (new paths under /api/v2). */
export const API_VERSION = "1.10.1";

/** An answer about the history is kept for all its readers this long (routes.ts). */
export const HISTORY_TTL_MS = 5 * 60_000;

const ms = z.number().describe("Unix time, ms");
const duration = z.number().describe("Duration, ms");
const localDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD")
  .describe("Local calendar date, YYYY-MM-DD");
const power = z.enum(["on", "off", "unknown"]);
const noLink = z
  .boolean()
  .describe(
    "true: `power` is unknown because the building has not been heard since `since` (its hub is " +
      "without internet or off) — the light there may be on or off. false with `power` unknown: " +
      "nothing was heard from the building yet (`since` is null)",
  );
const maintenance = z
  .object({ since: ms, until: ms })
  .nullable()
  .describe(
    "«Обслуговування»: the building's owner (or the admin) works on its hub or plug until `until`. " +
      "Nothing is recorded or announced meanwhile; `power` and `since` are as they were when it " +
      "began. Show «Обслуговування» instead of the light. At the end the light comes from the hub " +
      "again (a change is announced like any other)",
  );
const scheduleStatus = z.enum(SCHEDULE_STATUSES);
const interval = z.object({ start: ms, end: ms });
const share = z.number().min(0).max(1);
const lightSplit = z.object({ onMs: duration, offMs: duration });

export const SiteParams = z.object({
  siteId: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]*$/)
    .describe("Site id, e.g. 4u"),
});

export const RangeQuery = z.object({
  from: localDate.optional().describe("First day (default: 29 days before `to`)"),
  to: localDate.optional().describe("Last day, inclusive (default: today)"),
});

export const ErrorBody = z.object({ error: z.string(), message: z.string().optional() });

// ─── views ─────────────────────────────────────────────────────────────────────────────────

export const Site = z.object({
  id: z.string(),
  name: z.string(),
  tz: z.string(),
  yasnoGroup: z.string(),
  hasPlug: z.boolean().describe("A Zigbee plug confirms power and measures voltage"),
  access: z
    .enum(["public", "link"])
    .describe("public: listed; link: only by its address (a private house)"),
  scene: z
    .string()
    .describe(
      "The picture of the main screen: the id of the building's 3D model (`4u`: ЖК 4U, with its window game), or `none`",
    ),
});

export const Hint = z
  .object({
    text: z.string().describe("Plain text"),
    html: z.string().describe("Same text with the schedule link (Telegram HTML)"),
  })
  .describe(
    "Plan hint for the current state: when power returns / when the next outage is; with the " +
      "power unknown: what the schedule says, nothing about the light itself",
  );

export const NextChange = z
  .object({
    kind: z
      .enum(["outage", "restore", "window-in-progress"])
      .describe(
        "outage: next planned outage starts; restore: power is off, the planned window ends; " +
          "window-in-progress: power is on (or unknown) while a planned window runs until `at`",
      ),
    at: ms,
    label: z.string().describe("e.g. «Відключення о 16:00», «Світло за графіком о 20:00»"),
  })
  .describe("Next planned change (by schedule, not a promise)");

export const State = z.object({
  siteId: z.string(),
  now: ms,
  power,
  since: ms
    .nullable()
    .describe("Start of the current power state; with `noLink`: when the building was last heard"),
  noLink,
  maintenance,
  hint: Hint.nullable(),
  next: NextChange.nullable(),
  schedule: z
    .object({
      updatedOn: z.string().nullable().describe("Yasno's update time (ISO)"),
      fetchedAt: ms.nullable(),
    })
    .nullable(),
  voltage: z
    .object({
      value: z.number(),
      at: ms.nullable(),
      level: z
        .enum(["normal", "low", "high"])
        .describe("By the alert thresholds: low below 190 V, high from 245 V"),
    })
    .nullable(),
  lastEspAt: ms.nullable(),
});

export const Segment = z.object({
  start: ms,
  end: ms,
  kind: z.enum(["on", "off", "unknown"]).describe("Planned state"),
  label: z.string().describe("«08:00–12:00»; for unknown days the reason"),
});

export const TimelineDay = z.object({
  date: localDate,
  status: scheduleStatus,
  label: z.string().describe("«Сьогодні, 06.11» / «Завтра, 07.11»"),
  overlay: z
    .enum(["emergency"])
    .nullable()
    .describe(
      "emergency: Yasno declared emergency shutdowns over a schedule published for this day — " +
        "the segments are that schedule, shown under the emergency state; it does not apply. " +
        "An emergency day that never had a schedule is one unknown segment.",
    ),
  note: z.string().nullable().describe("«Діють екстрені відключення · графік не діє»"),
  segments: z.array(Segment),
  totals: z.object({
    past: lightSplit.describe(
      "From midnight to now (the whole day once it is over), by real outages",
    ),
    expected: lightSplit
      .nullable()
      .describe(
        "The whole day: the past as it was plus the plan for the rest. Null when no plan applies " +
          "(emergency shutdowns, no schedule yet).",
      ),
  }),
});

export const Widget = z.object({
  siteId: z.string(),
  name: z.string(),
  now: ms,
  power,
  since: ms.nullable().describe("As in the state"),
  noLink,
  maintenance,
  title: z
    .string()
    .describe("«Світло є» / «Світла немає» / «Стан невідомий» / «Обслуговування хаба»"),
  subtitle: z
    .string()
    .nullable()
    .describe(
      "«уже 3 год. 20 хв.»; with `noLink`: «немає зв'язку з 14:58» (since when); with " +
        "`maintenance`: «до 14:30»",
    ),
  hint: z.string().nullable(),
  next: NextChange.nullable(),
  timeline: z.object({
    start: ms,
    end: ms,
    days: z.array(TimelineDay).describe("Today and tomorrow, 48 hours"),
    actual: z
      .array(z.object({ start: ms, end: ms.nullable() }))
      .describe("Real outages in the timeline so far (end null = ongoing)"),
  }),
  refreshAt: ms.describe("When the widget should be re-rendered at the latest"),
});

export const Weather = z.object({
  precipitation: z
    .number()
    .int()
    .min(0)
    .max(3)
    .describe(
      "How much falls in Kyiv now: 0 nothing (or the weather is not known), 1 light, 2 moderate, " +
        "3 heavy — rain, drizzle and snow alike (the site's 3D buildings are in snow meanwhile)",
    ),
  code: z.number().int().nullable().describe("WMO weather code"),
  temperature: z.number().nullable().describe("°C"),
  at: ms.nullable().describe("The model's 15-minute step it is for"),
  source: z.literal("open-meteo.com").describe("Weather data by Open-Meteo.com (CC BY 4.0)"),
});

export const PastDay = z.object({
  siteId: z.string(),
  day: TimelineDay,
  actual: z
    .array(z.object({ start: ms, end: ms.nullable() }))
    .describe("Real outages of the day, cut to it (end null = still going on)"),
});

const labelledOutages = z.array(interval.extend({ label: z.string() }));

export const DaySchedule = z.object({
  siteId: z.string(),
  date: localDate,
  source: z.enum(["live", "history", "none"]),
  status: scheduleStatus,
  updatedOn: z.string().nullable(),
  outages: labelledOutages,
  lastFixed: z
    .object({
      publishedAt: ms.describe("When that version was fetched from Yasno"),
      outages: labelledOutages,
    })
    .nullable()
    .describe(
      "Only for EmergencyShutdowns: the last schedule published for this day before the " +
        "emergency (null when the day never had one)",
    ),
});

export const Outages = z.object({
  siteId: z.string(),
  range: interval,
  outages: z.array(
    z.object({ start: ms, end: ms.nullable().describe("null = ongoing"), durationMs: duration }),
  ),
});

const summaryFields = {
  durationMs: duration,
  offMs: duration,
  onMs: duration,
  offShare: share,
  outages: z.number().int().describe("Outages that started inside the range"),
  longestOutageMs: duration,
  averageOutageMs: duration,
  longestLightOnMs: duration,
};

export const Summary = z.object({
  siteId: z.string(),
  range: interval,
  ...summaryFields,
});

export const Buckets = z.object({
  siteId: z.string(),
  range: interval,
  granularity: z.enum(["day", "week", "month"]),
  buckets: z.array(
    z.object({
      key: z.string().describe("2026-11-06 | 2026-W45 | 2026-11"),
      start: ms,
      end: ms,
      durationMs: duration,
      offMs: duration,
      offShare: share,
      outages: z.number().int(),
      longestOutageMs: duration,
    }),
  ),
});

export const Heatmap = z.object({
  siteId: z.string(),
  range: interval,
  source: z.enum(["actual", "planned"]),
  offMs: z.array(z.array(duration)).describe("[weekday 0=Mon..6][hour 0..23]"),
  totalMs: z.array(z.array(duration)),
  share: z.array(z.array(share.nullable())),
});

export const PlanVsFact = z.object({
  siteId: z.string(),
  range: interval,
  matches: z.array(
    z.object({
      plan: interval,
      actual: z.array(interval),
      startDeviationMs: z.number().nullable().describe("Actual start − planned start"),
      endDeviationMs: z.number().nullable().describe("Actual end − planned end"),
      coveredMs: duration,
    }),
  ),
  unplanned: z.array(interval),
  cancelledByEmergency: z
    .array(
      z.object({
        date: localDate,
        publishedAt: ms,
        plan: interval,
        coveredMs: duration.describe("Time of the window that really was without power"),
      }),
    )
    .describe(
      "Windows of schedules that emergency shutdowns replaced. They are not part of the plan " +
        "above (it did not apply), so outages on those days count as unplanned.",
    ),
  totals: z.object({
    plannedMs: duration,
    actualMs: duration,
    overlapMs: duration,
    offScheduleMs: duration,
    plannedButLightMs: duration,
    executedShare: share.nullable(),
    windows: z.number().int(),
    executedWindows: z.number().int(),
    averageStartDeviationMs: z.number().nullable(),
    averageEndDeviationMs: z.number().nullable(),
    outcomes: z
      .object({
        asPlanned: z.number().int().describe("Back within 15 minutes of the planned end"),
        returnedEarly: z.number().int(),
        returnedLate: z.number().int(),
        noOutage: z.number().int().describe("The window passed without an outage"),
        averageEarlyMs: duration.nullable(),
        averageLateMs: duration.nullable(),
      })
      .describe("Finished windows by how they went; a window in progress is not judged yet"),
  }),
});

export const Voltage = z.object({
  siteId: z.string(),
  range: interval,
  granularity: z.enum(["hour", "day", "week", "month"]),
  summary: z.object({
    count: z
      .number()
      .int()
      .describe("Readings while there was power (50 V or less means an outage and is left out)"),
    min: z.number().nullable(),
    max: z.number().nullable(),
    avg: z.number().nullable(),
    below: z.number().int().describe("Readings below 207 V"),
    above: z.number().int().describe("Readings above 253 V"),
    belowShare: share,
    aboveShare: share,
  }),
  buckets: z.array(
    z.object({
      key: z.string(),
      start: ms,
      end: ms,
      count: z.number().int(),
      min: z.number(),
      max: z.number(),
      avg: z.number(),
    }),
  ),
});

export const ScheduleChanges = z.object({
  siteId: z.string(),
  days: z.array(
    z.object({
      date: localDate,
      versions: z.number().int(),
      changesAfterPublish: z.number().int(),
      firstPublishedAt: ms.nullable(),
      publishLeadMs: z.number().nullable().describe("How long before the day it was published"),
      finalStatus: scheduleStatus,
      hadEmergency: z.boolean(),
    }),
  ),
  totals: z.object({
    days: z.number().int(),
    publishedDays: z.number().int(),
    changedDays: z.number().int().describe("Days changed after the first publication"),
    totalChanges: z.number().int(),
    emergencyDays: z.number().int(),
    medianPublishLeadMs: z.number().nullable(),
  }),
});

const stretch = z.object({ start: ms, end: ms, ms: duration });
const lightMonth = z.object({
  key: z.string().describe("2026-09"),
  days: z.number().int().describe("Its days inside the range"),
  onShare: share,
  offMs: duration,
});

const tally = z.record(z.string(), z.number().int()).describe("Answer → how many chose it");

export const Wrapped = z.object({
  siteId: z.string(),
  votes: z
    .object({ month: tally, hour: tally, rescue: tally })
    .describe(
      "Answers to the story's questions (anonymous, one per reader): month — the brightest month: " +
        "its key; hour — when the light came back most often: night | morning | day | evening; rescue — " +
        "what helped through the outages: powerbank | station | candles | cafe. Voted with POST " +
        "/api/v1/sites/{siteId}/wrapped/votes {question, choice, voter}",
    ),
  ready: z
    .boolean()
    .describe("false: the building has been watched for less than 60 days, no story yet"),
  year: z
    .object({
      from: localDate.describe("First day"),
      to: localDate.describe("Last day, inclusive (yesterday)"),
      days: z.number().int(),
      range: interval,
      onMs: duration,
      offMs: duration,
      onShare: share,
      outages: z.number().int().describe("Outages that began inside the range"),
      returns: z.number().int().describe("Times the light came back inside the range"),
      lightDays: z.number().int().describe("Days without a minute of outage"),
      dayLight: z
        .array(share)
        .describe("Every day in order: its share with light, rounded down to hundredths"),
      months: z.array(lightMonth),
      brightestMonth: lightMonth
        .nullable()
        .describe("The month with the most light, of those with at least 20 days in the range"),
      brightSeason: z
        .object({
          from: z.string(),
          to: z.string(),
          months: z.number().int(),
          onShare: share,
        })
        .nullable()
        .describe("The longest run of three or more such months with at least 97 % light"),
      longestLight: stretch.nullable(),
      longestOutage: stretch.nullable().describe("Of the outages that began inside the range"),
      shortestOutage: stretch.nullable().describe("Of the finished ones that began inside"),
      quickOutages: z.number().int().describe("Finished outages shorter than 30 minutes"),
      weekdays: z.array(z.object({ offMs: duration, totalMs: duration })).describe("Monday…Sunday"),
      quietestWeekday: z.number().int().nullable().describe("0 = Monday"),
      busiestWeekday: z.number().int().nullable(),
      offHours: z.array(z.number().int()).describe("Outages that began at each local hour 0…23"),
      returnHours: z.array(z.number().int()).describe("Returns of the light at each local hour"),
      offPeakHour: z
        .number()
        .int()
        .nullable()
        .describe("First hour of the two-hour window when outages began most often"),
      returnPeakHour: z
        .number()
        .int()
        .nullable()
        .describe("First hour of the two-hour window when the light came back most often"),
      plan: z
        .object({
          windows: z.number().int(),
          asPlanned: z.number().int(),
          returnedEarly: z.number().int(),
          returnedLate: z.number().int(),
          noOutage: z.number().int(),
          averageEarlyMs: duration.nullable(),
        })
        .nullable()
        .describe("How the planned windows went (null: no schedule)"),
    })
    .nullable(),
});

// ─── routes ────────────────────────────────────────────────────────────────────────────────

export type RouteContract = {
  method: "GET";
  /** OpenAPI style: /api/v1/sites/{siteId} */
  path: string;
  summary: string;
  description?: string;
  tag: "sites" | "analytics" | "meta";
  params?: z.ZodObject;
  query?: z.ZodObject;
  response: z.ZodType;
  /** Streams text/event-stream instead of JSON (documentation only). */
  stream?: true;
};

const GranularityQuery = RangeQuery.extend({
  granularity: z.enum(["day", "week", "month"]).default("day"),
});

export const routes = {
  sites: {
    method: "GET",
    path: "/api/v1/sites",
    summary: "Public buildings and the one new visitors see",
    tag: "sites",
    response: z.object({
      sites: z.array(Site),
      defaultSiteId: z.string().nullable().describe("The building of svitlo4u.info/ (ЖК 4U)"),
    }),
  },
  site: {
    method: "GET",
    path: "/api/v1/sites/{siteId}",
    summary: "One building, public or only by link",
    tag: "sites",
    params: SiteParams,
    response: Site,
  },
  state: {
    method: "GET",
    path: "/api/v1/sites/{siteId}/state",
    summary: "Current power state with the plan hint",
    tag: "sites",
    params: SiteParams,
    response: State,
  },
  events: {
    method: "GET",
    path: "/api/v1/sites/{siteId}/events",
    summary: "Live updates (Server-Sent Events)",
    description:
      "text/event-stream. On connect: `state` (same body as /state). Then: `state` after every " +
      "change (also when the building falls silent and `power` becomes unknown with `noLink`, " +
      "and when it is heard again: no `power` event for these), " +
      "`power` {state, at, detectedAt, approximate}, `false-alarm` {outageStartedAt}, " +
      "`schedule` {kind, title, body, …}, `reminder` {kind, leadMinutes, start, end, power}, " +
      "`voltage` {t, voltage}, `voltage-alert` {kind: low|high, critical, voltage, since} " +
      "(below 190 V or from 245 V, confirmed within a minute; critical: below 170 V, possibly as " +
      "a second alert of the episode; none in the first 2 minutes after the power returns), " +
      "`voltage-stabilized` {kind, voltage, since, at} (2 minutes back to normal). Comment lines every 25 s keep the stream open. No replay: a " +
      "reconnecting client gets a fresh `state`.",
    tag: "sites",
    params: SiteParams,
    response: State,
    stream: true,
  },
  widget: {
    method: "GET",
    path: "/api/v1/sites/{siteId}/widget",
    summary: "Everything a home-screen widget shows, with ready labels",
    tag: "sites",
    params: SiteParams,
    response: Widget,
  },
  schedule: {
    method: "GET",
    path: "/api/v1/sites/{siteId}/schedule",
    summary: "Planned outages of one day (live for today/tomorrow, history otherwise)",
    tag: "sites",
    params: SiteParams,
    query: z.object({ date: localDate.optional().describe("Default: today") }),
    response: DaySchedule,
  },
  day: {
    method: "GET",
    path: "/api/v1/sites/{siteId}/day",
    summary: "One day as the timeline draws it: its plan and its real outages (e.g. yesterday)",
    tag: "sites",
    params: SiteParams,
    query: z.object({ date: localDate }),
    response: PastDay,
  },
  outages: {
    method: "GET",
    path: "/api/v1/sites/{siteId}/outages",
    summary: "Real outages in a date range (false alarms excluded)",
    tag: "sites",
    params: SiteParams,
    query: RangeQuery,
    response: Outages,
  },
  summary: {
    method: "GET",
    path: "/api/v1/sites/{siteId}/analytics/summary",
    summary: "Totals for a date range",
    tag: "analytics",
    params: SiteParams,
    query: RangeQuery,
    response: Summary,
  },
  daily: {
    method: "GET",
    path: "/api/v1/sites/{siteId}/analytics/daily",
    summary: "Outage time per day, week or month",
    tag: "analytics",
    params: SiteParams,
    query: GranularityQuery,
    response: Buckets,
  },
  heatmap: {
    method: "GET",
    path: "/api/v1/sites/{siteId}/analytics/heatmap",
    summary: "Share of time without power by weekday and hour",
    tag: "analytics",
    params: SiteParams,
    query: RangeQuery.extend({ source: z.enum(["actual", "planned"]).default("actual") }),
    response: Heatmap,
  },
  planVsFact: {
    method: "GET",
    path: "/api/v1/sites/{siteId}/analytics/plan-vs-fact",
    summary: "Planned windows compared with real outages",
    tag: "analytics",
    params: SiteParams,
    query: RangeQuery,
    response: PlanVsFact,
  },
  voltage: {
    method: "GET",
    path: "/api/v1/sites/{siteId}/analytics/voltage",
    summary: "Mains voltage from the Zigbee plug",
    description: "granularity=hour allows ranges up to 31 days.",
    tag: "analytics",
    params: SiteParams,
    query: RangeQuery.extend({
      granularity: z.enum(["hour", "day", "week", "month"]).default("day"),
    }),
    response: Voltage,
  },
  scheduleChanges: {
    method: "GET",
    path: "/api/v1/sites/{siteId}/analytics/schedule-changes",
    summary: "How often and how late Yasno changed the schedule",
    tag: "analytics",
    params: SiteParams,
    query: RangeQuery,
    response: ScheduleChanges,
  },
  wrapped: {
    method: "GET",
    path: "/api/v1/sites/{siteId}/wrapped",
    summary: "«Світловий рік»: the building's last 365 days in numbers, for its year's story",
    description:
      "Up to yesterday, counted once a day; a building watched for less than a year starts from " +
      "the day after its first record. Fewer than 60 days: `ready` false and `year` null.",
    tag: "analytics",
    params: SiteParams,
    response: Wrapped,
  },
  weather: {
    method: "GET",
    path: "/api/v1/weather",
    summary: "Whether anything falls from the sky in Kyiv now (Open-Meteo, every 15 minutes)",
    tag: "meta",
    response: Weather,
  },
  openapi: {
    method: "GET",
    path: "/api/v1/openapi.json",
    summary: "This document",
    tag: "meta",
    response: z.record(z.string(), z.unknown()),
  },
} satisfies Record<string, RouteContract>;

export type Routes = typeof routes;
export type ResponseOf<K extends keyof Routes> = z.infer<Routes[K]["response"]>;

/** OpenAPI 3.1 document built from the routes above. */
export function openApiDocument(): Record<string, unknown> {
  const jsonSchema = (schema: z.ZodType, io: "input" | "output") => {
    const { $schema: _, ...rest } = z.toJSONSchema(schema, { io, target: "draft-2020-12" });
    return rest;
  };
  const parameters = (where: "path" | "query", schema: z.ZodObject | undefined) =>
    Object.entries(schema?.shape ?? {}).map(([name, field]) => {
      const fieldSchema = jsonSchema(field as z.ZodType, "input");
      const { description, ...rest } = fieldSchema as { description?: string };
      return {
        name,
        in: where,
        required: where === "path" || !(field as z.ZodType).safeParse(undefined).success,
        ...(description ? { description } : {}),
        schema: rest,
      };
    });
  const error = (description: string) => ({
    description,
    content: { "application/json": { schema: jsonSchema(ErrorBody, "output") } },
  });

  const paths: Record<string, Record<string, unknown>> = {};
  for (const [operationId, route] of Object.entries(routes) as [string, RouteContract][]) {
    const params = [...parameters("path", route.params), ...parameters("query", route.query)];
    const contentType = route.stream ? "text/event-stream" : "application/json";
    paths[route.path] = {
      [route.method.toLowerCase()]: {
        operationId,
        tags: [route.tag],
        summary: route.summary,
        ...(route.description ? { description: route.description } : {}),
        ...(params.length > 0 ? { parameters: params } : {}),
        responses: {
          "200": {
            description: route.stream ? "Event stream (first event: state)" : "OK",
            content: { [contentType]: { schema: jsonSchema(route.response, "output") } },
          },
          ...(route.query ? { "400": error("Invalid query") } : {}),
          ...(route.params ? { "404": error("Unknown site") } : {}),
          "429": error("Too many requests (see Retry-After)"),
        },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "svitlo4u API",
      version: API_VERSION,
      description:
        "Power state, outage schedules and analytics. Instants are Unix ms, dates are local " +
        "YYYY-MM-DD in the site's time zone, durations are ms. Responses are sent with " +
        "Cache-Control: no-store; history is counted anew every 5 minutes (see the analytics tag).",
    },
    servers: [{ url: "https://svitlo4u.info" }],
    tags: [
      { name: "sites", description: "Live state and schedules" },
      {
        name: "analytics",
        description:
          "History. The same numbers for every reader: counted anew when they are 5 minutes old, or " +
          "at once when the light goes out or comes back, or the schedule changes.",
      },
      { name: "meta" },
    ],
    paths,
  };
}
