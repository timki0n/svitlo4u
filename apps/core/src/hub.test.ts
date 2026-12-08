import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { signHub, signHubOffer } from "./adapters/hub.ts";
import { type Core, startCore } from "./app.ts";
import { loadConfig } from "./config.ts";
import type { CoreEvents } from "./runtime/bus.ts";
import { ManualClock } from "./runtime/clock.ts";
import { fakeHubImage } from "./services/firmware-fixture.ts";

const SECRET = "hub-secret";
const T0 = Date.UTC(2026, 10, 15, 10, 0, 0);

const SITES = `
sites:
  - id: 4u
    name: ЖК 4U
    yasno: { region: 25, dso: 902, group: "12.1" }
    devices:
      - { id: esp-4u, kind: esp, transport: udp, secretEnv: ESP_4U_SECRET }
  - id: hub-test
    name: Тест хаб
    yasno: { region: 25, dso: 902, group: "12.1" }
    devices:
      - { id: hub-2a4c11, kind: hub, secretEnv: HUB_TEST_SECRET }
`;

let dir: string;
let core: Core | null = null;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "svitlo-hub-"));
});
afterEach(async () => {
  await core?.stop();
  core = null;
  rmSync(dir, { recursive: true, force: true });
});

async function start(clock: ManualClock) {
  writeFileSync(join(dir, "sites.yaml"), SITES);
  core = await startCore(
    {
      ...loadConfig({ LOG_LEVEL: "silent" }),
      dbPath: join(dir, "core.db"),
      sitesPath: join(dir, "sites.yaml"),
      udpPort: 0,
    },
    {
      clock,
      // The firmware cache is <dir>/firmware; no GitHub in tests.
      env: { ESP_4U_SECRET: "s", HUB_TEST_SECRET: SECRET, FIRMWARE_REPO: "off" },
      fetch: async () => new Response("{}", { status: 500 }),
      listen: false,
      images: null,
    },
  );
  return core;
}

/** A hub that booted at T0 and reports by its uptime. */
function hub(c: Core) {
  let seq = 0;
  return async (fields: {
    up: number;
    mains: string;
    since: number | null;
    events?: unknown[];
    boot?: string;
    fw?: string;
    ota?: unknown;
    gaps?: number;
    wifi?: unknown;
    why?: string;
    silences?: unknown[];
    plug?: Record<string, unknown>;
    radio?: unknown;
    build?: string;
  }) => {
    const raw = JSON.stringify({
      v: 1,
      dev: "hub-2a4c11",
      boot: fields.boot ?? "b1",
      seq: seq++,
      up: fields.up,
      rst: fields.boot ? "sw" : "poweron",
      ...(fields.why === undefined ? {} : { why: fields.why }),
      fw: fields.fw ?? "0.1.0",
      ...(fields.build === undefined ? {} : { build: fields.build }),
      plug: {
        paired: true,
        mains: fields.mains,
        since: fields.since,
        voltage: 229,
        rssi: -60,
        ...(fields.gaps === undefined
          ? {}
          : { gaps: fields.gaps, longestGap: 15.2, delay: 12, rssiAvg: -66 }),
        ...fields.plug,
      },
      events: fields.events ?? [],
      ...(fields.ota === undefined ? {} : { ota: fields.ota }),
      ...(fields.wifi === undefined ? {} : { wifi: fields.wifi }),
      ...(fields.radio === undefined ? {} : { radio: fields.radio }),
      ...(fields.silences === undefined ? {} : { silences: fields.silences }),
    });
    return c.app.inject({
      method: "POST",
      url: "/iot/hub",
      headers: { "content-type": "application/json", "x-signature": signHub(SECRET, raw) },
      payload: raw,
    });
  };
}

describe("hub site (integration)", () => {
  it("the hub's reports drive the site's power at the hub's times; silence only alerts", async () => {
    const clock = new ManualClock(T0 + 30_000);
    const c = await start(clock);
    const changes: CoreEvents["power.changed"][] = [];
    const silent: CoreEvents["hub.silent"][] = [];
    c.bus.on("power.changed", (e) => {
      if (e.siteId === "hub-test") changes.push(e);
    });
    c.bus.on("hub.silent", (e) => {
      silent.push(e);
    });
    const report = hub(c);

    expect((await report({ up: 30, mains: "on", since: 0.6 })).json()).toEqual({
      ok: true,
      ack: 0,
    });
    expect(c.state.get("hub-test")).toMatchObject({
      power: "on",
      since: T0 + 600,
      lastVoltage: 229,
    });

    clock.advanceTo(T0 + 62_000);
    await report({ up: 62, mains: "off", since: 60.25, events: [{ up: 60.25, mains: "off" }] });
    expect(c.state.get("hub-test")).toMatchObject({ power: "off", since: T0 + 60_250 });
    expect(changes.map((e) => [e.state, e.at, e.reason])).toEqual([
      ["on", T0 + 600, "hub"],
      ["off", T0 + 60_250, "hub"],
    ]);

    // The hub falls silent: an alert after 2 minutes, the light stays as it was.
    clock.advanceBy(3 * 60_000);
    expect(silent).toHaveLength(1);
    expect(c.state.get("hub-test").power).toBe("off");
    expect(changes).toHaveLength(2);
  });

  it("«Обслуговування»: nothing is recorded or told meanwhile; a changed light is told at its end", async () => {
    const clock = new ManualClock(T0 + 30_000);
    const c = await start(clock);
    const changes: CoreEvents["power.changed"][] = [];
    c.bus.on("power.changed", (e) => {
      if (e.siteId === "hub-test") changes.push(e);
    });
    const report = hub(c);
    await report({ up: 30, mains: "on", since: 0.6 });
    expect(changes).toHaveLength(1);

    c.maintenance.start("hub-test", 30, 7);
    const paused = { since: T0 + 30_000, until: T0 + 30_000 + 30 * 60_000 };
    expect(c.state.get("hub-test")).toMatchObject({
      power: "on",
      since: T0 + 600,
      maintenance: paused,
    });
    const get = async (what: string) =>
      (await c.app.inject({ method: "GET", url: `/api/v1/sites/hub-test/${what}` })).json();
    expect(await get("state")).toMatchObject({ power: "on", maintenance: paused });
    // 12:00 in Kyiv at T0: until 12:30.
    expect(await get("widget")).toMatchObject({
      title: "Обслуговування хаба",
      subtitle: "до 12:30",
      maintenance: paused,
    });

    // The owner unplugs the plug: the hub tells it, nothing comes of it.
    clock.advanceTo(T0 + 62_000);
    await report({ up: 62, mains: "off", since: 60.25, events: [{ up: 60.25, mains: "off" }] });
    expect(changes).toHaveLength(1);
    expect(c.state.get("hub-test")).toMatchObject({ power: "on", since: T0 + 600 });
    expect(c.store.outages.list("hub-test", { start: 0, end: clock.now() })).toEqual([]);

    // Ended early, the light still off: told now, as of the end, approximate.
    clock.advanceTo(T0 + 120_000);
    expect(c.maintenance.end("hub-test")).toBe(true);
    expect(changes.at(-1)).toMatchObject({
      state: "off",
      at: T0 + 120_000,
      reason: "maintenance",
      approximate: true,
      previous: "on",
      previousSince: T0 + 600,
    });
    expect(c.state.get("hub-test")).toMatchObject({
      power: "off",
      since: T0 + 120_000,
      maintenance: null,
    });
    expect(c.store.outages.list("hub-test", { start: 0, end: clock.now() + 1 })).toMatchObject([
      { start: T0 + 120_000, end: null },
    ]);
    expect(c.maintenance.end("hub-test")).toBe(false);
  });

  it("«Обслуговування» outlives a restart; its time ends it, the same light goes on unbroken", async () => {
    const clock = new ManualClock(T0 + 30_000);
    let c = await start(clock);
    let report = hub(c);
    await report({ up: 30, mains: "on", since: 0.6 });
    c.maintenance.start("hub-test", 60, null);
    const until = T0 + 30_000 + 3_600_000;

    // The plug goes to another socket meanwhile: off and on.
    clock.advanceTo(T0 + 62_000);
    await report({ up: 62, mains: "off", since: 60.25, events: [{ up: 60.25, mains: "off" }] });
    clock.advanceTo(T0 + 92_000);
    await report({ up: 92, mains: "on", since: 90.5, events: [{ up: 90.5, mains: "on" }] });

    // The core restarts: the pause goes on, with the light it froze.
    await c.stop();
    core = null;
    c = await start(clock);
    expect(c.state.get("hub-test")).toMatchObject({
      power: "on",
      since: T0 + 600,
      maintenance: { since: T0 + 30_000, until },
    });
    const changes: CoreEvents["power.changed"][] = [];
    const silent: CoreEvents["hub.silent"][] = [];
    c.bus.on("power.changed", (e) => {
      if (e.siteId === "hub-test") changes.push(e);
    });
    c.bus.on("hub.silent", (e) => {
      silent.push(e);
    });
    // The hub is quiet for a while (the router changed): no «хаб мовчить» meanwhile.
    clock.advanceTo(until - 60_000);
    expect(silent).toEqual([]);
    report = hub(c);
    await report({ up: 3_600, mains: "on", since: 90.5, boot: "b1" });

    // Its time ends it: the light as before goes on from when it began, nothing is told.
    clock.advanceTo(until);
    expect(c.maintenance.active("hub-test")).toBeNull();
    expect(c.state.get("hub-test")).toMatchObject({
      power: "on",
      since: T0 + 600,
      maintenance: null,
    });
    expect(changes).toEqual([]);
    expect(c.store.outages.list("hub-test", { start: 0, end: clock.now() })).toEqual([]);
  });

  it("offers a newer firmware in the reply, signed for this report, and serves it", async () => {
    const image = fakeHubImage("0.2.1");
    mkdirSync(join(dir, "firmware"));
    writeFileSync(join(dir, "firmware", "hub-0.2.1.bin"), image);
    const clock = new ManualClock(T0 + 30_000);
    const c = await start(clock);
    const updated: CoreEvents["hub.updated"][] = [];
    const rejected: CoreEvents["hub.update-rejected"][] = [];
    c.bus.on("hub.updated", (e) => {
      updated.push(e);
    });
    c.bus.on("hub.update-rejected", (e) => {
      rejected.push(e);
    });
    const report = hub(c);
    const idle = { state: "idle", version: null, error: null, rejected: null };

    // Firmware without updates gets no offer.
    expect((await report({ up: 30, mains: "on", since: 1 })).json()).toEqual({ ok: true, ack: 0 });

    const reply = (await report({ up: 60, mains: "on", since: 1, fw: "0.2.0", ota: idle })).json();
    expect(reply).toMatchObject({
      ok: true,
      ack: 1,
      ota: { version: "0.2.1", url: "/iot/hub/firmware/hub-0.2.1.bin", size: image.length },
    });
    expect(reply.ota.sig).toBe(
      signHubOffer(SECRET, { deviceId: "hub-2a4c11", boot: "b1", seq: 1 }, reply.ota),
    );
    const download = await c.app.inject({ method: "GET", url: reply.ota.url });
    expect(download.statusCode).toBe(200);
    expect(download.rawPayload.equals(image)).toBe(true);
    expect(
      (await c.app.inject({ method: "GET", url: "/iot/hub/firmware/hub-9.9.9.bin" })).statusCode,
    ).toBe(404);

    // Not while the light is off.
    expect(
      (
        await report({
          up: 70,
          mains: "off",
          since: 65,
          events: [{ up: 65, mains: "off" }],
          fw: "0.2.0",
          ota: idle,
        })
      ).json(),
    ).toEqual({ ok: true, ack: 2 });

    // Back on the new image: an admin note; a later rollback: another one, and no more offers.
    await report({ up: 5, mains: "on", since: 2, boot: "b2", fw: "0.2.1", ota: idle });
    expect(updated.map((e) => [e.from, e.to])).toEqual([["0.2.0", "0.2.1"]]);
    const back = await report({
      up: 5,
      mains: "on",
      since: 2,
      boot: "b3",
      fw: "0.2.0",
      ota: { ...idle, rejected: "0.2.1" },
    });
    expect(back.json()).toEqual({ ok: true, ack: 4 });
    expect(rejected.map((e) => [e.version, e.fw])).toEqual([["0.2.1", "0.2.0"]]);
    expect(updated).toHaveLength(1);
  });

  it("which firmware a hub gets is its own row's: test releases only once it is put on them", async () => {
    mkdirSync(join(dir, "firmware"));
    writeFileSync(join(dir, "firmware", "hub-0.2.1.bin"), fakeHubImage("0.2.1"));
    writeFileSync(join(dir, "firmware", "hub-0.2.2.test.bin"), fakeHubImage("0.2.2"));
    writeFileSync(
      join(dir, "firmware", "hub-debug-0.2.3.bin"),
      fakeHubImage("0.2.3", { project: "svitlo4u_hub_debug" }),
    );
    const clock = new ManualClock(T0 + 30_000);
    const c = await start(clock);
    const report = hub(c);
    const idle = { state: "idle", version: null, error: null, rejected: null };
    let up = 0;
    const offered = async (build?: string) => {
      up += 30;
      clock.advanceBy(30_000);
      const reply = await report({ up, mains: "on", since: 1, fw: "0.2.0", ota: idle, build });
      return (reply.json().ota?.version as string | undefined) ?? null;
    };

    // sites.yaml starts it on the stable releases
    expect(c.store.hubs.get("hub-2a4c11")?.firmware).toBe("latest");
    expect(await offered()).toBe("0.2.1");
    // what it runs is in its row, for /firmware
    expect(c.store.hubs.get("hub-2a4c11")).toMatchObject({
      fw: "0.2.0",
      build: "prod",
      seenAt: T0 + 60_000,
    });

    c.store.hubs.setFirmware("hub-2a4c11", "test");
    expect(await offered()).toBe("0.2.2");
    c.store.hubs.setFirmware("hub-2a4c11", "0.2.1");
    expect(await offered()).toBe("0.2.1");
    c.store.hubs.setFirmware("hub-2a4c11", "off");
    expect(await offered()).toBeNull();

    // the same hub on the debug build: debug images only
    c.store.hubs.setFirmware("hub-2a4c11", "latest");
    expect(await offered("debug")).toBe("0.2.3");
    expect(c.store.hubs.get("hub-2a4c11")?.build).toBe("debug");
    expect(await offered("zigbee-only")).toBeNull();
  });

  it("a gap of the plug's radio (the hub's own judgement) only tells the admin", async () => {
    const clock = new ManualClock(T0 + 30_000);
    const c = await start(clock);
    const gaps: CoreEvents["hub.link-gap"][] = [];
    const changes: CoreEvents["power.changed"][] = [];
    c.bus.on("hub.link-gap", (e) => {
      gaps.push(e);
    });
    c.bus.on("power.changed", (e) => {
      if (e.siteId === "hub-test") changes.push(e);
    });
    const report = hub(c);
    await report({ up: 30, mains: "on", since: 1, gaps: 0 });
    await report({ up: 60, mains: "on", since: 1, gaps: 0 });
    await report({ up: 90, mains: "on", since: 1, gaps: 1 });
    expect(gaps).toEqual([
      { siteId: "hub-test", deviceId: "hub-2a4c11", gaps: 1, longest: 15.2, rssi: -60 },
    ]);
    expect(changes.map((e) => e.state)).toEqual(["on"]);
    expect(c.hubs.get("hub-test")?.status()).toMatchObject({
      linkGaps: 1,
      alertDelay: 12,
      rssi: -66,
    });
  });

  it("the hub's Wi-Fi: the signal for «Мої будинки», every change into its history", async () => {
    const clock = new ManualClock(T0 + 30_000);
    const c = await start(clock);
    const report = hub(c);
    const wifi = { rssi: -68, ch: 8, drops: 0, reason: 0, down: 0, kicks: 0, lost: 0, redone: 0 };
    const history = () =>
      c.store.hubHealth
        .list("hub-2a4c11", { start: 0, end: T0 + 3_600_000 })
        .map((r) => [r.t - T0, r.wifiRssi, r.wifiChannel, r.drops, r.lastDown, r.redone]);

    // firmware before 0.2.5 says nothing of its Wi-Fi
    await report({ up: 30, mains: "on", since: 1 });
    expect(c.hubs.get("hub-test")?.status().wifiRssi).toBeNull();
    expect(history()).toEqual([]);

    await report({ up: 60, mains: "on", since: 1, wifi });
    expect(c.hubs.get("hub-test")?.status().wifiRssi).toBe(-68);
    // the same counters: nothing new for 10 minutes, whatever the signal does
    clock.advanceBy(30_000);
    await report({ up: 90, mains: "on", since: 1, wifi: { ...wifi, rssi: -74 } });
    // a report that went through on a second try, then a drop onto another channel
    clock.advanceBy(30_000);
    await report({ up: 120, mains: "on", since: 1, wifi: { ...wifi, redone: 1 } });
    clock.advanceBy(30_000);
    await report({
      up: 150,
      mains: "on",
      since: 1,
      wifi: { ...wifi, ch: 3, drops: 1, reason: 200, down: 4.6, redone: 1 },
    });
    clock.advanceBy(600_000);
    await report({
      up: 750,
      mains: "on",
      since: 1,
      wifi: { ...wifi, rssi: -80, ch: 3, drops: 1, reason: 200, down: 4.6, redone: 1 },
    });
    expect(history()).toEqual([
      [30_000, -68, 8, 0, 0, 0],
      [90_000, -68, 8, 0, 0, 1],
      [120_000, -68, 3, 1, 4.6, 1],
      [720_000, -80, 3, 1, 4.6, 1],
    ]);
    expect(c.hubs.get("hub-test")?.status().wifiRssi).toBe(-80);

    // a strange `wifi` costs nothing
    clock.advanceBy(30_000);
    const odd = await report({ up: 780, mains: "on", since: 1, wifi: { rssi: "loud", drops: -1 } });
    expect(odd.json()).toMatchObject({ ok: true });
    expect(c.hubs.get("hub-test")?.status().wifiRssi).toBeNull();
  });

  it("the hub's boots and the plug's silences go into its journal; an event outlives a restart", async () => {
    const clock = new ManualClock(T0 + 30_000);
    const c = await start(clock);
    const report = hub(c);
    const silence = {
      up: 40.2,
      len: 15.22,
      ok: 3,
      fail: 12,
      held: 0,
      reports: 1,
      conns: 0,
      drops: 0,
      sinceReport: 2.1,
      endSinceReport: 0.2,
      end: "read",
      off: false,
      saved: true,
      rssi: -36,
    };
    const boots = () =>
      c.store.hubBoots
        .list("hub-2a4c11")
        .map((b) => [b.boot, b.t - T0, b.startedAt - T0, b.rst, b.why, b.fw]);
    const silences = () =>
      c.store.hubSilences
        .list("hub-2a4c11", { start: 0, end: T0 + 3_600_000 })
        .map((s) => [
          s.boot,
          s.t - T0,
          s.lenMs,
          s.readsOk,
          s.readsFailed,
          s.sinceReportMs,
          s.endSinceReportMs,
          s.end,
          s.off,
          s.saved,
          s.plugRssi,
        ]);

    await report({ up: 30, mains: "on", since: 1 });
    expect(boots()).toEqual([["b1", 30_000, 0, "poweron", null, "0.1.0"]]);
    expect(silences()).toEqual([]);

    // The hub tells a silence twice: the answer to the first report never reached it.
    clock.advanceTo(T0 + 60_000);
    await report({ up: 60, mains: "on", since: 1, silences: [silence] });
    clock.advanceTo(T0 + 63_000);
    await report({ up: 63, mains: "on", since: 1, silences: [silence] });
    expect(silences()).toEqual([
      ["b1", 40_200, 15_220, 3, 12, 2100, 200, "read", false, true, -36],
    ]);

    // It restarted itself at T0+95 s and says why; the light had gone 30 s before that boot.
    clock.advanceTo(T0 + 100_000);
    await report({
      up: 5,
      mains: "off",
      since: null,
      boot: "b2",
      why: "Wi-Fi went silent",
      events: [{ up: -30, mains: "off" }],
    });
    expect(boots()).toEqual([
      ["b1", 30_000, 0, "poweron", null, "0.1.0"],
      ["b2", 100_000, 95_000, "sw", "Wi-Fi went silent", "0.1.0"],
    ]);
    expect(c.state.get("hub-test")).toMatchObject({ power: "off", since: T0 + 65_000 });
  });

  it("0.2.7: the Zigbee channel, the radio's counters and the broken requests are kept", async () => {
    const clock = new ManualClock(T0 + 30_000);
    const c = await start(clock);
    const report = hub(c);
    const wifi = { rssi: -16, ch: 9, drops: 0, reason: 0, down: 0, kicks: 0, lost: 0, redone: 0 };
    const errs = { errConn: 2, errSend: 0, errWait: 1 };
    const radio = { noack: 40, ackCoex: 3, rxCoex: 9, busy: 1, crc: 120 };
    const health = () =>
      c.store.hubHealth
        .list("hub-2a4c11", { start: 0, end: T0 + 3_600_000 })
        .map((r) => [
          r.t - T0,
          r.zbChannel,
          r.radioNoack,
          r.radioAckCoex,
          r.radioRxCoex,
          r.radioBusy,
          r.radioCrc,
          r.errConn,
          r.errSend,
          r.errWait,
        ]);

    // firmware before 0.2.7: the columns stay empty
    await report({ up: 30, mains: "on", since: 1, wifi });
    expect(health()).toEqual([[30_000, null, null, null, null, null, null, null, null, null]]);

    // a lost report is a change worth a row of its own: the counters as they stood then
    clock.advanceTo(T0 + 60_000);
    await report({
      up: 60,
      mains: "on",
      since: 1,
      wifi: { ...wifi, lost: 1, ...errs },
      radio,
      plug: { delay: 55, ch: 20 },
      silences: [
        {
          up: 31,
          len: 23.7,
          end: "read",
          noack: 9,
          ackCoex: 3,
          rxCoex: 14,
          busy: 60,
          crc: 250,
          stNoack: 5,
          stBusy: 12,
          stOther: 1,
          stLast: 208,
        },
      ],
    });
    expect(health()[1]).toEqual([60_000, 20, 40, 3, 9, 1, 120, 2, 0, 1]);
    expect(c.hubs.get("hub-test")?.status().alertDelay).toBe(55);
    const [s] = c.store.hubSilences.list("hub-2a4c11", { start: 0, end: T0 + 3_600_000 });
    expect(s).toMatchObject({
      t: T0 + 31_000,
      lenMs: 23_700,
      radioNoack: 9,
      radioAckCoex: 3,
      radioRxCoex: 14,
      radioBusy: 60,
      radioCrc: 250,
      stNoack: 5,
      stBusy: 12,
      stOther: 1,
      stLast: 208,
    });
  });

  it("a hub site gets the hub power service, not the ESP one", async () => {
    const c = await start(new ManualClock(T0));
    expect(c.hubs.has("hub-test")).toBe(true);
    expect(c.power.has("hub-test")).toBe(false);
  });
});

describe("hub site: a long silence (integration)", () => {
  const get = async (c: Core, what: "state" | "widget") =>
    (await c.app.inject({ method: "GET", url: `/api/v1/sites/hub-test/${what}` })).json();

  /** What the hub's link told, in order. */
  function linkNews(c: Core): string[] {
    const told: string[] = [];
    c.bus.on("hub.silent", (e) => {
      told.push(`silent since ${e.since - T0} at ${e.detectedAt - T0}`);
    });
    c.bus.on("hub.unknown", (e) => {
      told.push(`unknown since ${e.since - T0}`);
    });
    c.bus.on("hub.fresh", () => {
      told.push("fresh");
    });
    c.bus.on("hub.back", () => {
      told.push("back");
    });
    return told;
  }

  it("after 10 minutes the light is unknown since the last report, with no power change; the next report shows it again", async () => {
    const clock = new ManualClock(T0 + 30_000);
    const c = await start(clock);
    const changes: CoreEvents["power.changed"][] = [];
    c.bus.on("power.changed", (e) => {
      if (e.siteId === "hub-test") changes.push(e);
    });
    const told = linkNews(c);
    const report = hub(c);
    await report({ up: 30, mains: "on", since: 0.6 });
    clock.advanceTo(T0 + 60_000);
    await report({ up: 60, mains: "on", since: 0.6 });
    expect(await get(c, "state")).toMatchObject({ power: "on", since: T0 + 600, noLink: false });

    // Silent: an alert after 2 minutes, the light still as the hub last said…
    clock.advanceTo(T0 + 60_000 + 10 * 60_000 - 1);
    expect(told).toEqual(["silent since 60000 at 180000"]);
    expect(c.state.get("hub-test")).toMatchObject({ power: "on", since: T0 + 600 });
    // …after 10 it is not known any more: since the last report (12:01 in Kyiv).
    clock.advanceBy(1);
    expect(told).toEqual(["silent since 60000 at 180000", "unknown since 60000"]);
    expect(c.state.get("hub-test")).toMatchObject({ power: "unknown", since: T0 + 60_000 });
    clock.advanceBy(3 * 3_600_000);
    expect(await get(c, "state")).toMatchObject({
      power: "unknown",
      since: T0 + 60_000,
      noLink: true,
    });
    expect(await get(c, "widget")).toMatchObject({
      power: "unknown",
      since: T0 + 60_000,
      noLink: true,
      title: "Стан невідомий",
      subtitle: "немає зв'язку з 12:01",
    });
    // Nobody was told of a power change, none was recorded, the unknown was told once.
    expect(told).toHaveLength(2);
    expect(changes.map((e) => e.state)).toEqual(["on"]);
    expect(c.store.outages.list("hub-test", { start: 0, end: clock.now() })).toEqual([]);

    // Heard again with nothing new: the light as it was, since when it was.
    await report({ up: (clock.now() - T0) / 1000, mains: "on", since: 0.6 });
    expect(told.slice(2)).toEqual(["fresh", "back"]);
    expect(await get(c, "state")).toMatchObject({ power: "on", since: T0 + 600, noLink: false });
    expect((await get(c, "widget")).title).toBe("Світло є");
    expect(changes).toHaveLength(1);
  });

  it("an outage the hub lived through in silence is recorded and told at its real times", async () => {
    const clock = new ManualClock(T0 + 30_000);
    const c = await start(clock);
    const seen: string[] = [];
    c.bus.on("power.changed", (e) => {
      if (e.siteId === "hub-test") seen.push(`${e.state} at ${e.at - T0}, was ${e.previous}`);
    });
    c.bus.on("hub.unknown", () => {
      seen.push("unknown");
    });
    c.bus.on("hub.fresh", () => {
      seen.push("fresh");
    });
    const report = hub(c);
    await report({ up: 30, mains: "on", since: 0.6 });

    // No internet for 40 minutes; the light went at 700.2 s and came back at 1900.4 s.
    clock.advanceTo(T0 + 2_400_000);
    expect(c.state.get("hub-test")).toMatchObject({ power: "unknown", since: T0 + 30_000 });
    await report({
      up: 2400,
      mains: "on",
      since: 1900.4,
      events: [
        { up: 700.2, mains: "off" },
        { up: 1900.4, mains: "on" },
      ],
    });
    // The changes are told against the light before the silence, not against «unknown».
    expect(seen).toEqual([
      "on at 600, was unknown",
      "unknown",
      "fresh",
      "off at 700200, was on",
      "on at 1900400, was off",
    ]);
    expect(c.state.get("hub-test")).toMatchObject({ power: "on", since: T0 + 1_900_400 });
    expect(c.store.outages.list("hub-test", { start: 0, end: clock.now() })).toMatchObject([
      { start: T0 + 700_200, end: T0 + 1_900_400 },
    ]);
  });

  it("over a restart of the core: the last report is kept for «Мої будинки», the downtime is not a silence, a told silence is not told again", async () => {
    let c = await start(new ManualClock(T0 + 30_000));
    await hub(c)({ up: 30, mains: "on", since: 0.6 });
    expect(c.hubs.get("hub-test")?.status().lastReportAt).toBe(T0 + 30_000);
    await c.stop();

    // The core was down for an hour: the hub may have reported all that time.
    const clock = new ManualClock(T0 + 3_630_000);
    c = await start(clock);
    let told = linkNews(c);
    expect(c.hubs.get("hub-test")?.status()).toMatchObject({ lastReportAt: T0 + 30_000, fw: null });
    expect(c.state.get("hub-test")).toMatchObject({ power: "on", since: T0 + 600 });
    clock.advanceBy(2 * 60_000 - 1);
    expect(told).toEqual([]);
    // Nothing 2 minutes after the start: now it is a silence, since the report the core has.
    clock.advanceBy(1);
    expect(told).toEqual(["silent since 30000 at 3750000"]);
    clock.advanceBy(8 * 60_000);
    expect(told.slice(1)).toEqual(["unknown since 30000"]);
    expect(c.state.get("hub-test")).toMatchObject({ power: "unknown", since: T0 + 30_000 });
    await c.stop();

    // Another restart: the light is still unknown, and nothing is told a second time.
    const again = new ManualClock(T0 + 2 * 3_600_000);
    c = await start(again);
    told = linkNews(c);
    expect(c.state.get("hub-test")).toMatchObject({ power: "unknown", since: T0 + 30_000 });
    expect(await get(c, "state")).toMatchObject({ power: "unknown", noLink: true });
    again.advanceBy(3_600_000);
    expect(told).toEqual([]);
    await hub(c)({ up: 3 * 3600, mains: "on", since: 0.6 });
    expect(told).toEqual(["fresh", "back"]);
    expect(c.state.get("hub-test")).toMatchObject({ power: "on", since: T0 + 600 });
  });
});
