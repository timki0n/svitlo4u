import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KYIV_TZ, parseDay, zonedToEpoch } from "@svitlo/domain";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Core, type CoreDeps, startCore } from "../app.ts";
import { OPENAPI_PATH, renderOpenApi } from "../cli/openapi.ts";
import { loadConfig } from "../config.ts";
import { ManualClock } from "../runtime/clock.ts";
import { routes } from "./contract.ts";

const at = (date: string, hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return zonedToEpoch(date, h * 60 + m, KYIV_TZ);
};
const NOW = at("2026-11-10", "13:00");

const slot = (from: string, to: string) => {
  const minutes = (t: string) => {
    const [h, m] = t.split(":").map(Number) as [number, number];
    return h * 60 + m;
  };
  return { start: minutes(from), end: minutes(to), type: "Definite" };
};
const yasnoDay = (date: string, slots: ReturnType<typeof slot>[]) => ({
  slots,
  date: `${date}T00:00:00+02:00`,
  status: "ScheduleApplies",
});
// Today 08–12 and 20–24, tomorrow 00–02 and 10–14: the evening window crosses midnight.
const YASNO = JSON.stringify({
  "12.1": {
    today: yasnoDay("2026-11-10", [slot("08:00", "12:00"), slot("20:00", "24:00")]),
    tomorrow: yasnoDay("2026-11-11", [slot("00:00", "02:00"), slot("10:00", "14:00")]),
    updatedOn: "2026-11-09T18:00:00+00:00",
  },
});
let yasnoBody = YASNO;
const fakeYasno = async () =>
  new Response(yasnoBody, { status: 200, headers: { "content-type": "application/json" } });

const SITES = `
sites:
  - id: 4u
    name: ЖК 4U
    yasno: { region: 25, dso: 902, group: "12.1" }
    devices:
      - { id: esp-4u, kind: esp, transport: udp, secretEnv: ESP_4U_SECRET }
      - { id: 4u-plug, kind: plug, zigbeeName: 4u-plug }
`;

let dir: string;
let core: Core | null = null;
let clock: ManualClock;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "svitlo-api-"));
  clock = new ManualClock(NOW);
  yasnoBody = YASNO;
});
afterEach(async () => {
  await core?.stop();
  core = null;
  rmSync(dir, { recursive: true, force: true });
});

async function start(env: Record<string, string> = {}, extra: Partial<CoreDeps> = {}) {
  writeFileSync(join(dir, "sites.yaml"), SITES);
  core = await startCore(
    {
      ...loadConfig({ LOG_LEVEL: "silent", ...env }),
      dbPath: join(dir, "core.db"),
      sitesPath: join(dir, "sites.yaml"),
      udpPort: 0,
    },
    {
      clock,
      env: { ESP_4U_SECRET: "s" },
      fetch: fakeYasno,
      listen: false,
      strictApi: true,
      ...extra,
    },
  );
  const c = core;
  for (let i = 0; i < 200 && !c.state.get("4u").schedule; i++)
    await new Promise((r) => setTimeout(r, 5));
  expect(c.state.get("4u").schedule).not.toBeNull();
  return c;
}

function outage(c: Core, start: number, end: number, falseAlarm = false) {
  const power = (state: "on" | "off", t: number) =>
    c.store.power.record(
      "4u",
      { type: "power", state, at: t, detectedAt: t, reason: "probe-timeout", approximate: false },
      t,
    );
  power("off", start);
  if (falseAlarm) {
    c.store.power.record(
      "4u",
      { type: "false-alarm", outageStartedAt: start, detectedAt: end },
      end,
    );
  } else {
    power("on", end);
  }
}

/** History: three days of outages and schedules, a false alarm and some voltage readings. */
function seed(c: Core) {
  const day = (date: string) =>
    parseDay({ ...yasnoDay(date, [slot("08:00", "12:00"), slot("20:00", "24:00")]) });
  for (const date of ["2026-11-08", "2026-11-09"]) {
    c.store.schedules.saveIfChanged("4u", date, day(date), at(date, "00:00") - 3_600_000);
  }
  outage(c, at("2026-11-08", "08:10"), at("2026-11-08", "11:50"));
  outage(c, at("2026-11-09", "05:00"), at("2026-11-09", "05:01"), true);
  outage(c, at("2026-11-09", "20:00"), at("2026-11-09", "23:30"));
  outage(c, at("2026-11-10", "08:05"), at("2026-11-10", "12:10"));
  c.store.voltage.add("4u", [
    { t: at("2026-11-09", "10:00"), voltage: 228 },
    { t: at("2026-11-09", "10:30"), voltage: 204 },
    { t: at("2026-11-10", "12:30"), voltage: 231 },
  ]);
  c.state.update("4u", { power: "on", since: at("2026-11-10", "12:10") });
}

const get = async (c: Core, url: string, headers: Record<string, string> = {}) => {
  const response = await c.app.inject({ method: "GET", url, headers });
  return { status: response.statusCode, headers: response.headers, body: response.json() };
};

describe("API v1", () => {
  it("weather: how much falls in Kyiv now, nothing while it is not known", async () => {
    const c = await start();
    expect(c.weather).toBeNull(); // tests ask Open-Meteo nothing unless they fake it
    expect((await get(c, "/api/v1/weather")).body).toEqual({
      precipitation: 0,
      code: null,
      temperature: null,
      at: null,
      source: "open-meteo.com",
    });
    await c.stop();
    core = null;

    const time = clock.now() - 60_000;
    const rainy = await start(
      {},
      {
        weatherFetch: async () =>
          Response.json({
            current: { time: time / 1000, weather_code: 61, precipitation: 0.1, temperature_2m: 2 },
          }),
      },
    );
    await rainy.weather?.poll();
    expect((await get(rainy, "/api/v1/weather")).body).toEqual({
      precipitation: 1,
      code: 61,
      temperature: 2,
      at: time,
      source: "open-meteo.com",
    });
  });

  it("lists sites; every response is no-store", async () => {
    const c = await start();
    const r = await get(c, "/api/v1/sites");
    expect(r.status).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
    const site = {
      id: "4u",
      name: "ЖК 4U",
      tz: "Europe/Kyiv",
      yasnoGroup: "12.1",
      hasPlug: true,
      access: "public",
      scene: "none",
    };
    expect(r.body).toEqual({ sites: [site], defaultSiteId: "4u" });
    // One building by its address (also one listed only by link).
    expect((await get(c, "/api/v1/sites/4u")).body).toEqual(site);
    expect((await get(c, "/api/v1/sites/nope")).status).toBe(404);
  });

  it("unknown site → 404, bad query → 400 (also no-store)", async () => {
    const c = await start();
    const missing = await get(c, "/api/v1/sites/nope/state");
    expect(missing).toMatchObject({ status: 404, body: { error: "unknown_site" } });
    expect(missing.headers["cache-control"]).toBe("no-store");
    expect((await get(c, "/api/v1/sites/4u/schedule?date=10.11.2026")).status).toBe(400);
    const reversed = await get(c, "/api/v1/sites/4u/outages?from=2026-11-10&to=2026-11-01");
    expect(reversed).toMatchObject({ status: 400, body: { error: "invalid_range" } });
    const tooLong = await get(c, "/api/v1/sites/4u/outages?from=2024-01-01&to=2026-11-10");
    expect(tooLong.status).toBe(400);
  });

  it("state: power, plan hint as plain text and the next planned change", async () => {
    const c = await start();
    seed(c);
    const { body } = await get(c, "/api/v1/sites/4u/state");
    expect(body).toMatchObject({
      siteId: "4u",
      now: NOW,
      power: "on",
      since: at("2026-11-10", "12:10"),
      next: { kind: "outage", at: at("2026-11-10", "20:00"), label: "Відключення о 20:00" },
      schedule: { updatedOn: "2026-11-09T18:00:00+00:00" },
    });
    expect(body.hint.text).toBe("Найближче відключення о 20:00");

    c.state.update("4u", { lastVoltage: 186, lastPlugAt: NOW });
    expect((await get(c, "/api/v1/sites/4u/state")).body.voltage).toEqual({
      value: 186,
      at: NOW,
      level: "low",
    });

    clock.advanceTo(at("2026-11-10", "21:00"));
    c.state.update("4u", { power: "off", since: at("2026-11-10", "20:01") });
    const off = (await get(c, "/api/v1/sites/4u/state")).body;
    // The evening window runs on into tomorrow's 00–02 slot.
    expect(off.next).toEqual({
      kind: "restore",
      at: at("2026-11-11", "02:00"),
      label: "Світло за графіком завтра о 02:00",
    });
    expect(off.hint.html).toContain("<a href=");
    expect(off.hint.text).not.toContain("<");
  });

  it("no link with the building: unknown since it was last heard, the hint is the schedule alone", async () => {
    const c = await start();
    seed(c);
    // Nothing was heard from it yet: unknown without a time.
    c.state.update("4u", { power: "unknown", since: null });
    const never = (await get(c, "/api/v1/sites/4u/state")).body;
    expect(never).toMatchObject({ power: "unknown", since: null, noLink: false });
    expect((await get(c, "/api/v1/sites/4u/widget")).body).toMatchObject({
      title: "Стан невідомий",
      subtitle: null,
      noLink: false,
    });

    // Heard until 12:40, silent since: the schedule's next outage is still worth telling.
    // (Set again after every jump of the clock: this site's own ESP detector has its say on it.)
    const silence = () =>
      c.state.update("4u", { power: "unknown", since: at("2026-11-10", "12:40") });
    silence();
    const silent = (await get(c, "/api/v1/sites/4u/state")).body;
    expect(silent).toMatchObject({
      power: "unknown",
      since: at("2026-11-10", "12:40"),
      noLink: true,
      hint: { text: "Найближче відключення о 20:00" },
      next: { kind: "outage", label: "Відключення о 20:00" },
    });
    expect((await get(c, "/api/v1/sites/4u/widget")).body).toMatchObject({
      power: "unknown",
      noLink: true,
      title: "Стан невідомий",
      subtitle: "немає зв'язку з 12:40",
    });

    // Inside a planned window nothing is said of the light («світло може зникнути» would be a guess).
    clock.advanceTo(at("2026-11-10", "21:00"));
    silence();
    const inWindow = (await get(c, "/api/v1/sites/4u/state")).body;
    expect(inWindow.hint.text).toBe("За графіком зараз відключення до 02:00.");
    expect(inWindow.next).toEqual({
      kind: "window-in-progress",
      at: at("2026-11-11", "02:00"),
      label: "За графіком відключення до 02:00",
    });

    // Silent for days: the day goes with the time.
    clock.advanceTo(at("2026-11-11", "09:00"));
    silence();
    expect((await get(c, "/api/v1/sites/4u/widget")).body.subtitle).toBe(
      "немає зв'язку з учора, 12:40",
    );
    clock.advanceTo(at("2026-11-13", "09:00"));
    silence();
    expect((await get(c, "/api/v1/sites/4u/widget")).body.subtitle).toBe(
      "немає зв'язку з 10.11, 12:40",
    );
  });

  it("widget: ready labels, a 48-hour timeline split by day, real outages and refresh time", async () => {
    const c = await start();
    seed(c);
    const { body } = await get(c, "/api/v1/sites/4u/widget");
    expect(body).toMatchObject({
      title: "Світло є",
      subtitle: "уже 50 хв.",
      hint: "Найближче відключення о 20:00",
      next: { kind: "outage", label: "Відключення о 20:00" },
      refreshAt: NOW + 15 * 60_000,
    });
    const days = body.timeline.days as {
      label: string;
      segments: { kind: string; label: string }[];
    }[];
    expect(days.map((d) => d.label)).toEqual(["Сьогодні, 10.11", "Завтра, 11.11"]);
    expect(days[0]?.segments.map((s) => `${s.kind} ${s.label}`)).toEqual([
      "on 00:00–08:00",
      "off 08:00–12:00",
      "on 12:00–20:00",
      "off 20:00–24:00",
    ]);
    expect(days[1]?.segments.map((s) => `${s.kind} ${s.label}`)).toEqual([
      "off 00:00–02:00",
      "on 02:00–10:00",
      "off 10:00–14:00",
      "on 14:00–24:00",
    ]);
    expect(body.timeline.actual).toEqual([
      { start: at("2026-11-10", "08:05"), end: at("2026-11-10", "12:10") },
    ]);
    // So far by fact (08:05–12:10 without light), the rest by the plan (20:00–24:00).
    const MIN = 60_000;
    expect(body.timeline.days[0].totals).toEqual({
      past: { onMs: 535 * MIN, offMs: 245 * MIN },
      expected: { onMs: 955 * MIN, offMs: 485 * MIN },
    });
    expect(body.timeline.days[1].totals).toEqual({
      past: { onMs: 0, offMs: 0 },
      expected: { onMs: 18 * 60 * MIN, offMs: 6 * 60 * MIN },
    });

    clock.advanceTo(at("2026-11-10", "19:50"));
    expect((await get(c, "/api/v1/sites/4u/widget")).body.refreshAt).toBe(
      at("2026-11-10", "20:00"),
    );
  });

  it("schedule of a day: live for today and tomorrow, history for the past", async () => {
    const c = await start();
    seed(c);
    const today = (await get(c, "/api/v1/sites/4u/schedule")).body;
    expect(today).toMatchObject({ date: "2026-11-10", source: "live", status: "ScheduleApplies" });
    expect(today.outages.map((o: { label: string }) => o.label)).toEqual([
      "08:00–12:00",
      "20:00–24:00",
    ]);
    const tomorrow = (await get(c, "/api/v1/sites/4u/schedule?date=2026-11-11")).body;
    expect(tomorrow.outages.map((o: { label: string }) => o.label)).toEqual([
      "00:00–02:00",
      "10:00–14:00",
    ]);
    expect((await get(c, "/api/v1/sites/4u/schedule?date=2026-11-08")).body).toMatchObject({
      source: "history",
      outages: [{ label: "08:00–12:00" }, { label: "20:00–24:00" }],
    });
    expect((await get(c, "/api/v1/sites/4u/schedule?date=2025-01-01")).body).toMatchObject({
      source: "none",
      status: "Unknown",
      outages: [],
    });
  });

  it("a past day as the timeline draws it: its plan, its real outages, totals by fact («Вчора»)", async () => {
    const c = await start();
    seed(c);
    const { status, body } = await get(c, "/api/v1/sites/4u/day?date=2026-11-09");
    expect(status).toBe(200);
    expect(body.day).toMatchObject({
      date: "2026-11-09",
      status: "ScheduleApplies",
      label: "Вчора, 09.11",
      overlay: null,
    });
    expect(
      body.day.segments.map((s: { kind: string; label: string }) => `${s.kind} ${s.label}`),
    ).toEqual(["on 00:00–08:00", "off 08:00–12:00", "on 12:00–20:00", "off 20:00–24:00"]);
    // The false alarm at 05:00 is not an outage.
    expect(body.actual).toEqual([
      { start: at("2026-11-09", "20:00"), end: at("2026-11-09", "23:30") },
    ]);
    const MIN = 60_000;
    expect(body.day.totals.past).toEqual({ onMs: 1230 * MIN, offMs: 210 * MIN });

    // A day with no schedule kept: still its facts, over one unknown segment.
    const old = (await get(c, "/api/v1/sites/4u/day?date=2025-01-01")).body;
    expect(old.day).toMatchObject({ status: "Unknown", label: "01.01" });
    expect(old.day.segments).toHaveLength(1);
    expect(old.actual).toEqual([]);
    expect((await get(c, "/api/v1/sites/4u/day")).status).toBe(400);
  });

  it("outages and summary exclude false alarms", async () => {
    const c = await start();
    seed(c);
    const range = "from=2026-11-08&to=2026-11-10";
    const { body } = await get(c, `/api/v1/sites/4u/outages?${range}`);
    expect(body.range).toEqual({
      start: at("2026-11-08", "00:00"),
      end: at("2026-11-11", "00:00"),
    });
    expect(body.outages.map((o: { durationMs: number }) => o.durationMs / 60_000)).toEqual([
      220, 210, 245,
    ]);
    const summary = (await get(c, `/api/v1/sites/4u/analytics/summary?${range}`)).body;
    expect(summary).toMatchObject({ outages: 3, offMs: (220 + 210 + 245) * 60_000 });
  });

  it("«Світловий рік»: no story while the building is watched for less than 60 days", async () => {
    const c = await start();
    seed(c);
    expect((await get(c, "/api/v1/sites/4u/wrapped")).body).toEqual({
      siteId: "4u",
      votes: { month: {}, hour: {}, rescue: {} },
      ready: false,
      year: null,
    });
    expect((await get(c, "/api/v1/sites/nope/wrapped")).status).toBe(404);
  });

  it("«Світловий рік»: from the day after the first record up to yesterday", async () => {
    const c = await start();
    seed(c);
    outage(c, at("2026-03-01", "10:00"), at("2026-03-01", "12:00"));
    const { status, body } = await get(c, "/api/v1/sites/4u/wrapped");
    expect(status).toBe(200);
    expect(body.ready).toBe(true);
    // Today's outage waits for tomorrow; the false alarm never counts.
    expect(body.year).toMatchObject({
      from: "2026-03-02",
      to: "2026-11-09",
      days: 253,
      outages: 2,
      returns: 2,
      lightDays: 251,
      offMs: (220 + 210) * 60_000,
    });
    expect(body.year.dayLight).toHaveLength(253);
    // Nov 9: the light came back half an hour before the planned 24:00.
    expect(body.year.plan).toMatchObject({ windows: 4, asPlanned: 1, returnedEarly: 1 });
  });

  it("daily buckets, heatmap, plan vs fact, voltage and schedule changes", async () => {
    const c = await start();
    seed(c);
    const range = "from=2026-11-08&to=2026-11-10";
    const daily = (await get(c, `/api/v1/sites/4u/analytics/daily?${range}`)).body;
    expect(daily.buckets.map((b: { key: string; outages: number }) => [b.key, b.outages])).toEqual([
      ["2026-11-08", 1],
      ["2026-11-09", 1],
      ["2026-11-10", 1],
    ]);
    const weekly = (await get(c, `/api/v1/sites/4u/analytics/daily?${range}&granularity=week`))
      .body;
    expect(weekly.buckets.map((b: { key: string }) => b.key)).toEqual(["2026-W45", "2026-W46"]);

    for (const source of ["actual", "planned"]) {
      const heatmap = (await get(c, `/api/v1/sites/4u/analytics/heatmap?${range}&source=${source}`))
        .body;
      expect(heatmap.offMs).toHaveLength(7);
      expect(heatmap.offMs[0]).toHaveLength(24);
    }

    const pvf = (await get(c, `/api/v1/sites/4u/analytics/plan-vs-fact?${range}`)).body;
    expect(pvf.totals).toMatchObject({ windows: 5, executedWindows: 3 });
    // All five windows are over: −10 min is on time, two passed without an outage.
    const o = pvf.totals.outcomes;
    expect(o.asPlanned + o.returnedEarly + o.returnedLate + o.noOutage).toBe(5);
    expect(o.noOutage).toBe(2);
    expect(pvf.matches[0]).toMatchObject({
      plan: { start: at("2026-11-08", "08:00"), end: at("2026-11-08", "12:00") },
      startDeviationMs: 10 * 60_000,
      endDeviationMs: -10 * 60_000,
    });

    const voltage = (await get(c, `/api/v1/sites/4u/analytics/voltage?${range}`)).body;
    expect(voltage.summary).toMatchObject({ count: 3, min: 204, max: 231, below: 1 });
    expect(voltage.buckets.map((b: { key: string }) => b.key)).toEqual([
      "2026-11-09",
      "2026-11-10",
    ]);
    const hourly = await get(
      c,
      "/api/v1/sites/4u/analytics/voltage?from=2026-09-01&to=2026-11-10&granularity=hour",
    );
    expect(hourly.status).toBe(400);

    const changes = (await get(c, `/api/v1/sites/4u/analytics/schedule-changes?${range}`)).body;
    expect(changes.days.map((d: { date: string }) => d.date)).toEqual([
      "2026-11-08",
      "2026-11-09",
      "2026-11-10",
    ]);
  });

  describe("history is counted once for all its readers", () => {
    const range = "from=2026-11-08&to=2026-11-10";
    const ask = async (c: Core, what: string, days = range) =>
      (await get(c, `/api/v1/sites/4u/analytics/${what}?${days}`)).body;
    /** A reading nothing is told about: only counting anew shows it. */
    const reading = (c: Core, voltage: number) =>
      c.store.voltage.add("4u", [{ t: at("2026-11-08", "09:00") + voltage, voltage }]);
    const lowest = async (c: Core) => (await ask(c, "voltage")).summary.min;
    /** The ESP never reports here: after 20 s the core decides there is no light, then all is quiet. */
    const quiet = async () => {
      const c = await start();
      clock.advanceBy(30_000);
      expect(c.state.get("4u").power).toBe("off");
      seed(c);
      return c;
    };

    it("the same answer for 5 minutes, then a new one", async () => {
      const c = await quiet();
      const first = await ask(c, "voltage");
      expect(first.summary.min).toBe(204);
      reading(c, 180);
      clock.advanceBy(5 * 60_000 - 1);
      expect(await ask(c, "voltage")).toEqual(first);
      clock.advanceBy(1);
      expect(await lowest(c)).toBe(180);
    });

    it("other days are another question; a refused one is refused every time", async () => {
      const c = await start();
      seed(c);
      expect((await ask(c, "summary")).outages).toBe(3);
      expect((await ask(c, "summary", "from=2026-11-10&to=2026-11-10")).outages).toBe(1);
      expect((await ask(c, "daily")).buckets).toHaveLength(3);
      expect((await ask(c, "daily", `${range}&granularity=week`)).buckets).toHaveLength(2);
      const refused = "/api/v1/sites/4u/analytics/summary?from=2026-11-10&to=2026-11-08";
      expect((await get(c, refused)).status).toBe(400);
      expect((await get(c, refused)).status).toBe(400);
    });

    it("the light goes out and comes back: every number at once, not 5 minutes later", async () => {
      const c = await start();
      const power = c.power.get("4u");
      const beat = (up: number) =>
        power?.onHeartbeat({
          siteId: "4u",
          deviceId: "esp-4u",
          t: clock.now(),
          up,
          boot: `b${clock.now() - up * 1000}`,
          resetReason: "poweron",
          transport: "udp",
          remote: "x",
        });
      for (let s = 0; s < 5; s++) {
        clock.advanceBy(1000);
        beat(7200 + s);
      }
      expect((await ask(c, "summary")).outages).toBe(0);
      expect((await ask(c, "daily")).buckets[2].outages).toBe(0);

      clock.advanceBy(60_000); // the ESP is silent: no light
      expect(c.state.get("4u").power).toBe("off");
      expect((await ask(c, "summary")).outages).toBe(1);
      expect((await ask(c, "daily")).buckets[2].outages).toBe(1);

      // while it lasts, the outage grows in steps of 5 minutes, and ends exactly when it ends
      const during = (await ask(c, "summary")).offMs;
      clock.advanceBy(120_000);
      expect((await ask(c, "summary")).offMs).toBe(during);
      beat(1);
      expect(c.state.get("4u").power).toBe("on");
      const after = (await ask(c, "summary")).offMs;
      expect(after).toBeGreaterThan(during + 100_000);
      clock.advanceBy(10_000);
      expect((await ask(c, "summary")).offMs).toBe(after);
    });

    it("a false alarm leaves the numbers at once", async () => {
      const c = await start();
      seed(c);
      expect((await ask(c, "summary")).outages).toBe(3);
      const outageStartedAt = at("2026-11-10", "08:05");
      const detectedAt = at("2026-11-10", "12:59");
      c.store.power.record("4u", { type: "false-alarm", outageStartedAt, detectedAt }, detectedAt);
      expect((await ask(c, "summary")).outages).toBe(3);
      c.bus.emit("power.false-alarm", { siteId: "4u", outageStartedAt, detectedAt });
      expect((await ask(c, "summary")).outages).toBe(2);
    });

    it("another schedule counts at once, the same one again changes nothing", async () => {
      const c = await quiet();
      const poll = () => Promise.all(c.pollers.map((p) => p.pollOnce()));
      expect(await lowest(c)).toBe(204);
      expect((await ask(c, "schedule-changes")).totals.emergencyDays).toBe(0);
      expect((await ask(c, "plan-vs-fact")).cancelledByEmergency).toEqual([]);
      reading(c, 180);

      // Yasno publishes the same days again, only later: still the kept answer
      yasnoBody = YASNO.replace("2026-11-09T18:00:00", "2026-11-10T10:00:00");
      clock.advanceBy(30_000);
      expect((await poll()).map((outcome) => outcome.kind)).toEqual(["changed"]);
      expect(await lowest(c)).toBe(204);

      const emergency = (date: string) => ({
        slots: [],
        date: `${date}T00:00:00+02:00`,
        status: "EmergencyShutdowns",
      });
      yasnoBody = JSON.stringify({
        "12.1": {
          today: emergency("2026-11-10"),
          tomorrow: emergency("2026-11-11"),
          updatedOn: "2026-11-10T05:00:00+00:00",
        },
      });
      clock.advanceBy(30_000);
      await poll();
      expect((await ask(c, "schedule-changes")).totals.emergencyDays).toBe(1);
      // the window that has begun by now (08–12), not tonight's
      expect((await ask(c, "plan-vs-fact")).cancelledByEmergency).toHaveLength(1);
      expect(await lowest(c)).toBe(180);
    });

    it("another building's change does not touch this one's answers", async () => {
      const c = await start();
      seed(c);
      expect(await lowest(c)).toBe(204);
      reading(c, 180);
      const now = clock.now();
      c.bus.emit("power.changed", {
        siteId: "other",
        state: "off",
        at: now,
        detectedAt: now,
        reason: "probe-timeout",
        approximate: false,
        previous: "on",
        previousSince: null,
      });
      expect(await lowest(c)).toBe(204);
    });
  });

  it("rate limit per client address (CF-Connecting-IP behind the tunnel)", async () => {
    const c = await start({ API_RATE_PER_MINUTE: "2" }); // burst 1, then 1 per 30 s
    const ip = (address: string) => ({ "cf-connecting-ip": address });
    expect((await get(c, "/api/v1/sites", ip("198.51.100.1"))).status).toBe(200);
    const limited = await get(c, "/api/v1/sites", ip("198.51.100.1"));
    expect(limited.status).toBe(429);
    expect(limited.headers["retry-after"]).toBe("30");
    expect((await get(c, "/api/v1/sites", ip("198.51.100.2"))).status).toBe(200);
    expect((await c.app.inject({ url: "/health" })).statusCode).toBe(200); // not limited
    clock.advanceBy(30_000);
    expect((await get(c, "/api/v1/sites", ip("198.51.100.1"))).status).toBe(200);
  });

  it("emergency shutdowns are shown over the schedule published for that day (R15)", async () => {
    const emergency = (date: string) => ({
      slots: [],
      date: `${date}T00:00:00+02:00`,
      status: "EmergencyShutdowns",
    });
    yasnoBody = JSON.stringify({
      "12.1": {
        today: emergency("2026-11-10"),
        tomorrow: emergency("2026-11-11"),
        updatedOn: "2026-11-10T05:00:00+00:00",
      },
    });
    const c = await start();
    seed(c);
    // 10.11 had a schedule (08–12, 20–24) until the emergency; 11.11 was never published.
    const publishedAt = NOW - 3 * 3_600_000;
    c.store.schedules.saveIfChanged(
      "4u",
      "2026-11-10",
      parseDay(yasnoDay("2026-11-10", [slot("08:00", "12:00"), slot("20:00", "24:00")])),
      publishedAt,
    );

    const widget = (await get(c, "/api/v1/sites/4u/widget")).body;
    const [today, tomorrow] = widget.timeline.days;
    expect(today).toMatchObject({
      status: "EmergencyShutdowns",
      overlay: "emergency",
      note: "Діють екстрені відключення · графік не діє",
    });
    expect(
      today.segments.map((s: { kind: string; label: string }) => `${s.kind} ${s.label}`),
    ).toEqual(["on 00:00–08:00", "off 08:00–12:00", "on 12:00–20:00", "off 20:00–24:00"]);
    expect(tomorrow).toMatchObject({
      status: "EmergencyShutdowns",
      overlay: null,
      segments: [{ kind: "unknown", label: "Діють екстрені відключення" }],
    });
    expect(widget.next).toBeNull(); // the cancelled schedule does not apply: no promises from it
    expect(widget.hint).toMatch(/Діють екстрені відключення/);

    const schedule = (await get(c, "/api/v1/sites/4u/schedule")).body;
    expect(schedule).toMatchObject({ status: "EmergencyShutdowns", outages: [] });
    expect(schedule.lastFixed).toMatchObject({
      publishedAt,
      outages: [
        { start: at("2026-11-10", "08:00"), label: "08:00–12:00" },
        { label: "20:00–24:00" },
      ],
    });
    expect((await get(c, "/api/v1/sites/4u/schedule?date=2026-11-11")).body.lastFixed).toBeNull();

    // Statistics keep the cancelled plan next to what really happened.
    const pvf = (
      await get(c, "/api/v1/sites/4u/analytics/plan-vs-fact?from=2026-11-08&to=2026-11-10")
    ).body;
    expect(pvf.cancelledByEmergency).toEqual([
      {
        date: "2026-11-10",
        publishedAt,
        plan: { start: at("2026-11-10", "08:00"), end: at("2026-11-10", "12:00") },
        coveredMs: 235 * 60_000, // 08:05–12:00 without power
      },
    ]);
    expect(pvf.totals.windows).toBe(4); // only plans that applied (08.11 and 09.11)
    expect(pvf.unplanned).toContainEqual({
      start: at("2026-11-10", "08:05"),
      end: at("2026-11-10", "12:10"),
    });
  });

  it("serves the OpenAPI document, and docs/openapi.json matches the contract", async () => {
    const c = await start();
    const served = (await get(c, "/api/v1/openapi.json")).body;
    expect(served).toEqual(JSON.parse(renderOpenApi()));
    expect(Object.keys(served.paths)).toEqual(Object.values(routes).map((r) => r.path));
    // Regenerate with: pnpm --filter @svitlo/core openapi
    expect(readFileSync(OPENAPI_PATH, "utf8")).toBe(renderOpenApi());
  });
});
