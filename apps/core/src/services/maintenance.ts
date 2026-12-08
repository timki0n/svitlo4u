/**
 * «Обслуговування»: the owner of a building (or the admin) is about to unplug its plug, move the
 * hub or change the router. For 30 minutes, an hour or three nothing the building's hub (or ESP)
 * reports is recorded or announced — no outage, no «хаб мовчить» — and the building shows
 * «Обслуговування» instead of the light. The power services keep listening meanwhile; at the end
 * the light they give then is set against the one shown before: the same goes on from when it
 * began, another is told to subscribers like any change (as of the end, approximate).
 *
 * Kept in the database: a pause outlives a restart of the core, and one that ended while the core
 * was down ends at its start.
 */
import type { PowerState } from "@svitlo/domain";
import type { MaintenanceRow, Store } from "@svitlo/storage";
import type { Bus } from "../runtime/bus.ts";
import type { Clock, Timer } from "../runtime/clock.ts";
import type { SiteStateStore } from "./state.ts";

/** What the owner can choose, minutes. */
export const MAINTENANCE_MINUTES = [30, 60, 180] as const;
export type MaintenanceMinutes = (typeof MAINTENANCE_MINUTES)[number];

/** The light shown before a pause, which its end compares with. */
export type ShownLight = { power: PowerState; since: number | null };

/** A building's power service, as a pause needs it. */
export type Pausable = {
  /** The pause is over: the light now against `before`, told when it changed (at `at`). */
  resume(before: ShownLight, at: number): void;
};

export type MaintenanceDeps = {
  store: Store;
  bus: Bus;
  clock: Clock;
  state: SiteStateStore;
  /** The building's power service (its hub's, or its ESP's); null for none. */
  service: (siteId: string) => Pausable | null;
};

export class MaintenanceService {
  private readonly deps: MaintenanceDeps;
  private readonly pauses = new Map<string, MaintenanceRow>();
  private readonly timers = new Map<string, Timer>();

  constructor(deps: MaintenanceDeps) {
    this.deps = deps;
  }

  /** Pauses kept from the last run: the light they froze is shown again; those over end now. */
  restore(): void {
    const { store, state, clock } = this.deps;
    for (const row of store.maintenance.list()) {
      if (!state.has(row.siteId)) {
        store.maintenance.clear(row.siteId);
        continue;
      }
      this.pauses.set(row.siteId, row);
      state.update(row.siteId, {
        power: row.power as PowerState,
        since: row.since,
        maintenance: { since: row.startedAt, until: row.until },
      });
      if (row.until <= clock.now()) this.end(row.siteId);
      else this.arm(row);
    }
  }

  /** The pause of a building now, or null. */
  active(siteId: string): MaintenanceRow | null {
    return this.pauses.get(siteId) ?? null;
  }

  /** Start one (or move the end of one going on): `minutes` from now. */
  start(siteId: string, minutes: MaintenanceMinutes, byUserId: number | null): MaintenanceRow {
    const { store, state, clock, bus } = this.deps;
    const now = clock.now();
    const current = this.pauses.get(siteId);
    // A pause going on keeps the light it froze; a new one freezes the light shown now.
    const shown = current ?? state.get(siteId);
    const row: MaintenanceRow = {
      siteId,
      startedAt: current?.startedAt ?? now,
      until: now + minutes * 60_000,
      byUserId,
      power: shown.power,
      since: shown.since,
    };
    store.maintenance.set(row);
    this.pauses.set(siteId, row);
    state.update(siteId, { maintenance: { since: row.startedAt, until: row.until } });
    this.arm(row);
    bus.emit("maintenance.started", { siteId, until: row.until, byUserId, extended: !!current });
    return row;
  }

  /** It is over (its time came, or someone ended it): the light is set against the one before. */
  end(siteId: string): boolean {
    const row = this.pauses.get(siteId);
    if (!row) return false;
    const { store, state, clock, bus } = this.deps;
    this.deps.clock.clearTimer(this.timers.get(siteId) ?? null);
    this.timers.delete(siteId);
    this.pauses.delete(siteId);
    store.maintenance.clear(siteId);
    const at = Math.min(clock.now(), Math.max(row.until, row.startedAt));
    const before = { power: row.power as PowerState, since: row.since };
    state.update(siteId, { maintenance: null, power: before.power, since: before.since });
    this.deps.service(siteId)?.resume(before, at);
    bus.emit("maintenance.ended", { siteId, at, startedAt: row.startedAt });
    return true;
  }

  private arm(row: MaintenanceRow): void {
    const { clock } = this.deps;
    clock.clearTimer(this.timers.get(row.siteId) ?? null);
    this.timers.set(
      row.siteId,
      clock.setTimer(row.until, () => {
        this.timers.delete(row.siteId);
        this.end(row.siteId);
      }),
    );
  }

  stop(): void {
    for (const timer of this.timers.values()) this.deps.clock.clearTimer(timer);
    this.timers.clear();
  }
}
