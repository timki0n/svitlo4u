/**
 * Power service of a hub site (docs/hub-protocol.md): runs the hub detector on the hub's reports,
 * executes its effects (DB writes, bus events) and wakes it for the silence alert and for the
 * moment a long silence makes the light unknown.
 *
 * The detector keeps the hub's last verdict through a silence; the `state` store holds what the
 * site shows: that verdict, or «unknown since the last report» while the hub is silent for long.
 */
import {
  DEFAULT_HUB_DETECTOR_CONFIG,
  type HubDetectorConfig,
  type HubDetectorState,
  type HubEffect,
  type HubInput,
  initialHubDetectorState,
  nextHubWakeAt,
  persistHubDetector,
  stepHubDetector,
} from "@svitlo/domain";
import type { Store } from "@svitlo/storage";
import type { HubReportEvent } from "../adapters/hub.ts";
import type { Bus } from "../runtime/bus.ts";
import type { Clock, Timer } from "../runtime/clock.ts";
import type { HubDeviceConfig, SiteConfig } from "../sites-config.ts";
import type { Pausable, ShownLight } from "./maintenance.ts";
import type { HubStatus } from "./ownership.ts";
import type { SiteState, SiteStateStore } from "./state.ts";

/** Saved at least this often while reports come (the last report survives a core restart). */
const PERSIST_EVERY_MS = 60_000;
/** The hub's Wi-Fi goes to its history on a change, and this often without one. */
const HEALTH_EVERY_MS = 10 * 60_000;

export type HubPowerServiceDeps = {
  site: SiteConfig;
  hub: HubDeviceConfig;
  store: Store;
  bus: Bus;
  clock: Clock;
  state: SiteStateStore;
  /** «Обслуговування»: nothing is recorded or announced (services/maintenance.ts). */
  paused?: (siteId: string) => boolean;
};

export class HubPowerService implements Pausable {
  private readonly deps: HubPowerServiceDeps;
  private detector: HubDetectorState;
  private wakeTimer: Timer | null = null;
  private savedAt = Number.NEGATIVE_INFINITY;
  /** The previous report's boot / firmware / rolled-back version (this core run). */
  private last: { boot: string; fw: string | null; rejected: string | null } | null = null;
  /** The last report as «Мої будинки» shows it. */
  private latest: HubReportEvent | null = null;
  /** The last reading of the hub's Wi-Fi put into its history: when, and what it said. */
  private health: { t: number; key: string } | null = null;
  /** The boot already put into the hub's boots (this core run). */
  private bootKept: string | null = null;

  constructor(deps: HubPowerServiceDeps) {
    this.deps = deps;
    // The core's own downtime is not the hub's silence: it counts from this start.
    this.detector = initialHubDetectorState(
      deps.store.detector.load(deps.site.id),
      deps.clock.now(),
    );
    deps.state.update(deps.site.id, this.shown());
  }

  private get config(): HubDetectorConfig {
    const { hub } = this.deps;
    return {
      silentAlertMs: hub.silentAlertMs,
      unknownAfterMs: hub.unknownAfterMs ?? DEFAULT_HUB_DETECTOR_CONFIG.unknownAfterMs,
    };
  }

  /** What the site shows: the hub's verdict, or unknown since its last report after a long silence. */
  private shown(): Pick<SiteState, "power" | "since"> {
    const d = this.detector;
    return d.stale
      ? { power: "unknown", since: d.lastReport?.t ?? null }
      : { power: d.power, since: d.since };
  }

  get siteId(): string {
    return this.deps.site.id;
  }

  get detectorState(): HubDetectorState {
    return this.detector;
  }

  start(): void {
    this.schedule();
  }

  stop(): void {
    this.deps.clock.clearTimer(this.wakeTimer);
    this.wakeTimer = null;
    this.persist();
  }

  /** What the owner sees in «Мої будинки». */
  status(): HubStatus {
    const r = this.latest;
    return {
      // Nothing since the core started: the last report it saved before that.
      lastReportAt: r?.t ?? this.detector.lastReport?.t ?? null,
      fw: r?.fw ?? null,
      paired: r?.paired ?? null,
      mains: r?.mains ?? null,
      voltage: r?.voltage ?? null,
      linkGaps: r?.linkGaps ?? null,
      alertDelay: r?.alertDelay ?? null,
      rssi: r?.rssiAvg ?? r?.rssi ?? null,
      wifiRssi: r?.wifi?.rssi ?? null,
    };
  }

  onReport(event: HubReportEvent): void {
    const { state, store, bus } = this.deps;
    this.noticeFirmware(event);
    this.noticeLinkGaps(event);
    this.keepHealth(event);
    this.keepBoot(event);
    this.keepSilences(event);
    this.latest = event;
    state.update(this.siteId, {
      lastEspAt: event.t,
      ...(event.mains === "on" ? { lastPlugAt: event.t } : {}),
      ...(event.voltage !== null && event.mains === "on" ? { lastVoltage: event.voltage } : {}),
    });
    if (event.voltage !== null && event.mains === "on" && !this.paused) {
      store.voltage.add(this.siteId, [{ t: event.t, voltage: event.voltage }]);
      bus.emit("voltage.sample", { siteId: this.siteId, t: event.t, voltage: event.voltage });
    }
    this.input({
      type: "report",
      report: {
        t: event.t,
        boot: event.boot,
        up: event.up,
        rst: event.rst,
        mains: event.mains,
        mainsSince: event.mainsSince,
        events: event.events,
      },
    });
    if (this.deps.clock.now() - this.savedAt >= PERSIST_EVERY_MS) this.persist();
  }

  /**
   * The hub's Wi-Fi into its history: every drop, forced reconnect, lost report and channel change
   * by the time of the report that told of it (the signal alone only every 10 minutes).
   */
  private keepHealth(event: HubReportEvent): void {
    const w = event.wifi;
    if (!w) return;
    const key = [event.boot, w.channel, w.drops, w.kicks, w.lost, w.redone].join(" ");
    if (this.health && this.health.key === key && event.t - this.health.t < HEALTH_EVERY_MS) return;
    this.health = { t: event.t, key };
    const whole = (x: number | null) => (x === null ? null : Math.round(x));
    this.deps.store.hubHealth.add({
      hubId: this.deps.hub.id,
      t: event.t,
      boot: event.boot,
      wifiRssi: whole(w.rssi),
      wifiChannel: whole(w.channel),
      drops: w.drops,
      dropReason: w.reason,
      lastDown: w.lastDown,
      kicks: w.kicks,
      lost: w.lost,
      redone: w.redone,
      plugRssi: whole(event.rssiAvg ?? event.rssi),
      plugGaps: event.linkGaps,
      zbChannel: event.zbChannel,
      radioNoack: event.radio?.noack ?? null,
      radioAckCoex: event.radio?.ackCoex ?? null,
      radioRxCoex: event.radio?.rxCoex ?? null,
      radioBusy: event.radio?.busy ?? null,
      radioCrc: event.radio?.crc ?? null,
      errConn: w.errors?.conn ?? null,
      errSend: w.errors?.send ?? null,
      errWait: w.errors?.wait ?? null,
    });
  }

  /** A boot the core has not seen yet: when it began, why, and the hub's own word on it. */
  private keepBoot(event: HubReportEvent): void {
    if (this.bootKept === event.boot) return;
    this.bootKept = event.boot;
    this.deps.store.hubBoots.add({
      hubId: this.deps.hub.id,
      boot: event.boot,
      t: event.t,
      startedAt: event.t - Math.round(event.up * 1000),
      rst: event.rst,
      why: event.why,
      fw: event.fw,
    });
  }

  /**
   * The hub's journal of the plug's silences, at the times the hub measured. The hub repeats an
   * entry until a report with it is acknowledged; the table keeps each once.
   */
  private keepSilences(event: HubReportEvent): void {
    const ms = (s: number | null) => (s === null ? null : Math.round(s * 1000));
    for (const s of event.silences) {
      this.deps.store.hubSilences.add({
        hubId: this.deps.hub.id,
        boot: event.boot,
        upMs: Math.round(s.up * 1000),
        t: event.t - Math.round((event.up - s.up) * 1000),
        lenMs: Math.round(s.len * 1000),
        readsOk: s.readsOk,
        readsFailed: s.readsFailed,
        heldMs: Math.round(s.held * 1000),
        reports: s.reports,
        conns: s.conns,
        drops: s.drops,
        sinceReportMs: ms(s.sinceReport),
        endSinceReportMs: ms(s.endSinceReport),
        end: s.end,
        off: s.off,
        saved: s.saved,
        plugRssi: s.rssi === null ? null : Math.round(s.rssi),
        radioNoack: s.radio?.noack ?? null,
        radioAckCoex: s.radio?.ackCoex ?? null,
        radioRxCoex: s.radio?.rxCoex ?? null,
        radioBusy: s.radio?.busy ?? null,
        radioCrc: s.radio?.crc ?? null,
        stNoack: s.failed?.noack ?? null,
        stBusy: s.failed?.busy ?? null,
        stOther: s.failed?.other ?? null,
        stLast: s.failed?.last ?? null,
      });
    }
  }

  /** The plug fell silent for a while but the hub judged it the radio, not the mains. */
  private noticeLinkGaps(event: HubReportEvent): void {
    const before = this.latest;
    if (event.linkGaps === null || !before || before.boot !== event.boot) return;
    const was = before.linkGaps ?? 0;
    if (event.linkGaps <= was) return;
    this.deps.bus.emit("hub.link-gap", {
      siteId: this.siteId,
      deviceId: this.deps.hub.id,
      gaps: event.linkGaps,
      longest: event.longestGap,
      rssi: event.rssi,
    });
  }

  /** A new boot on another firmware: updated, or a new image rolled back. */
  private noticeFirmware(event: HubReportEvent): void {
    const rejected = event.ota?.rejected ?? null;
    const last = this.last;
    this.last = { boot: event.boot, fw: event.fw, rejected };
    if (!last || last.boot === event.boot) return;
    const deviceId = this.deps.hub.id;
    if (rejected && rejected !== last.rejected) {
      this.deps.bus.emit("hub.update-rejected", {
        siteId: this.siteId,
        deviceId,
        version: rejected,
        fw: event.fw,
      });
    } else if (last.fw && event.fw && event.fw !== last.fw) {
      this.deps.bus.emit("hub.updated", {
        siteId: this.siteId,
        deviceId,
        from: last.fw,
        to: event.fw,
      });
    }
  }

  private input(input: HubInput): void {
    const before = this.detector;
    const step = stepHubDetector(before, input, this.config);
    this.detector = step.state;
    let previous = { power: before.power, since: before.since };
    let saved = false;
    for (const effect of step.effects) {
      this.apply(effect, previous);
      if (effect.type === "power") {
        previous = { power: effect.state, since: effect.at };
        saved = true;
      }
    }
    // A silence told (or over) must survive a restart: the alert is not repeated after it.
    if (step.effects.length > 0 && !saved) this.persist();
    this.schedule();
  }

  private get paused(): boolean {
    return this.deps.paused?.(this.siteId) ?? false;
  }

  /**
   * «Обслуговування» is over: the hub's light now against the one shown before it. The same goes
   * on from when it began; another is recorded and announced as of the end (approximate); a hub
   * silent for long leaves the light unknown, as it would without the pause.
   */
  resume(before: ShownLight, at: number): void {
    const { state, store, bus } = this.deps;
    const siteId = this.siteId;
    const now = this.shown();
    if (now.power === "unknown") {
      state.update(siteId, now);
      return;
    }
    if (now.power === before.power) {
      if (before.since !== null) this.detector = { ...this.detector, since: before.since };
      this.persist();
      state.update(siteId, { power: before.power, since: before.since });
      return;
    }
    const change = {
      type: "power" as const,
      state: now.power,
      at,
      detectedAt: at,
      reason: "maintenance" as const,
      approximate: true,
    };
    store.power.record(siteId, change, at);
    this.detector = { ...this.detector, since: at };
    this.persist();
    state.update(siteId, { power: now.power, since: at });
    bus.emit("power.changed", {
      siteId,
      state: now.power,
      at,
      detectedAt: at,
      reason: "maintenance",
      approximate: true,
      previous: before.power,
      previousSince: before.since,
    });
  }

  private apply(effect: HubEffect, previous: Pick<HubDetectorState, "power" | "since">): void {
    const { bus, store, clock, state } = this.deps;
    const siteId = this.siteId;
    // «Обслуговування»: the detector goes on, nothing it decides is kept or told (resume).
    if (this.paused) {
      if (effect.type === "power") this.persist();
      return;
    }
    switch (effect.type) {
      case "power":
        store.power.record(siteId, effect, clock.now());
        this.persist(); // a power change must survive a crash right away
        state.update(siteId, { power: effect.state, since: effect.at });
        bus.emit("power.changed", {
          siteId,
          state: effect.state,
          at: effect.at,
          detectedAt: effect.detectedAt,
          reason: effect.reason,
          approximate: effect.approximate,
          previous: previous.power,
          previousSince: previous.since,
        });
        break;
      case "hub-silent":
        bus.emit("hub.silent", {
          siteId,
          deviceId: this.deps.hub.id,
          since: effect.since,
          detectedAt: effect.detectedAt,
        });
        break;
      case "hub-back":
        bus.emit("hub.back", {
          siteId,
          deviceId: this.deps.hub.id,
          silentFrom: effect.silentFrom,
          at: effect.at,
          rebooted: effect.rebooted,
          powerLoss: effect.powerLoss,
        });
        break;
      // Not a power change: the site only stops (and starts again) showing the hub's last word.
      case "hub-unknown":
        state.update(siteId, { power: "unknown", since: effect.since });
        bus.emit("hub.unknown", { siteId, deviceId: this.deps.hub.id, since: effect.since });
        break;
      case "hub-fresh":
        state.update(siteId, { power: previous.power, since: previous.since });
        bus.emit("hub.fresh", { siteId, deviceId: this.deps.hub.id });
        break;
    }
  }

  private schedule(): void {
    const { clock } = this.deps;
    clock.clearTimer(this.wakeTimer);
    this.wakeTimer = null;
    const wake = nextHubWakeAt(this.detector, this.config);
    if (wake === null) return;
    this.wakeTimer = clock.setTimer(wake, () => {
      this.wakeTimer = null;
      this.input({ type: "tick", t: Math.max(wake, clock.now()) });
    });
  }

  private persist(): void {
    const now = this.deps.clock.now();
    this.deps.store.detector.save(this.siteId, persistHubDetector(this.detector), now);
    this.savedAt = now;
  }
}
