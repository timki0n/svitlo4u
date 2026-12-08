/**
 * Current state of every site, in memory — what /status, the API and SSE answer from instantly.
 */
import {
  type DaySchedule,
  DEFAULT_BEHAVIOR,
  formatHHMM,
  nearestOutageMessage,
  nearestRestoreMessage,
  type PlanContext,
  type PowerState,
  planWindows,
  scheduleLink,
} from "@svitlo/domain";
import type { SiteConfig } from "../sites-config.ts";

/**
 * The plan while the light is not known: what the schedule says of now and of what is next, and
 * nothing that takes the light for granted («світло може зникнути», «мало відбутися»).
 */
function scheduleOnlyMessage(ctx: PlanContext, now: number): string {
  const running =
    ctx.today.status === "EmergencyShutdowns"
      ? undefined
      : planWindows(ctx, now).find((w) => w.start <= now && now < w.end);
  if (running) {
    return `За ${scheduleLink(ctx, "графіком")} зараз відключення до ${formatHHMM(running.end, ctx.tz)}.`;
  }
  return nearestOutageMessage(ctx, now);
}

export type SiteSchedule = {
  today: DaySchedule;
  tomorrow: DaySchedule;
  /** From history: lets windows crossing midnight stay whole. */
  yesterday: DaySchedule | null;
  updatedOn: string | null;
  fetchedAt: number | null;
};

export type SiteState = {
  siteId: string;
  power: PowerState;
  /**
   * Start of the current power state. With `unknown`: when the building was last heard (its hub
   * went silent), or null when nothing was heard from it yet.
   */
  since: number | null;
  schedule: SiteSchedule | null;
  lastEspAt: number | null;
  lastPlugAt: number | null;
  lastVoltage: number | null;
  /**
   * «Обслуговування» (services/maintenance.ts): shown instead of the light until `until`; `power`
   * and `since` meanwhile are what was shown when it began.
   */
  maintenance: { since: number; until: number } | null;
};

export class SiteStateStore {
  private readonly sites = new Map<string, SiteConfig>();
  private readonly states = new Map<string, SiteState>();

  constructor(sites: readonly SiteConfig[]) {
    for (const site of sites) this.add(site);
  }

  /** A building added while the core runs (an owner created it in the bot). */
  add(site: SiteConfig): void {
    this.sites.set(site.id, site);
    if (this.states.has(site.id)) return;
    this.states.set(site.id, {
      siteId: site.id,
      power: "unknown",
      since: null,
      schedule: null,
      lastEspAt: null,
      lastPlugAt: null,
      lastVoltage: null,
      maintenance: null,
    });
  }

  has(siteId: string): boolean {
    return this.sites.has(siteId);
  }

  get(siteId: string): SiteState {
    const state = this.states.get(siteId);
    if (!state) throw new Error(`unknown site ${siteId}`);
    return state;
  }

  site(siteId: string): SiteConfig {
    const site = this.sites.get(siteId);
    if (!site) throw new Error(`unknown site ${siteId}`);
    return site;
  }

  all(): SiteState[] {
    return [...this.states.values()];
  }

  update(siteId: string, patch: Partial<Omit<SiteState, "siteId">>): void {
    Object.assign(this.get(siteId), patch);
  }

  /** The schedule as the plan texts see it (production behaviour), or null before Yasno answered. */
  planContext(siteId: string): PlanContext | null {
    const state = this.get(siteId);
    if (!state.schedule) return null;
    const site = this.site(siteId);
    return {
      tz: site.tz,
      linkUrl: site.linkUrl,
      behavior: DEFAULT_BEHAVIOR,
      today: state.schedule.today,
      tomorrow: state.schedule.tomorrow,
      yesterday: state.schedule.yesterday,
    };
  }

  /** "When will power come back" / "next outage" for the current moment. */
  planTexts(siteId: string, now: number): { restore: string; outage: string } | null {
    const ctx = this.planContext(siteId);
    if (!ctx) return null;
    const state = this.get(siteId);
    const onSince = state.power === "on" ? state.since : null;
    return {
      restore: nearestRestoreMessage(ctx, now),
      outage:
        state.power === "unknown"
          ? scheduleOnlyMessage(ctx, now)
          : nearestOutageMessage(ctx, now, onSince),
    };
  }
}
