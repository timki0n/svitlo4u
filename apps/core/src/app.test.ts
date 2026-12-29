import { createSocket } from "node:dgram";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { signV2 } from "./adapters/heartbeat.ts";
import type { MqttLike } from "./adapters/plug.ts";
import { type Core, startCore } from "./app.ts";
import { loadConfig } from "./config.ts";
import type { CoreEvents } from "./runtime/bus.ts";
import { ManualClock, SystemClock } from "./runtime/clock.ts";

const LIVE = readFileSync(
  fileURLToPath(
    new URL("../../../packages/domain/test/fixtures/yasno/live-2026-11-06.json", import.meta.url),
  ),
  "utf8",
);
const fakeYasno = async () =>
  new Response(LIVE, { status: 200, headers: { "content-type": "application/json" } });
const SECRET = "test-secret";

class FakeMqtt extends EventEmitter {
  mains = true;
  subscribe() {}
  publish(topic: string) {
    // The plug answers a read only while it has power.
    if (topic === "zigbee2mqtt/4u-plug/set" && this.mains) {
      this.say("4u-plug", '{"linkquality":182,"state":"ON","voltage":231}');
    }
  }
  say(topic: string, payload: string) {
    this.emit("message", `zigbee2mqtt/${topic}`, Buffer.from(payload));
  }
  end() {}
}

function sitesYaml(withPlug: boolean, detector = "") {
  return `
sites:
  - id: 4u
    name: ЖК 4U
    yasno: { region: 25, dso: 902, group: "12.1" }
    devices:
      - { id: esp-4u, kind: esp, transport: udp, secretEnv: ESP_4U_SECRET }
${withPlug ? "      - { id: 4u-plug, kind: plug, zigbeeName: 4u-plug }\n" : ""}${detector}
`;
}

let dir: string;
let core: Core | null = null;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "svitlo-core-"));
});
afterEach(async () => {
  await core?.stop();
  core = null;
  rmSync(dir, { recursive: true, force: true });
});

async function start(yaml: string, clock: ManualClock | SystemClock, mqtt?: FakeMqtt) {
  writeFileSync(join(dir, "sites.yaml"), yaml);
  const config = {
    ...loadConfig({ LOG_LEVEL: "silent" }),
    dbPath: join(dir, "core.db"),
    sitesPath: join(dir, "sites.yaml"),
    udpPort: 0,
  };
  core = await startCore(config, {
    clock,
    env: { ESP_4U_SECRET: SECRET },
    fetch: fakeYasno,
    listen: false,
    ...(mqtt ? { mqtt: mqtt as unknown as MqttLike } : {}),
  });
  return core;
}

function sender(port: number) {
  const socket = createSocket("udp4");
  let seq = 0;
  return {
    send: (boot: string, up: number) =>
      new Promise<void>((resolve, reject) => {
        const s = seq++;
        const packet = JSON.stringify({
          v: 2,
          dev: "esp-4u",
          boot,
          seq: s,
          up,
          rst: "poweron",
          sig: signV2(SECRET, "esp-4u", boot, s, up, "poweron"),
        });
        socket.send(packet, port, "127.0.0.1", (e) => (e ? reject(e) : resolve()));
      }),
    close: () => socket.close(),
  };
}

const until = async (check: () => boolean, ms = 2000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe("core (integration)", () => {
  it("UDP packets stop → 'power off' 9 s after the last packet; schedule stored; back on at ESP boot", async () => {
    const T0 = Date.UTC(2026, 10, 10, 6, 0, 0);
    const clock = new ManualClock(T0);
    const mqtt = new FakeMqtt();
    const c = await start(sitesYaml(true), clock, mqtt);
    const events: CoreEvents["power.changed"][] = [];
    c.bus.on("power.changed", (e) => {
      events.push(e);
    });
    await until(() => c.state.get("4u").schedule !== null); // Yasno answered (fake)
    clock.advanceTo(T0); // first keep-alive read → plug usable

    const esp = sender(c.udp?.port ?? 0);
    for (let s = 1; s <= 5; s++) {
      clock.advanceTo(T0 + s * 1000);
      await esp.send("b1", 1000 + s);
      await until(() => c.state.get("4u").lastEspAt === T0 + s * 1000);
    }
    mqtt.mains = false;
    clock.advanceTo(T0 + 20_000);
    expect(events).toMatchObject([
      { state: "off", at: T0 + 5000, detectedAt: T0 + 14_000, reason: "probe-timeout" },
    ]);

    clock.advanceTo(T0 + 60_000);
    mqtt.mains = true;
    await esp.send("b2", 3);
    await until(() => events.length === 2);
    expect(events[1]).toMatchObject({ state: "on", at: T0 + 57_000, reason: "esp-reboot" });
    esp.close();

    expect(c.store.outages.list("4u", { start: T0, end: T0 + 120_000 })).toEqual([
      { start: T0 + 5000, end: T0 + 57_000, falseAlarm: false },
    ]);
    expect(c.store.schedules.versions("4u", "2026-11-06", "2026-11-07")).toHaveLength(2);
    expect(c.state.get("4u").schedule?.today.status).toBe("EmergencyShutdowns");
    const health = await c.app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
  });

  it("the server restarts during an outage: the plug's state from before it is not the light's return", async () => {
    // 2026-12-30: the Pi rebooted 12 h into an outage. zigbee2mqtt at its start sent the plug's last
    // known state, and the core announced the light's return, then an outage 34 s later.
    const T0 = Date.UTC(2026, 11, 29, 10, 15, 0);
    let clock = new ManualClock(T0);
    let mqtt = new FakeMqtt();
    const before = await start(sitesYaml(true), clock, mqtt);
    clock.advanceTo(T0); // first keep-alive read → plug usable
    const esp = sender(before.udp?.port ?? 0);
    for (let s = 1; s <= 5; s++) {
      clock.advanceTo(T0 + s * 1000);
      await esp.send("b1", 1000 + s);
      await until(() => before.state.get("4u").lastEspAt === T0 + s * 1000);
    }
    esp.close();
    mqtt.mains = false;
    clock.advanceTo(T0 + 20_000);
    expect(before.state.get("4u")).toMatchObject({ power: "off", since: T0 + 5000 });
    await before.stop();
    core = null;

    const T1 = T0 + 12 * 3_600_000;
    clock = new ManualClock(T1);
    mqtt = new FakeMqtt();
    mqtt.mains = false;
    const c = await start(sitesYaml(true), clock, mqtt);
    const events: CoreEvents["power.changed"][] = [];
    c.bus.on("power.changed", (e) => {
      events.push(e);
    });
    const outages = () => c.store.outages.list("4u", { start: T0, end: T1 + 3_600_000 });
    // What zigbee2mqtt said that night, in this order (its log).
    clock.advanceTo(T1 + 30_000);
    mqtt.emit("connect");
    mqtt.say("bridge/state", '{"state":"online"}');
    mqtt.say("4u-plug/availability", '{"state":"offline"}');
    mqtt.say(
      "4u-plug",
      '{"child_lock":"UNLOCK","countdown":0,"current":56,"energy":0.18,"indicator_mode":"on","power":1,"power_outage_memory":"on","state":"ON","voltage":185}',
    );
    clock.advanceTo(T1 + 10 * 60_000);
    expect(events).toEqual([]);
    expect(c.state.get("4u")).toMatchObject({ power: "off", since: T0 + 5000, lastVoltage: null });
    expect(outages()).toEqual([{ start: T0 + 5000, end: null, falseAlarm: false }]);
    expect(c.store.voltage.list("4u", { start: T0 + 60_000, end: T1 + 3_600_000 })).toEqual([]);

    // The plug's own first word once it has power is believed at once.
    clock.advanceTo(T1 + 20 * 60_000);
    mqtt.mains = true;
    mqtt.say("4u-plug/availability", '{"state":"online"}');
    mqtt.say("4u-plug", '{"countdown":0,"linkquality":222,"state":"ON","voltage":214}');
    expect(events).toMatchObject([{ state: "on", at: T1 + 20 * 60_000, reason: "plug" }]);
    expect(outages()).toEqual([{ start: T0 + 5000, end: T1 + 20 * 60_000, falseAlarm: false }]);
  });

  it("real timers: ESP-only site detects an outage after its configured silence", async () => {
    const c = await start(
      sitesYaml(false, "    detector: { suspectAfterMs: 100, espOnlyOffAfterMs: 300 }"),
      new SystemClock(),
    );
    const off = new Promise<CoreEvents["power.changed"]>((resolve) =>
      c.bus.on("power.changed", resolve),
    );
    const esp = sender(c.udp?.port ?? 0);
    for (let i = 1; i <= 5; i++) {
      await esp.send("b1", 100 + i);
      await new Promise((r) => setTimeout(r, 40));
    }
    esp.close();
    const event = await off;
    expect(event.state).toBe("off");
    expect(event.detectedAt - event.at).toBeGreaterThanOrEqual(300);
    expect(event.detectedAt - event.at).toBeLessThan(800);
  });

  it("the MQTT broker gone means zigbee2mqtt is offline for the core (once per loss)", async () => {
    const mqtt = new FakeMqtt();
    const c = await start(sitesYaml(true), new ManualClock(Date.UTC(2026, 10, 11, 1, 0, 0)), mqtt);
    const bridge: boolean[] = [];
    c.bus.on("zigbee.bridge", (e) => {
      bridge.push(e.online);
    });
    mqtt.emit("close"); // never connected yet: nothing to lose
    mqtt.emit("connect");
    mqtt.emit("message", "zigbee2mqtt/bridge/state", Buffer.from('{"state":"online"}'));
    mqtt.emit("close");
    mqtt.emit("close"); // reconnect attempts keep failing
    expect(bridge).toEqual([true, false]);
  });

  it("starts without a sites file (degraded, health still answers)", async () => {
    const config = {
      ...loadConfig({ LOG_LEVEL: "silent" }),
      dbPath: join(dir, "x.db"),
      sitesPath: join(dir, "missing.yaml"),
    };
    core = await startCore(config, { listen: false, fetch: fakeYasno });
    expect(core.sites).toEqual([]);
    expect((await core.app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
  });
});
