/**
 * «Світловий рік» of a building: its last 365 days in numbers (domain lightYear), counted once a day
 * — the API, the link preview and the share picture all read the same numbers — and the answers to
 * its questions (the reader guesses the year's numbers before they are told, and the neighbours
 * vote on what helped them through), counted as they come.
 */
import {
  addDays,
  type LightYear,
  lightYear,
  lightYearDays,
  localDate,
  localMidnight,
  plannedWindows,
} from "@svitlo/domain";
import type { Store } from "@svitlo/storage";
import type { SiteConfig } from "../sites-config.ts";

/** The story's questions. */
export const WRAPPED_QUESTIONS = ["light", "month", "hour", "rescue"] as const;
export type WrappedQuestion = (typeof WRAPPED_QUESTIONS)[number];

/** The answers each question takes: how the guess stood to the truth, a month, a time of day. */
const CHOICES: Record<WrappedQuestion, RegExp> = {
  light: /^(lower2?|right|higher2?)$/,
  month: /^\d{4}-(0[1-9]|1[0-2])$/,
  hour: /^(night|morning|day|evening)$/,
  rescue: /^(powerbank|station|candles|cafe)$/,
};

export function isWrappedChoice(question: WrappedQuestion, choice: string): boolean {
  return CHOICES[question].test(choice);
}

export type WrappedVotes = Record<WrappedQuestion, Record<string, number>>;

export type WrappedDeps = {
  store: Store;
  /** The live list of buildings. */
  sites: () => readonly SiteConfig[];
};

export class WrappedService {
  private readonly deps: WrappedDeps;
  /** By building: the day it was counted on and what came out (null: too little history). */
  private readonly counted = new Map<string, { date: string; year: LightYear | null }>();

  constructor(deps: WrappedDeps) {
    this.deps = deps;
  }

  /** The building's year up to yesterday, or null: unknown building, less than 60 days watched. */
  of(siteId: string, now: number): LightYear | null {
    const site = this.deps.sites().find((s) => s.id === siteId);
    if (!site) return null;
    const today = localDate(now, site.tz);
    const known = this.counted.get(siteId);
    if (known?.date === today) return known.year;
    const year = this.count(site, today, now);
    this.counted.set(siteId, { date: today, year });
    return year;
  }

  /** How many chose each answer, by question. */
  votes(siteId: string): WrappedVotes {
    const tally = this.deps.store.wrappedVotes.tally(siteId);
    return {
      light: tally.light ?? {},
      month: tally.month ?? {},
      hour: tally.hour ?? {},
      rescue: tally.rescue ?? {},
    };
  }

  /** One answer of one reader (a random id their browser keeps); their second one does not count. */
  vote(
    siteId: string,
    question: WrappedQuestion,
    voter: string,
    choice: string,
    now: number,
  ): void {
    this.deps.store.wrappedVotes.cast(siteId, question, voter, choice, now);
  }

  private count(site: SiteConfig, today: string, now: number): LightYear | null {
    const { store } = this.deps;
    const first = store.power.firstAt(site.id);
    const days = lightYearDays(today, first === null ? null : localDate(first, site.tz));
    if (!days) return null;
    const range = {
      start: localMidnight(days.from, site.tz),
      end: localMidnight(addDays(days.to, 1), site.tz),
    };
    // A window of the evening before may run past midnight into the first day.
    const plan = plannedWindows(
      store.schedules.finalDays(site.id, addDays(days.from, -1), days.to),
      site.tz,
    );
    return lightYear({
      from: days.from,
      to: days.to,
      tz: site.tz,
      now,
      outages: store.outages.list(site.id, range),
      plan,
    });
  }
}
