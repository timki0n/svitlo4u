/**
 * Pictures of the schedule for Telegram, and the share pictures of «Світловий рік». A headless
 * Chromium in its own container (reached over CDP) opens the web app's #/render page — served by
 * this core, so the picture always looks like the site — and screenshots the card. One picture at
 * a time; a failure means "send text only" (no picture to share).
 */
import { lookup } from "node:dns/promises";
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { type Browser, chromium } from "playwright-core";

export type RenderDay = "today" | "tomorrow";
/** «Світловий рік» as a story (1080×1920) or a link preview (1200×630). */
export type CardFormat = "story" | "og";

export type ScheduleImages = {
  /** A PNG of the day's schedule card, or null: nothing to draw (no schedule) or it failed. */
  render(siteId: string, day: RenderDay): Promise<string | null>;
  /** A PNG of the year's share picture, or null: no year to draw (too little history) or it failed. */
  wrapped?(siteId: string, format: CardFormat): Promise<string | null>;
};

export type ChromiumImagesConfig = {
  /** DevTools endpoint of the browser, e.g. http://renderer:9222. */
  cdpUrl: string;
  /** This core as the browser sees it, e.g. http://core:8080. */
  webUrl: string;
  /** Where the PNGs are written (and old ones removed). */
  dir: string;
  timeoutMs?: number;
  /** Pictures older than this are deleted when a new one is made. */
  keepMs?: number;
  log: { warn: (obj: object, msg: string) => void };
};

/** CSS width of the card; ×3 pixels so text stays sharp after Telegram's scaling. */
const WIDTH = 420;
const SCALE = 3;
/** The share pictures: their CSS size and pixel scale. */
const CARDS: Record<CardFormat, { width: number; height: number; scale: number }> = {
  story: { width: 360, height: 640, scale: 3 },
  og: { width: 600, height: 315, scale: 2 },
};

type Shot = {
  /** The web app's #/render route. */
  hash: string;
  viewport: { width: number; height: number };
  scale: number;
  /** The start of the file's name. */
  name: string;
  /** What failed, for the log. */
  what: string;
};

export class ChromiumScheduleImages implements ScheduleImages {
  private readonly config: ChromiumImagesConfig;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(config: ChromiumImagesConfig) {
    this.config = config;
  }

  render(siteId: string, day: RenderDay): Promise<string | null> {
    return this.enqueue({
      hash: `#/render/${encodeURIComponent(siteId)}/${day}`,
      viewport: { width: WIDTH, height: 900 },
      scale: SCALE,
      name: `${siteId}-${day}`,
      what: "schedule picture failed",
    });
  }

  wrapped(siteId: string, format: CardFormat): Promise<string | null> {
    const card = CARDS[format];
    return this.enqueue({
      hash: `#/render/wrapped/${encodeURIComponent(siteId)}/${format}`,
      viewport: { width: card.width, height: card.height },
      scale: card.scale,
      name: `${siteId}-wrapped-${format}`,
      what: "year picture failed",
    });
  }

  private enqueue(shot: Shot): Promise<string | null> {
    const run = this.queue.then(() => this.shoot(shot));
    this.queue = run.catch(() => {});
    return run;
  }

  private async shoot(shot: Shot): Promise<string | null> {
    const timeout = this.config.timeoutMs ?? 15_000;
    const deadline = Date.now() + timeout;
    const left = () => Math.max(1000, deadline - Date.now());
    let browser: Browser | null = null;
    try {
      browser = await chromium.connectOverCDP(await cdpEndpoint(this.config.cdpUrl), {
        timeout: left(),
      });
      const context = await browser.newContext({
        viewport: shot.viewport,
        deviceScaleFactor: shot.scale,
      });
      try {
        const page = await context.newPage();
        const base = this.config.webUrl.replace(/\/$/, "");
        await page.goto(`${base}/${shot.hash}`, { timeout: left() });
        const card = page.locator("[data-render][data-ready]");
        await card.waitFor({ timeout: left() });
        if ((await card.getAttribute("data-empty")) !== null) return null;
        const png = await card.screenshot({ type: "png", animations: "disabled", timeout: left() });
        return this.save(shot.name, png);
      } finally {
        await context.close().catch(() => {});
      }
    } catch (err) {
      this.config.log.warn({ err, picture: shot.name }, shot.what);
      return null;
    } finally {
      // Over CDP this only drops the connection; the browser keeps running for the next picture.
      await browser?.close().catch(() => {});
    }
  }

  private save(name: string, png: Buffer): string {
    const { dir } = this.config;
    mkdirSync(dir, { recursive: true });
    const keep = this.config.keepMs ?? 2 * 86_400_000;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      try {
        if (Date.now() - statSync(path).mtimeMs > keep) rmSync(path, { force: true });
      } catch {
        // gone meanwhile
      }
    }
    const file = join(dir, `${name}-${Date.now()}.png`);
    writeFileSync(file, png);
    return file;
  }
}

/**
 * Chrome answers DevTools HTTP requests only when the Host header is an IP or localhost, so a
 * service name (renderer) is resolved first; the WebSocket URL it returns then uses that IP.
 */
export async function cdpEndpoint(url: string): Promise<string> {
  const parsed = new URL(url);
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || isIP(host)) return url;
  const { address, family } = await lookup(host);
  parsed.hostname = family === 6 ? `[${address}]` : address;
  return parsed.toString().replace(/\/$/, "");
}
