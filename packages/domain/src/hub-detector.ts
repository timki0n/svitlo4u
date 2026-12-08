/**
 * Power detector of a hub site (docs/hub-protocol.md): the hub sits on the router's UPS, watches
 * its Zigbee plug and decides itself when the mains went and came back. This reducer turns its
 * reports into power changes at the times the hub measured, alerts when the hub goes silent (on a
 * UPS that means no internet, not an outage) and infers an outage when the hub itself lost power.
 * A hub silent for long makes its last verdict stale: the light there is not known any more, until
 * the next report (which still brings the changes the hub kept, at their real times).
 *
 * Pure reducer like the ESP detector: stepHubDetector(state, input) → { state, effects }.
 */
import type { PersistedDetector, PowerReason, PowerState } from "./power-detector.ts";

export type HubDetectorConfig = {
  /** No report from the hub this long → admin alert. */
  silentAlertMs: number;
  /** No report this long → the last verdict is too old to stand for the light now. */
  unknownAfterMs: number;
};

export const DEFAULT_HUB_DETECTOR_CONFIG: HubDetectorConfig = {
  silentAlertMs: 2 * 60_000,
  unknownAfterMs: 10 * 60_000,
};

export type HubMains = "on" | "off" | "unknown";

export type HubReport = {
  /** When the core received it. */
  t: number;
  boot: string;
  /** Hub uptime, seconds (with milliseconds), when the report was built. */
  up: number;
  rst: string;
  /** The hub's current verdict about the mains. */
  mains: HubMains;
  /** Hub uptime (s) when the current verdict began. */
  mainsSince: number | null;
  /** Mains changes not yet acknowledged, by hub uptime (s); negative: before this boot. */
  events: readonly { up: number; mains: "on" | "off" }[];
};

export type HubInput = { type: "report"; report: HubReport } | { type: "tick"; t: number };

export type HubDetectorState = {
  /** The hub's last verdict and when it began; a silence leaves them as they were (see `stale`). */
  power: PowerState;
  since: number | null;
  lastReport: { t: number; boot: string; up: number } | null;
  /** Latest event uptime applied in the current boot: resent events are skipped. */
  appliedUp: number | null;
  silentAlerted: boolean;
  /**
   * The hub has been silent for `unknownAfterMs`: `power` is its last word, not the light now.
   * `power` and `since` are kept, so the changes the hub tells later apply to them as usual.
   */
  stale: boolean;
  /** When this run of the core began (null: not told): its downtime is not the hub's silence. */
  startedAt: number | null;
};

/** The hub detector's saved state: the ESP detector's shape and its own flags (absent in old rows). */
export type PersistedHubDetector = PersistedDetector & {
  silentAlerted?: boolean;
  stale?: boolean;
};

export type HubEffect =
  | {
      type: "power";
      state: "on" | "off";
      at: number;
      detectedAt: number;
      reason: PowerReason;
      approximate: boolean;
    }
  /** The hub has been silent since `since`. */
  | { type: "hub-silent"; since: number; detectedAt: number }
  /** The hub is back after a silence; `powerLoss`: it rebooted because it lost power. */
  | { type: "hub-back"; silentFrom: number; at: number; rebooted: boolean; powerLoss: boolean }
  /** Silent for too long: the light is not known any more; `since`: the hub's last report. */
  | { type: "hub-unknown"; since: number }
  /** A report after that: the detector's `power`/`since` stand again (before the report's own effects). */
  | { type: "hub-fresh" };

export type HubStep = { state: HubDetectorState; effects: HubEffect[] };

/** Reset reasons that mean the hub lost power (as in the ESP protocol). */
const POWER_LOSS_RESETS = new Set(["poweron", "brownout"]);

/**
 * An event from before the hub's boot (it outlived a restart, `up` < 0) is news only if it is
 * later than the start of the state the core already has: the core may have applied it from a
 * report whose answer the hub never got. The slack covers the hub's clock over the restart.
 */
const CARRIED_SLACK_MS = 3_000;

/**
 * `startedAt`: when this run of the core began. A silence already told before the restart (the
 * saved flags) stays told; otherwise it is counted from the start, not through the downtime.
 */
export function initialHubDetectorState(
  persisted?: PersistedHubDetector | null,
  startedAt: number | null = null,
): HubDetectorState {
  const last = persisted?.lastEsp;
  return {
    power: persisted?.power ?? "unknown",
    since: persisted?.since ?? null,
    lastReport:
      last && last.boot !== null && last.up !== null
        ? { t: last.t, boot: last.boot, up: last.up }
        : null,
    appliedUp: null,
    silentAlerted: persisted?.silentAlerted ?? false,
    stale: persisted?.stale ?? false,
    startedAt,
  };
}

/** Stored in the same shape as the ESP detector: the last report rides in `lastEsp`. */
export function persistHubDetector(state: HubDetectorState): PersistedHubDetector {
  return {
    power: state.power,
    since: state.since,
    onSinceBeforeOutage: null,
    unverifiedOutage: null,
    lastEsp: state.lastReport
      ? { t: state.lastReport.t, up: state.lastReport.up, boot: state.lastReport.boot }
      : null,
    lastPowerEvidence: state.power === "on" && state.lastReport ? state.lastReport.t : null,
    silentAlerted: state.silentAlerted,
    stale: state.stale,
  };
}

/**
 * Since when the hub's silence counts: its last report, or the core's start when that is later
 * (the hub may have reported all the while the core was down).
 */
function silenceStart(state: HubDetectorState): number | null {
  if (!state.lastReport) return null;
  return Math.max(state.lastReport.t, state.startedAt ?? Number.NEGATIVE_INFINITY);
}

export function stepHubDetector(
  state: HubDetectorState,
  input: HubInput,
  config: HubDetectorConfig = DEFAULT_HUB_DETECTOR_CONFIG,
): HubStep {
  if (input.type === "report") return report(state, input.report);
  const last = state.lastReport;
  const from = silenceStart(state);
  if (!last || from === null) return { state, effects: [] };
  const silent = input.t - from;
  const effects: HubEffect[] = [];
  let next = state;
  if (!state.silentAlerted && silent >= config.silentAlertMs) {
    next = { ...next, silentAlerted: true };
    effects.push({ type: "hub-silent", since: last.t, detectedAt: input.t });
  }
  if (!state.stale && silent >= config.unknownAfterMs) {
    next = { ...next, stale: true };
    effects.push({ type: "hub-unknown", since: last.t });
  }
  return { state: next, effects };
}

function report(state: HubDetectorState, r: HubReport): HubStep {
  const effects: HubEffect[] = [];
  const s: HubDetectorState = { ...state };
  // Heard again: the verdict the detector kept stands, then this report changes it as usual.
  if (state.stale) {
    effects.push({ type: "hub-fresh" });
    s.stale = false;
  }
  const at = (up: number) => r.t - Math.round((r.up - up) * 1000);
  const change = (to: "on" | "off", when: number, reason: PowerReason, approximate: boolean) => {
    // Never before the current state began: the order of the timeline must hold.
    const t = s.since !== null && when < s.since ? s.since : Math.min(when, r.t);
    effects.push({ type: "power", state: to, at: t, detectedAt: r.t, reason, approximate });
    s.power = to;
    s.since = t;
  };

  const prev = state.lastReport;
  const newBoot = prev !== null && prev.boot !== r.boot;
  const powerLoss = newBoot && POWER_LOSS_RESETS.has(r.rst);
  if (newBoot) s.appliedUp = null;
  // The hub lost power: the mains went around its last report (the hub had no UPS or it ran out).
  if (powerLoss && prev && s.power === "on") change("off", prev.t, "hub-reboot", true);
  if (state.silentAlerted && prev) {
    effects.push({ type: "hub-back", silentFrom: prev.t, at: r.t, rebooted: newBoot, powerLoss });
    s.silentAlerted = false;
  }

  for (const event of [...r.events].sort((a, b) => a.up - b.up)) {
    if (s.appliedUp !== null && event.up <= s.appliedUp) continue;
    s.appliedUp = event.up;
    if (event.up < 0 && s.since !== null && at(event.up) <= s.since + CARRIED_SLACK_MS) continue;
    if (event.mains !== s.power) change(event.mains, at(event.up), "hub", false);
  }
  // The current verdict covers what no event said (e.g. the first report after a boot).
  if (r.mains !== "unknown" && r.mains !== s.power) {
    const when = r.mainsSince !== null ? at(r.mainsSince) : r.t;
    change(r.mains, when, powerLoss ? "hub-reboot" : "hub", r.mainsSince === null);
  }

  s.lastReport = { t: r.t, boot: r.boot, up: r.up };
  return { state: s, effects };
}

export function nextHubWakeAt(
  state: HubDetectorState,
  config: HubDetectorConfig = DEFAULT_HUB_DETECTOR_CONFIG,
): number | null {
  const from = silenceStart(state);
  if (from === null) return null;
  const due: number[] = [];
  if (!state.silentAlerted) due.push(from + config.silentAlertMs);
  if (!state.stale) due.push(from + config.unknownAfterMs);
  return due.length > 0 ? Math.min(...due) : null;
}
