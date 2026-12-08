import { describe, expect, it } from "vitest";
import {
  DEFAULT_HUB_DETECTOR_CONFIG,
  type HubDetectorState,
  type HubEffect,
  type HubReport,
  initialHubDetectorState,
  nextHubWakeAt,
  persistHubDetector,
  stepHubDetector,
} from "../src/index.ts";

const T0 = Date.UTC(2026, 10, 15, 10, 0, 0);
const s = (seconds: number) => T0 + seconds * 1000;

/** A report received at T0+`at` s from a hub booted at T0+`bootAt` s. */
function rep(at: number, fields: Partial<HubReport> & { bootAt?: number } = {}): HubReport {
  const { bootAt = 0, ...rest } = fields;
  return {
    t: s(at),
    boot: "b1",
    up: at - bootAt,
    rst: "poweron",
    mains: "on",
    mainsSince: 0.5,
    events: [],
    ...rest,
  };
}

function run(reports: (HubReport | { tick: number })[], start?: HubDetectorState) {
  let state = start ?? initialHubDetectorState();
  const effects: HubEffect[] = [];
  for (const r of reports) {
    const step = stepHubDetector(
      state,
      "tick" in r ? { type: "tick", t: s(r.tick) } : { type: "report", report: r },
    );
    state = step.state;
    effects.push(...step.effects);
  }
  return { state, effects };
}

/** Effects with times in seconds from T0. */
function readable(effects: HubEffect[]) {
  const sec = (t: number) => (t - T0) / 1000;
  return effects.map((e) => {
    if (e.type === "power")
      return {
        [e.state]: sec(e.at),
        detected: sec(e.detectedAt),
        reason: e.reason,
        ...(e.approximate ? { approximate: true } : {}),
      };
    if (e.type === "hub-silent") return { silent: sec(e.since), detected: sec(e.detectedAt) };
    if (e.type === "hub-unknown") return { unknown: sec(e.since) };
    if (e.type === "hub-fresh") return "fresh";
    return {
      back: sec(e.at),
      silentFrom: sec(e.silentFrom),
      rebooted: e.rebooted,
      powerLoss: e.powerLoss,
    };
  });
}

describe("hub detector", () => {
  it("the first report sets the power from the hub's verdict, at the time the hub measured", () => {
    const { effects, state } = run([rep(30, { mainsSince: 0.5 })]);
    expect(readable(effects)).toEqual([{ on: 0.5, detected: 30, reason: "hub" }]);
    expect(state.power).toBe("on");
  });

  it("an outage and its end, at the plug's times", () => {
    const { effects } = run([
      rep(30),
      rep(60, { mains: "off", mainsSince: 58.2, events: [{ up: 58.2, mains: "off" }] }),
      rep(90, {
        mains: "on",
        mainsSince: 88.4,
        events: [
          { up: 58.2, mains: "off" }, // not acknowledged in time: resent
          { up: 88.4, mains: "on" },
        ],
      }),
    ]);
    expect(readable(effects)).toEqual([
      { on: 0.5, detected: 30, reason: "hub" },
      { off: 58.2, detected: 60, reason: "hub" },
      { on: 88.4, detected: 90, reason: "hub" },
    ]);
  });

  it("an outage during an internet gap arrives late but with its real times", () => {
    const { effects } = run([
      rep(30),
      { tick: 150 },
      rep(400, {
        events: [
          { up: 200.1, mains: "off" },
          { up: 300.7, mains: "on" },
        ],
        mainsSince: 300.7,
      }),
    ]);
    expect(readable(effects)).toEqual([
      { on: 0.5, detected: 30, reason: "hub" },
      { silent: 30, detected: 150 },
      { back: 400, silentFrom: 30, rebooted: false, powerLoss: false },
      { off: 200.1, detected: 400, reason: "hub" },
      { on: 300.7, detected: 400, reason: "hub" },
    ]);
  });

  it("silence alone is not an outage: one alert, the light stays as it was", () => {
    const { effects, state } = run([rep(30), { tick: 100 }, { tick: 150 }, { tick: 600 }]);
    expect(readable(effects)).toEqual([
      { on: 0.5, detected: 30, reason: "hub" },
      { silent: 30, detected: 150 },
    ]);
    expect(state.power).toBe("on");
  });

  it("the hub lost power itself: off around its last report, on when the plug answered after the boot", () => {
    const { effects } = run([
      rep(30),
      rep(60),
      // Back at 400 s after booting at 380 s; the plug answered 0.5 s after the boot.
      rep(400, { boot: "b2", bootAt: 380, rst: "poweron", mainsSince: 0.5 }),
    ]);
    expect(readable(effects)).toEqual([
      { on: 0.5, detected: 30, reason: "hub" },
      { off: 60, detected: 400, reason: "hub-reboot", approximate: true },
      { on: 380.5, detected: 400, reason: "hub-reboot" },
    ]);
  });

  it("the hub restarting itself says nothing about the mains", () => {
    const { effects } = run([rep(30), rep(60), rep(80, { boot: "b2", bootAt: 75, rst: "sw" })]);
    expect(readable(effects)).toEqual([{ on: 0.5, detected: 30, reason: "hub" }]);
  });

  it("an event that outlived the hub's own restart comes with a negative uptime, at its real time", () => {
    const { effects } = run([
      rep(30),
      { tick: 150 },
      // No internet since 30 s; the light went at 200.1 s; the hub restarted itself at 380 s and
      // got through at 400 s, its plug still silent (after a boot that is «off» with no time).
      rep(400, {
        boot: "b2",
        bootAt: 380,
        rst: "sw",
        mains: "off",
        mainsSince: null,
        events: [{ up: -179.9, mains: "off" }],
      }),
      rep(430, {
        boot: "b2",
        bootAt: 380,
        rst: "sw",
        mainsSince: 45.5,
        events: [{ up: 45.5, mains: "on" }],
      }),
    ]);
    expect(readable(effects)).toEqual([
      { on: 0.5, detected: 30, reason: "hub" },
      { silent: 30, detected: 150 },
      { back: 400, silentFrom: 30, rebooted: true, powerLoss: false },
      { off: 200.1, detected: 400, reason: "hub" },
      { on: 425.5, detected: 430, reason: "hub" },
    ]);
  });

  it("events the core already has are not applied again when they outlive a restart", () => {
    const { effects } = run([
      rep(30),
      rep(60, { mains: "off", mainsSince: 58.2, events: [{ up: 58.2, mains: "off" }] }),
      // The core takes the end of the outage, but its answer never reaches the hub…
      rep(90, {
        mainsSince: 88.4,
        events: [
          { up: 58.2, mains: "off" },
          { up: 88.4, mains: "on" },
        ],
      }),
      // …which restarts itself at 100 s and sends both again, by its new uptime.
      rep(110, {
        boot: "b2",
        bootAt: 100,
        rst: "sw",
        mainsSince: 1.2,
        events: [
          { up: -41.8, mains: "off" },
          { up: -11.6, mains: "on" },
          { up: 1.2, mains: "on" },
        ],
      }),
    ]);
    expect(readable(effects)).toEqual([
      { on: 0.5, detected: 30, reason: "hub" },
      { off: 58.2, detected: 60, reason: "hub" },
      { on: 88.4, detected: 90, reason: "hub" },
    ]);
  });

  it("a hub that lost power while the light was already off keeps it off", () => {
    const { effects } = run([
      rep(30),
      rep(60, { mains: "off", mainsSince: 55, events: [{ up: 55, mains: "off" }] }),
      rep(4000, { boot: "b2", bootAt: 3990, mains: "on", mainsSince: 0.6 }),
    ]);
    expect(readable(effects)).toEqual([
      { on: 0.5, detected: 30, reason: "hub" },
      { off: 55, detected: 60, reason: "hub" },
      { on: 3990.6, detected: 4000, reason: "hub-reboot" },
    ]);
  });

  it("an unknown verdict right after a boot changes nothing", () => {
    const { effects } = run([rep(5, { mains: "unknown", mainsSince: null })]);
    expect(effects).toEqual([]);
  });

  it("the power-loss inference survives a core restart", () => {
    const first = run([rep(30), rep(60)]);
    const restored = initialHubDetectorState(persistHubDetector(first.state));
    expect(restored.power).toBe("on");
    const { effects } = run([rep(500, { boot: "b2", bootAt: 480 })], restored);
    expect(readable(effects)).toEqual([
      { off: 60, detected: 500, reason: "hub-reboot", approximate: true },
      { on: 480.5, detected: 500, reason: "hub-reboot" },
    ]);
  });

  it("wakes for the silence alert, then once more for the unknown, then no more", () => {
    const { state } = run([rep(30)]);
    expect(nextHubWakeAt(state)).toBe(s(30) + DEFAULT_HUB_DETECTOR_CONFIG.silentAlertMs);
    const alerted = run([{ tick: 150 }], state).state;
    expect(nextHubWakeAt(alerted)).toBe(s(30) + DEFAULT_HUB_DETECTOR_CONFIG.unknownAfterMs);
    const stale = run([{ tick: 630 }], alerted).state;
    expect(nextHubWakeAt(stale)).toBeNull();
    // a report starts the count again
    expect(nextHubWakeAt(run([rep(700)], stale).state)).toBe(
      s(700) + DEFAULT_HUB_DETECTOR_CONFIG.silentAlertMs,
    );
    expect(nextHubWakeAt(initialHubDetectorState())).toBeNull();
  });
});

describe("hub detector: a long silence makes the light unknown", () => {
  it("after 10 minutes: one effect with the time of the last report, the verdict kept", () => {
    const { effects, state } = run([
      rep(30),
      { tick: 150 },
      { tick: 629 },
      { tick: 630 },
      { tick: 631 },
      { tick: 9000 },
    ]);
    expect(readable(effects)).toEqual([
      { on: 0.5, detected: 30, reason: "hub" },
      { silent: 30, detected: 150 },
      { unknown: 30 },
    ]);
    expect(state).toMatchObject({ stale: true, silentAlerted: true, power: "on", since: s(0.5) });
  });

  it("one late tick tells both the alert and the unknown", () => {
    const { effects } = run([rep(30), { tick: 4000 }]);
    expect(readable(effects).slice(1)).toEqual([{ silent: 30, detected: 4000 }, { unknown: 30 }]);
  });

  it("the next report makes it fresh before anything else; nothing changed, no power effect", () => {
    const { effects, state } = run([rep(30), { tick: 150 }, { tick: 630 }, rep(900)]);
    expect(readable(effects).slice(3)).toEqual([
      "fresh",
      { back: 900, silentFrom: 30, rebooted: false, powerLoss: false },
    ]);
    expect(state).toMatchObject({ stale: false, silentAlerted: false, power: "on", since: s(0.5) });
  });

  it("an outage inside the silence still comes with its real times, after the fresh", () => {
    const { effects, state } = run([
      rep(30),
      { tick: 150 },
      { tick: 630 },
      rep(1500, {
        events: [
          { up: 700.2, mains: "off" },
          { up: 1300.4, mains: "on" },
        ],
        mainsSince: 1300.4,
      }),
    ]);
    expect(readable(effects).slice(3)).toEqual([
      "fresh",
      { back: 1500, silentFrom: 30, rebooted: false, powerLoss: false },
      { off: 700.2, detected: 1500, reason: "hub" },
      { on: 1300.4, detected: 1500, reason: "hub" },
    ]);
    expect(state).toMatchObject({ stale: false, power: "on", since: s(1300.4) });
  });

  it("a hub that lost power in the silence: fresh first, then the inferred outage", () => {
    const { effects } = run([
      rep(30),
      { tick: 150 },
      { tick: 630 },
      rep(2000, { boot: "b2", bootAt: 1980, rst: "poweron", mainsSince: 0.5 }),
    ]);
    expect(readable(effects).slice(3)).toEqual([
      "fresh",
      { off: 30, detected: 2000, reason: "hub-reboot", approximate: true },
      { back: 2000, silentFrom: 30, rebooted: true, powerLoss: true },
      { on: 1980.5, detected: 2000, reason: "hub-reboot" },
    ]);
  });

  it("its own thresholds", () => {
    const config = { silentAlertMs: 60_000, unknownAfterMs: 180_000 };
    let state = run([rep(30)]).state;
    expect(nextHubWakeAt(state, config)).toBe(s(90));
    const alert = stepHubDetector(state, { type: "tick", t: s(90) }, config);
    expect(readable(alert.effects)).toEqual([{ silent: 30, detected: 90 }]);
    state = alert.state;
    expect(nextHubWakeAt(state, config)).toBe(s(210));
    expect(stepHubDetector(state, { type: "tick", t: s(209) }, config).effects).toEqual([]);
    const unknown = stepHubDetector(state, { type: "tick", t: s(210) }, config);
    expect(readable(unknown.effects)).toEqual([{ unknown: 30 }]);
  });
});

describe("hub detector: silences over a core restart", () => {
  it("both flags are saved and loaded", () => {
    const stale = run([rep(30), { tick: 150 }, { tick: 630 }]).state;
    const saved = persistHubDetector(stale);
    expect(saved).toMatchObject({ silentAlerted: true, stale: true, power: "on" });
    const restored = initialHubDetectorState(JSON.parse(JSON.stringify(saved)), s(5000));
    expect(restored).toMatchObject({
      silentAlerted: true,
      stale: true,
      power: "on",
      since: s(0.5),
      lastReport: { t: s(30), boot: "b1", up: 30 },
      startedAt: s(5000),
    });
    const fine = initialHubDetectorState(persistHubDetector(run([rep(30)]).state));
    expect(fine).toMatchObject({ silentAlerted: false, stale: false });
  });

  it("a state saved before the flags existed loads as not alerted and not stale", () => {
    const old = {
      power: "off" as const,
      since: s(10),
      onSinceBeforeOutage: null,
      unverifiedOutage: null,
      lastEsp: { t: s(30), up: 30, boot: "b1" },
      lastPowerEvidence: null,
    };
    expect(initialHubDetectorState(old, s(100))).toEqual({
      power: "off",
      since: s(10),
      lastReport: { t: s(30), boot: "b1", up: 30 },
      appliedUp: null,
      silentAlerted: false,
      stale: false,
      startedAt: s(100),
    });
  });

  it("the core's own downtime is not the hub's silence: both count from the start", () => {
    const saved = persistHubDetector(run([rep(30), rep(60)]).state);
    // The core was down for an hour; the hub may have reported all that time.
    const restored = initialHubDetectorState(saved, s(3660));
    expect(nextHubWakeAt(restored)).toBe(s(3660) + DEFAULT_HUB_DETECTOR_CONFIG.silentAlertMs);
    expect(run([{ tick: 3661 }, { tick: 3779 }], restored).effects).toEqual([]);
    // It reports within its 30 s: nothing to tell, and the count goes on from that report.
    const heard = run([rep(3690)], restored);
    expect(heard.effects).toEqual([]);
    expect(nextHubWakeAt(heard.state)).toBe(s(3690) + DEFAULT_HUB_DETECTOR_CONFIG.silentAlertMs);
    // It stays silent: the alert 2 minutes after the start, unknown 10 minutes after it — both
    // name the last report the core has.
    const silent = run([{ tick: 3780 }, { tick: 4259 }, { tick: 4260 }], restored);
    expect(readable(silent.effects)).toEqual([{ silent: 60, detected: 3780 }, { unknown: 60 }]);
  });

  it("a silence told before the restart is not told again; the unknown still comes", () => {
    const alerted = run([rep(30), { tick: 150 }]).state;
    const restored = initialHubDetectorState(persistHubDetector(alerted), s(400));
    expect(nextHubWakeAt(restored)).toBe(s(400) + DEFAULT_HUB_DETECTOR_CONFIG.unknownAfterMs);
    const { effects, state } = run([{ tick: 520 }, { tick: 1000 }], restored);
    expect(readable(effects)).toEqual([{ unknown: 30 }]);
    // …and the hub's return is told as usual
    expect(readable(run([rep(1100)], state).effects)).toEqual([
      "fresh",
      { back: 1100, silentFrom: 30, rebooted: false, powerLoss: false },
    ]);
  });

  it("a state saved stale stays stale: no second alert, no second unknown, fresh on a report", () => {
    const stale = run([rep(30), { tick: 150 }, { tick: 630 }]).state;
    const restored = initialHubDetectorState(persistHubDetector(stale), s(7200));
    expect(restored.stale).toBe(true);
    expect(nextHubWakeAt(restored)).toBeNull();
    expect(run([{ tick: 7201 }, { tick: 9000 }], restored).effects).toEqual([]);
    const { effects, state } = run(
      [
        rep(9100, {
          mains: "off",
          mainsSince: 8000,
          events: [{ up: 8000, mains: "off" }],
        }),
      ],
      restored,
    );
    expect(readable(effects)).toEqual([
      "fresh",
      { back: 9100, silentFrom: 30, rebooted: false, powerLoss: false },
      { off: 8000, detected: 9100, reason: "hub" },
    ]);
    expect(state).toMatchObject({ stale: false, silentAlerted: false, power: "off" });
  });
});
