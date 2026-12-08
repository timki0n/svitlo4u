/**
 * The hubs as a fleet: every hub the core knows — sites.yaml's and the bench's, with a building or
 * not yet — what it last said it runs, and which firmware it gets (docs/hub-protocol.md → Updates):
 * the stable releases (the default), the test ones too (the hubs that try a version before the
 * rest), exactly one version, or none. The admin chooses with /firmware in the bot.
 */
import type { HubRow, Store } from "@svitlo/storage";
import type { HubReportEvent } from "../adapters/hub.ts";
import { escapeHtml } from "../channels/messages.ts";
import type { Clock } from "../runtime/clock.ts";
import type { SiteConfig } from "../sites-config.ts";
import { compareVersions, type FirmwareService, type HubBuild } from "./firmware.ts";

/** "latest" (the stable releases), "test", "off" or a pinned "x.y.z". */
const POLICY = /^(latest|test|off|\d{1,4}\.\d{1,4}\.\d{1,4})$/;
/** What a hub runs is written to its row on a change, else this often (its reports come every 30 s). */
const SEEN_EVERY_MS = 10 * 60_000;
/** /firmware lists this many hubs; the ones on their own policy come first. */
const LIST_MAX = 40;

const USAGE =
  "/firmware <code>hub</code> stable|test|off|<code>x.y.z</code> — які версії отримує хаб: стабільні, ще й тестові (першим), лише одну або жодної.";

/** The admin's word → a policy: `stable` is "latest"; null when it is none of them. */
export function firmwarePolicy(word: string): string | null {
  const w = word.trim().toLowerCase();
  if (w === "stable") return "latest";
  return POLICY.test(w) ? w : null;
}

function describePolicy(policy: string): string {
  if (policy === "latest") return "стабільні";
  if (policy === "test") return "тестові";
  if (policy === "off") return "без оновлень";
  return `лише ${policy}`;
}

function ago(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 2) return "щойно";
  if (minutes < 120) return `${minutes} хв тому`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} год тому` : `${Math.round(hours / 24)} дн тому`;
}

export type FleetDeps = {
  store: Store;
  clock: Clock;
  sites: () => readonly SiteConfig[];
  /** Null: the core keeps no firmware (no cache), nothing is offered. */
  firmware: () => FirmwareService | null;
};

export class HubFleet {
  private readonly deps: FleetDeps;
  private readonly written = new Map<string, { fw: string | null; build: string; t: number }>();

  constructor(deps: FleetDeps) {
    this.deps = deps;
  }

  /** A verified report: what the hub runs goes to its row (on a change, else every 10 minutes). */
  seen(event: HubReportEvent): void {
    const build = event.build ?? "?";
    const last = this.written.get(event.deviceId);
    if (last && last.fw === event.fw && last.build === build && event.t - last.t < SEEN_EVERY_MS)
      return;
    this.written.set(event.deviceId, { fw: event.fw, build, t: event.t });
    this.deps.store.hubs.seen(event.deviceId, event.fw, build, event.t);
  }

  /** The hub's policy: its row's; `fallback` (its device config's) when it has no row. */
  policyOf(hubId: string, fallback: string): string {
    return this.deps.store.hubs.get(hubId)?.firmware ?? fallback;
  }

  /** /firmware: with `<hub> <policy>` sets it; with `<hub>` shows it; else the whole fleet. */
  command(args: string): string {
    const [id = "", word = ""] = args.trim().split(/\s+/);
    if (!id) return this.list();
    const row = this.deps.store.hubs.get(id);
    if (!row) return `Такого хаба немає: <code>${escapeHtml(id)}</code>.\n\n${USAGE}`;
    const policy = word ? firmwarePolicy(word) : null;
    if (!policy) return `${this.line(row)}\n\n${USAGE}`;
    this.deps.store.hubs.setFirmware(row.id, policy);
    return this.confirmation(row, policy);
  }

  private confirmation(row: HubRow, policy: string): string {
    const id = `<code>${row.id}</code>`;
    const build = (row.build ?? "prod") as HubBuild;
    const firmware = this.deps.firmware();
    const then = "Діє з його наступного звіту; оновлюється хаб, коли світло є.";
    if (policy === "off") return `⏸ ${id} більше не оновлюватиметься.`;
    if (policy === "test")
      return `🧪 ${id} отримуватиме й тестові версії: нові приходитимуть на нього першим. ${then}`;
    if (policy === "latest") {
      const newest = firmware?.versions(build, "stable").at(-1);
      const ahead =
        row.fw && newest && compareVersions(row.fw, newest) > 0
          ? ` Зараз на ньому ${row.fw}, новіша за стабільну ${newest}: він лишиться на ній до наступного стабільного випуску (повернути одразу: /firmware ${row.id} ${newest}).`
          : "";
      return `✅ ${id} отримуватиме лише стабільні версії.${ahead} ${then}`;
    }
    const known = firmware?.versions(build).includes(policy) ?? false;
    return `📌 ${id} отримає ${policy} і лишиться на ній.${
      known ? "" : ` Такої версії для його збірки (${build}) ще немає: прийде, щойно з'явиться.`
    } ${then}`;
  }

  private line(row: HubRow): string {
    const site = row.siteId ? this.deps.sites().find((s) => s.id === row.siteId) : undefined;
    const where = site ? `«${escapeHtml(site.name)}»` : "без будинку";
    const runs =
      row.seenAt !== null
        ? `${row.fw ?? "?"} ${row.build ?? ""}`.trim() +
          `, ${ago(this.deps.clock.now() - row.seenAt)}`
        : "ще не звітував";
    return `• <code>${row.id}</code> ${where} — ${runs} · ${describePolicy(row.firmware)}`;
  }

  private list(): string {
    const firmware = this.deps.firmware();
    const catalog = firmware?.catalog() ?? [];
    const of = (channel: string) => [
      ...new Set(catalog.filter((i) => i.channel === channel).map((i) => i.version)),
    ];
    const stable = of("stable");
    const test = of("test");
    const releases = !firmware
      ? "Кешу прошивок немає: хаби не оновлюються."
      : `Випуски: ${stable.length ? stable.join(", ") : "немає"}${test.length ? ` · тестові: ${test.join(", ")}` : ""}`;
    const rows = this.deps.store.hubs.list();
    // The hubs on a policy of their own first: they are why one looks here.
    const ordered = [
      ...rows.filter((r) => r.firmware !== "latest"),
      ...rows.filter((r) => r.firmware === "latest"),
    ];
    const shown = ordered.slice(0, LIST_MAX).map((row) => this.line(row));
    const more = ordered.length - shown.length;
    return [
      "🛰 <b>Прошивки хабів</b>",
      releases,
      "",
      ...(shown.length ? shown : ["Хабів немає."]),
      ...(more > 0 ? [`… і ще ${more}`] : []),
      "",
      USAGE,
    ].join("\n");
  }
}
