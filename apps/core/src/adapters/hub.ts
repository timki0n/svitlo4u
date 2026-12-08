/**
 * Hub adapter (docs/hub-protocol.md): POST /iot/hub with X-Signature = hex HMAC-SHA256(secret, raw
 * body). It verifies the report, rejects replays and translates it; the decisions belong to the
 * hub detector. The reply may carry a signed firmware offer (docs/hub-protocol.md → Updates).
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { HubMains } from "@svitlo/domain";
import type { FastifyInstance } from "fastify";
import type { HubDeviceConfig } from "../sites-config.ts";

export type HubOtaState = "idle" | "downloading" | "ready" | "failed";

/** What the hub says about updates (absent in firmware without them). */
export type HubOtaStatus = {
  state: HubOtaState;
  /** The version being downloaded / ready / failed. */
  version: string | null;
  error: string | null;
  /** A version that did not confirm itself and was rolled back; the hub never takes it again. */
  rejected: string | null;
};

/** A firmware the hub should take; `url` is absolute or a path on the report server. */
export type HubFirmwareOffer = { version: string; url: string; size: number; sha256: string };

/**
 * The builds of the hub firmware (firmware/hub/README.md → Builds): the production one, the debug
 * one for the hub at the bench, and the protected ones — signed and encrypted (`secure`), or the
 * same played through with the chip's fuses kept in flash (`rehearsal`). A hub gets only images
 * of its own build: another one may not even start on it.
 */
export const HUB_BUILDS = ["prod", "debug", "rehearsal", "secure"] as const;
export type HubBuild = (typeof HUB_BUILDS)[number];

export type HubReportEvent = {
  siteId: string;
  deviceId: string;
  /** When the core received it. */
  t: number;
  boot: string;
  seq: number;
  /** Hub uptime, seconds. */
  up: number;
  rst: string;
  /** The hub's own word on why it restarted itself into this boot (0.2.6+), else null. */
  why: string | null;
  fw: string | null;
  /**
   * Which build of the firmware it runs (0.2.7+ say it; before, every hub was production). Null:
   * a build this core does not know — it is offered nothing.
   */
  build: HubBuild | null;
  paired: boolean;
  mains: HubMains;
  /** Hub uptime (s) when the current mains verdict began. */
  mainsSince: number | null;
  voltage: number | null;
  rssi: number | null;
  /**
   * Silences of the plug that were the radio, not the mains (this boot), and the longest, s.
   * Null from firmware that does not count them.
   */
  linkGaps: number | null;
  longestGap: number | null;
  /**
   * The hub's alert delay, s: a silence of the plug this long is an outage (55 s since 0.2.7; it
   * followed the plug's signal before).
   */
  alertDelay: number | null;
  /** The Zigbee network's channel (0.2.7+). */
  zbChannel: number | null;
  /** The Zigbee radio's own counters since the boot (0.2.7+). */
  radio: HubRadio | null;
  /** The plug's signal averaged over about a minute, dBm. */
  rssiAvg: number | null;
  /** The hub's own Wi-Fi; null from firmware before 0.2.5. */
  wifi: HubWifi | null;
  /** By hub uptime, s; negative: that long before this boot (the event outlived a restart). */
  events: { up: number; mains: "on" | "off" }[];
  /** The plug's silences of 3 s and more not yet acknowledged (0.2.6+). */
  silences: HubSilence[];
  ota: HubOtaStatus | null;
  remote: string;
};

export type HubSilenceEnd = "read" | "report" | "default" | "announce";

/**
 * The 802.15.4 radio's own account: sends no acknowledgement came to; waits for one that Wi-Fi cut
 * short by taking the radio; receptions it cut short; sends put off because the channel was busy;
 * frames that came damaged.
 */
export type HubRadio = {
  noack: number;
  ackCoex: number;
  rxCoex: number;
  busy: number;
  crc: number;
};

/** One silence of the plug from the hub's journal: what the radio and Wi-Fi did meanwhile. */
export type HubSilence = {
  /** The plug's last answer before it, hub uptime (s), and how long it lasted, s. */
  up: number;
  len: number;
  /** Reads within it that the radio delivered / did not. */
  readsOk: number;
  readsFailed: number;
  /** Of it, Wi-Fi had the radio, s. */
  held: number;
  /** Requests to the core started within it, those of them on a new connection, Wi-Fi drops. */
  reports: number;
  conns: number;
  drops: number;
  /** From the start of the last request before it to its start, s; of the last one to its end. */
  sinceReport: number | null;
  endSinceReport: number | null;
  /** The plug's message that ended it. */
  end: HubSilenceEnd;
  /** Told as an outage; outlasted the alert delay and the plug answered in the last look. */
  off: boolean;
  saved: boolean;
  rssi: number | null;
  /** The radio over its first half-minute (0.2.7+, like `failed`). */
  radio: HubRadio | null;
  /** Its failed reads by the Zigbee stack's status: no acknowledgement, busy, other (the last). */
  failed: { noack: number; busy: number; other: number; last: number } | null;
};

/** The hub's Wi-Fi: the router as it hears it now, and what went wrong since the boot. */
export type HubWifi = {
  /** The router's signal at the hub, dBm, and its channel. */
  rssi: number | null;
  channel: number | null;
  /** Times a working Wi-Fi was lost; the last one's reason (esp_wifi codes) and length, s. */
  drops: number;
  reason: number;
  lastDown: number;
  /** Reconnects the hub's watchdog had to force. */
  kicks: number;
  /** Reports that got no answer on either connection / that the second try saved. */
  lost: number;
  redone: number;
  /**
   * Requests that got no answer, by where they broke: no connection came up, the request could
   * not be written, the reply never came. Null from firmware before 0.2.7.
   */
  errors: { conn: number; send: number; wait: number } | null;
};

export type HubRejectReason = "malformed" | "unknown-device" | "bad-signature" | "replay";

export type HubVerifyResult =
  | { ok: true; event: HubReportEvent }
  | { ok: false; reason: HubRejectReason; deviceId?: string };

const RECENT_BOOTS = 16;
const MAX_EVENTS = 64;
const MAX_SILENCES = 16;
/** How far before its boot an event may be (one that outlived a restart): a month, in seconds. */
const MAX_CARRIED_S = 30 * 86_400;

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const numOrNull = (v: unknown, min: number, max: number): number | null | undefined =>
  v === null || v === undefined ? null : isNum(v) && v >= min && v <= max ? v : undefined;

function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a.trim().toLowerCase(), "utf8");
  const y = Buffer.from(b.toLowerCase(), "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

export function signHub(secret: string, body: Buffer | string): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

/** The offer's signature: binds it to this device and to the report it answers. */
export function signHubOffer(
  secret: string,
  report: Pick<HubReportEvent, "deviceId" | "boot" | "seq">,
  offer: HubFirmwareOffer,
): string {
  const text = [
    "ota",
    report.deviceId,
    report.boot,
    report.seq,
    offer.version,
    offer.size,
    offer.sha256,
  ];
  return signHub(secret, text.join("\n"));
}

const OTA_STATES: readonly string[] = ["idle", "downloading", "ready", "failed"];
const shortText = (v: unknown, max: number): string | null =>
  typeof v === "string" && v.length > 0 && v.length <= max ? v : null;

/** Lenient: a strange `ota` must not cost a power report. */
function parseOta(v: unknown): HubOtaStatus | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.state !== "string" || !OTA_STATES.includes(o.state)) return null;
  return {
    state: o.state as HubOtaState,
    version: shortText(o.version, 32),
    error: shortText(o.error, 64),
    rejected: shortText(o.rejected, 32),
  };
}

/** Lenient like `ota`: diagnostics must not cost a power report. */
function parseWifi(v: unknown): HubWifi | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  const count = (x: unknown, max = 1e9): number => (isNum(x) && x >= 0 && x <= max ? x : 0);
  return {
    rssi: numOrNull(o.rssi, -127, 20) ?? null,
    channel: numOrNull(o.ch, 1, 196) ?? null,
    drops: count(o.drops),
    reason: count(o.reason, 65535),
    lastDown: count(o.down),
    kicks: count(o.kicks),
    lost: count(o.lost),
    redone: count(o.redone),
    errors: isNum(o.errConn)
      ? { conn: count(o.errConn), send: count(o.errSend), wait: count(o.errWait) }
      : null,
  };
}

/** Lenient: counters the core cannot read are no counters. */
function parseRadio(v: unknown): HubRadio | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  const count = (x: unknown): number => (isNum(x) && x >= 0 && x <= 1e12 ? Math.round(x) : 0);
  if (!isNum(o.noack)) return null;
  return {
    noack: count(o.noack),
    ackCoex: count(o.ackCoex),
    rxCoex: count(o.rxCoex),
    busy: count(o.busy),
    crc: count(o.crc),
  };
}

const SILENCE_ENDS: readonly string[] = ["read", "report", "default", "announce"];

/** Lenient too: an entry the core cannot read is skipped, the report stands. */
function parseSilences(v: unknown, up: number): HubSilence[] {
  if (!Array.isArray(v)) return [];
  const count = (x: unknown): number => (isNum(x) && x >= 0 && x <= 1e6 ? Math.round(x) : 0);
  const out: HubSilence[] = [];
  for (const item of v.slice(0, MAX_SILENCES)) {
    const o = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    if (!isNum(o.up) || o.up < 0 || o.up > up || !isNum(o.len) || o.len <= 0 || o.len > 1e8) {
      continue;
    }
    if (typeof o.end !== "string" || !SILENCE_ENDS.includes(o.end)) continue;
    out.push({
      up: o.up,
      len: o.len,
      readsOk: count(o.ok),
      readsFailed: count(o.fail),
      held: isNum(o.held) && o.held >= 0 && o.held <= 1e8 ? o.held : 0,
      reports: count(o.reports),
      conns: count(o.conns),
      drops: count(o.drops),
      sinceReport: numOrNull(o.sinceReport, 0, 1e8) ?? null,
      endSinceReport: numOrNull(o.endSinceReport, 0, 1e8) ?? null,
      end: o.end as HubSilenceEnd,
      off: o.off === true,
      saved: o.saved === true,
      rssi: numOrNull(o.rssi, -127, 20) ?? null,
      radio: parseRadio(o),
      failed: isNum(o.stNoack)
        ? {
            noack: count(o.stNoack),
            busy: count(o.stBusy),
            other: count(o.stOther),
            last: count(o.stLast),
          }
        : null,
    });
  }
  return out;
}

export class HubVerifier {
  private readonly devices = new Map<string, HubDeviceConfig>();
  private readonly replay = new Map<string, { boot: string; seq: number; recentBoots: string[] }>();

  /**
   * `lookup` finds hubs made at the bench after the start (their secret is in the DB); a hub with
   * no building yet has `siteId` "" — it is answered (and updated) but drives nothing.
   */
  private readonly lookup: (id: string) => HubDeviceConfig | undefined;

  constructor(
    devices: readonly HubDeviceConfig[],
    lookup: (id: string) => HubDeviceConfig | undefined = () => undefined,
  ) {
    for (const d of devices) this.devices.set(d.id, d);
    this.lookup = lookup;
  }

  device(id: string): HubDeviceConfig | undefined {
    const known = this.devices.get(id);
    if (known?.siteId) return known;
    const found = this.lookup(id);
    if (found) this.devices.set(id, found);
    return found ?? known;
  }

  /** A hub got (or changed) its building. */
  set(device: HubDeviceConfig): void {
    this.devices.set(device.id, device);
  }

  verify(raw: Buffer, signature: string | undefined, remote: string, t: number): HubVerifyResult {
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw.toString("utf8"));
      if (typeof parsed !== "object" || parsed === null) return { ok: false, reason: "malformed" };
      body = parsed as Record<string, unknown>;
    } catch {
      return { ok: false, reason: "malformed" };
    }
    const dev = body.dev;
    if (typeof dev !== "string") return { ok: false, reason: "malformed" };
    const device = this.device(dev);
    if (!device) return { ok: false, reason: "unknown-device", deviceId: dev.slice(0, 64) };
    if (!signature || !safeEqualHex(signature, signHub(device.secret, raw))) {
      return { ok: false, reason: "bad-signature", deviceId: dev };
    }

    const { v, boot, seq, up, rst, why, fw, plug, events, ota, wifi, silences, radio } = body;
    const p = (typeof plug === "object" && plug !== null ? plug : {}) as Record<string, unknown>;
    const mains = p.mains;
    const mainsSince = numOrNull(p.since, 0, 1e9);
    const voltage = numOrNull(p.voltage, 0, 1000);
    const rssi = numOrNull(p.rssi, -127, 20);
    // Lenient: diagnostics must not cost a power report.
    const linkGaps = numOrNull(p.gaps, 0, 1e9) ?? null;
    const longestGap = numOrNull(p.longestGap, 0, 1e7) ?? null;
    const alertDelay = numOrNull(p.delay, 1, 600) ?? null;
    const rssiAvg = numOrNull(p.rssiAvg, -127, 20) ?? null;
    if (
      v !== 1 ||
      typeof boot !== "string" ||
      !/^[0-9a-f]{1,32}$/i.test(boot) ||
      !Number.isInteger(seq) ||
      (seq as number) < 0 ||
      !isNum(up) ||
      up < 0 ||
      typeof rst !== "string" ||
      rst.length > 16 ||
      (mains !== "on" && mains !== "off" && mains !== "unknown") ||
      mainsSince === undefined ||
      voltage === undefined ||
      rssi === undefined ||
      !Array.isArray(events) ||
      events.length > MAX_EVENTS
    ) {
      return { ok: false, reason: "malformed", deviceId: dev };
    }
    const parsedEvents: { up: number; mains: "on" | "off" }[] = [];
    for (const e of events as unknown[]) {
      const ev = (typeof e === "object" && e !== null ? e : {}) as Record<string, unknown>;
      // Negative: before this boot — an event the hub kept over its own restart (0.2.6+).
      if (
        !isNum(ev.up) ||
        ev.up < -MAX_CARRIED_S ||
        ev.up > up ||
        (ev.mains !== "on" && ev.mains !== "off")
      ) {
        return { ok: false, reason: "malformed", deviceId: dev };
      }
      parsedEvents.push({ up: ev.up, mains: ev.mains });
    }

    const state = this.replay.get(dev);
    if (state) {
      if (boot === state.boot) {
        if ((seq as number) <= state.seq) return { ok: false, reason: "replay", deviceId: dev };
        state.seq = seq as number;
      } else {
        if (state.recentBoots.includes(boot)) return { ok: false, reason: "replay", deviceId: dev };
        state.recentBoots = [...state.recentBoots, boot].slice(-RECENT_BOOTS);
        state.boot = boot;
        state.seq = seq as number;
      }
    } else {
      this.replay.set(dev, { boot, seq: seq as number, recentBoots: [boot] });
    }

    return {
      ok: true,
      event: {
        siteId: device.siteId,
        deviceId: dev,
        t,
        boot,
        seq: seq as number,
        up,
        rst,
        why: shortText(why, 64),
        fw: typeof fw === "string" ? fw.slice(0, 32) : null,
        build:
          body.build === undefined ? "prod" : (HUB_BUILDS.find((b) => b === body.build) ?? null),
        paired: p.paired === true,
        mains,
        mainsSince,
        voltage,
        rssi,
        linkGaps,
        longestGap,
        alertDelay,
        zbChannel: numOrNull(p.ch, 11, 26) ?? null,
        radio: parseRadio(radio),
        rssiAvg,
        wifi: parseWifi(wifi),
        events: parsedEvents,
        silences: parseSilences(silences, up),
        ota: parseOta(ota),
        remote,
      },
    };
  }
}

/** POST /iot/hub — the signature covers the exact bytes, so the body stays raw. */
export function registerHubRoutes(
  app: FastifyInstance,
  options: {
    verifier: HubVerifier;
    onReport: (event: HubReportEvent) => void;
    onReject?: (reason: HubRejectReason, remote: string, deviceId?: string) => void;
    /** A firmware for this hub now, if any (it must not throw away the acknowledgement). */
    offer?: (event: HubReportEvent) => Promise<HubFirmwareOffer | null> | HubFirmwareOffer | null;
    onOfferError?: (error: unknown, event: HubReportEvent) => void;
    now?: () => number;
  },
): void {
  const now = options.now ?? Date.now;
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: 8192 }, (_req, body, done) =>
      done(null, body),
    );
    scope.post("/iot/hub", async (request, reply) => {
      reply.header("cache-control", "no-store");
      const raw = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      const header = request.headers["x-signature"];
      const signature = Array.isArray(header) ? header[0] : header;
      const result = options.verifier.verify(raw, signature, request.ip, now());
      if (!result.ok) {
        options.onReject?.(result.reason, request.ip, result.deviceId);
        const code =
          result.reason === "malformed"
            ? 400
            : result.reason === "replay"
              ? 409
              : signature
                ? 403
                : 401;
        return reply.code(code).send({ ok: false });
      }
      const event = result.event;
      options.onReport(event);
      const answer: { ok: true; ack: number; ota?: HubFirmwareOffer & { sig: string } } = {
        ok: true,
        ack: event.seq,
      };
      const device = options.verifier.device(event.deviceId);
      if (options.offer && device) {
        try {
          const offer = await options.offer(event);
          if (offer) answer.ota = { ...offer, sig: signHubOffer(device.secret, event, offer) };
        } catch (error) {
          options.onOfferError?.(error, event);
        }
      }
      return answer;
    });
  });
}
