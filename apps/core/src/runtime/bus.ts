/**
 * In-process event bus. Synchronous fan-out: a handler runs the moment an event is emitted, so a
 * power event reaches every channel in the same tick. One failing handler never affects others.
 */
import type {
  DetectorEffect,
  PowerReason,
  PowerState,
  ReminderEvent,
  ScheduleNotification,
} from "@svitlo/domain";
import type { RejectReason } from "../adapters/heartbeat.ts";

export type CoreEvents = {
  "power.changed": {
    siteId: string;
    state: "on" | "off";
    at: number;
    detectedAt: number;
    reason: PowerReason;
    approximate: boolean;
    /** The state that just ended ("unknown" right after a first start). */
    previous: PowerState;
    /** Start of the state that just ended (null when unknown). */
    previousSince: number | null;
  };
  "power.false-alarm": { siteId: string; outageStartedAt: number; detectedAt: number };
  /** «Обслуговування» began (or its end moved: `extended`) — services/maintenance.ts. */
  "maintenance.started": {
    siteId: string;
    until: number;
    byUserId: number | null;
    extended: boolean;
  };
  /** «Обслуговування» is over at `at`; a light other than before it comes as power.changed. */
  "maintenance.ended": { siteId: string; at: number; startedAt: number };
  /** An owner's building got another address (and the queue YASNO gives it). */
  "site.moved": { siteId: string; byUserId: number };
  "power.blip": { siteId: string; from: number; to: number };
  "power.network-gap": {
    siteId: string;
    from: number;
    to: number;
    confirmedBy: "zigbee" | "uptime";
  };
  /**
   * Yasno said something new; `changed`: a day got another schedule (often it is the same one,
   * published again with a later date).
   */
  "schedule.updated": { siteId: string; changed: boolean };
  "schedule.notification": { siteId: string; notification: ScheduleNotification };
  "reminder.due": { siteId: string; event: ReminderEvent; power: "on" | "off" | "unknown" };
  "voltage.sample": { siteId: string; t: number; voltage: number };
  /** Low or high voltage confirmed: average of the check (V), when it began; critical = very low. */
  "voltage.alert": {
    siteId: string;
    kind: "low" | "high";
    critical: boolean;
    voltage: number;
    since: number;
  };
  /** Back to normal for 2 minutes: their average (V). */
  "voltage.stabilized": {
    siteId: string;
    kind: "low" | "high";
    voltage: number;
    since: number;
    at: number;
  };
  "heartbeat.rejected": { reason: RejectReason; remote: string; deviceId?: string };
  /** A hub site's hub has been silent since `since` (no internet or a dead hub, not an outage). */
  "hub.silent": { siteId: string; deviceId: string; since: number; detectedAt: number };
  /** The hub is back; `powerLoss`: it rebooted because it lost power (no UPS or it ran out). */
  "hub.back": {
    siteId: string;
    deviceId: string;
    silentFrom: number;
    at: number;
    rebooted: boolean;
    powerLoss: boolean;
  };
  /**
   * The hub has been silent for so long that the site's light is shown as unknown since `since`
   * (the hub's last report). Not a power change: no notice to subscribers.
   */
  "hub.unknown": { siteId: string; deviceId: string; since: number };
  /** The hub reports again: the site shows the light by its reports (power changes follow, if any). */
  "hub.fresh": { siteId: string; deviceId: string };
  /** The hub came back from a restart on another firmware (an update, or flashed by hand). */
  "hub.updated": { siteId: string; deviceId: string; from: string; to: string };
  /** A new firmware did not confirm itself: the hub went back to `fw` and won't take `version`. */
  "hub.update-rejected": { siteId: string; deviceId: string; version: string; fw: string | null };
  /** «Залишити заявку»: someone wants Світло4U at an address with no building. */
  "request.new": {
    id: number;
    address: string;
    group: string | null;
    /** Can run Світло4U in the building; the next three only then. */
    canAdmin: boolean;
    /** An old phone that can stay on charge. */
    sparePhone: boolean;
    routerOk: boolean;
    wantsVoltage: boolean;
    contact: string;
  };
  /** The plug fell silent shorter than the hub's alert delay: a problem of the link, not the light. */
  "hub.link-gap": {
    siteId: string;
    deviceId: string;
    /** Such gaps since the hub started, and the longest, s. */
    gaps: number;
    longest: number | null;
    rssi: number | null;
  };
  "zigbee.bridge": { online: boolean };
  "yasno.error": { error: string; failures: number };
  "yasno.recovered": { failures: number };
};

export type DetectorEffectEvent = Exclude<DetectorEffect, { type: "probe" }>;

type Handler<T> = (payload: T) => void | Promise<void>;

export class EventBus<E extends Record<string, unknown> = CoreEvents> {
  private readonly handlers = new Map<keyof E, Set<Handler<never>>>();
  private readonly onError: (type: keyof E, error: unknown) => void;

  constructor(onError: (type: keyof E, error: unknown) => void = () => {}) {
    this.onError = onError;
  }

  on<K extends keyof E>(type: K, handler: Handler<E[K]>): () => void {
    let set = this.handlers.get(type);
    if (!set) {
      set = new Set();
      this.handlers.set(type, set);
    }
    set.add(handler as Handler<never>);
    return () => set.delete(handler as Handler<never>);
  }

  emit<K extends keyof E>(type: K, payload: E[K]): void {
    for (const handler of this.handlers.get(type) ?? []) {
      try {
        const result = (handler as Handler<E[K]>)(payload);
        if (result instanceof Promise) result.catch((error: unknown) => this.onError(type, error));
      } catch (error) {
        this.onError(type, error);
      }
    }
  }
}

export type Bus = EventBus<CoreEvents>;
