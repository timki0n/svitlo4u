import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KYIV_TZ, zonedToEpoch } from "@svitlo/domain";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Core, startCore } from "../app.ts";
import { loadConfig } from "../config.ts";
import { ManualClock } from "../runtime/clock.ts";
import type { CardFormat, ScheduleImages } from "../services/images.ts";
import { withPreview } from "./wrapped-pages.ts";

const at = (date: string, hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return zonedToEpoch(date, h * 60 + m, KYIV_TZ);
};
const NOW = at("2026-12-08", "13:00");
const SITES = `
sites:
  - id: 4u
    name: ЖК "4U"
    yasno: { region: 25, dso: 902, group: "12.1" }
    devices:
      - { id: esp-4u, kind: esp, transport: udp, secretEnv: ESP_4U_SECRET }
  - id: new
    name: Новий
    yasno: { region: 25, dso: 902, group: "1.1" }
    devices:
      - { id: esp-new, kind: esp, transport: udp, secretEnv: ESP_NEW_SECRET }
`;
const INDEX = `<!doctype html>
<html lang="uk">
  <head>
    <meta charset="utf-8" />
    <meta name="description" content="Чи є світло зараз." />
    <title>Світло · ЖК 4U</title>
  </head>
  <body><div id="root"></div></body>
</html>`;
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

let dir: string;
let core: Core | null = null;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "svitlo-wrapped-"));
});
afterEach(async () => {
  await core?.stop();
  core = null;
  rmSync(dir, { recursive: true, force: true });
});

/** The core with a built web app and a picture maker that counts its pictures. */
async function start(images: ScheduleImages | null) {
  const web = join(dir, "web");
  mkdirSync(web);
  writeFileSync(join(web, "index.html"), INDEX);
  writeFileSync(join(dir, "sites.yaml"), SITES);
  core = await startCore(
    {
      ...loadConfig({ LOG_LEVEL: "silent", PUBLIC_URL: "https://svitlo4u.test", WEB_DIR: web }),
      dbPath: join(dir, "core.db"),
      sitesPath: join(dir, "sites.yaml"),
      udpPort: 0,
    },
    {
      clock: new ManualClock(NOW),
      env: { ESP_4U_SECRET: "s", ESP_NEW_SECRET: "s" },
      fetch: async () => new Response("{}", { status: 200 }),
      listen: false,
      images,
    },
  );
  const power = (state: "on" | "off", t: number) =>
    core?.store.power.record(
      "4u",
      { type: "power", state, at: t, detectedAt: t, reason: "probe-timeout", approximate: false },
      t,
    );
  // Watched since March: a year to tell; «Новий» has no history.
  power("off", at("2026-03-01", "10:00"));
  power("on", at("2026-03-01", "12:00"));
  power("off", at("2026-11-20", "18:00"));
  power("on", at("2026-11-20", "21:00"));
  return core;
}

function pictures() {
  const drawn: string[] = [];
  const images: ScheduleImages = {
    render: async () => null,
    wrapped: async (siteId: string, format: CardFormat) => {
      drawn.push(`${siteId}:${format}`);
      const file = join(dir, `${siteId}-${format}-${drawn.length}.png`);
      writeFileSync(file, PNG);
      return file;
    },
  };
  return { images, drawn };
}

describe("«Світловий рік» pages", () => {
  it("the page carries a link preview with the year's numbers and its picture", async () => {
    const c = await start(pictures().images);
    const response = await c.app.inject({ method: "GET", url: "/4u/wrapped" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.headers["content-security-policy"]).toContain("default-src 'self'");
    const html = response.body;
    expect(html).toContain("<title>Світловий рік · ЖК &quot;4U&quot;</title>");
    expect(html).toContain(
      '<meta property="og:title" content="Світловий рік · ЖК &quot;4U&quot;" />',
    );
    expect(html).toMatch(
      /<meta property="og:description" content="99% часу зі світлом, 280 днів без жодного відключення\. Дізнайтеся, як справи зі світлом у вашому будинку\." \/>/,
    );
    expect(html).toContain(
      '<meta property="og:image" content="https://svitlo4u.test/4u/wrapped/og.png" />',
    );
    expect(html).toContain('<meta property="og:url" content="https://svitlo4u.test/4u/wrapped" />');
    expect(html).toContain('<meta name="description" content="99% часу зі світлом');
    expect(html).not.toContain("Чи є світло зараз.");
    expect(html).toContain('<div id="root"></div>');
  });

  it("pictures: drawn once a day, then served; none for an unknown building or format", async () => {
    const { images, drawn } = pictures();
    const c = await start(images);
    for (let i = 0; i < 2; i++) {
      const response = await c.app.inject({ method: "GET", url: "/4u/wrapped/story.png" });
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toBe("image/png");
      expect(response.headers["cache-control"]).toBe("public, max-age=3600");
      expect(response.rawPayload.equals(PNG)).toBe(true);
    }
    expect((await c.app.inject({ method: "GET", url: "/4u/wrapped/og.png" })).statusCode).toBe(200);
    expect(drawn).toEqual(["4u:story", "4u:og"]);
    for (const url of ["/4u/wrapped/card.png", "/nope/wrapped/og.png", "/new/wrapped/og.png"]) {
      expect((await c.app.inject({ method: "GET", url })).statusCode).toBe(404);
    }
    expect(drawn).toHaveLength(2);
  });

  it("no year yet or no pictures: the page is the plain app, without a picture", async () => {
    const c = await start(null);
    const plain = await c.app.inject({ method: "GET", url: "/new/wrapped" });
    expect(plain.statusCode).toBe(200);
    expect(plain.body).toContain("<title>Світло · ЖК 4U</title>");
    expect(plain.body).not.toContain("og:");
    const year = await c.app.inject({ method: "GET", url: "/4u/wrapped" });
    expect(year.body).toContain("og:description");
    expect(year.body).not.toContain("og:image");
    expect((await c.app.inject({ method: "GET", url: "/4u/wrapped/og.png" })).statusCode).toBe(404);
    expect((await c.app.inject({ method: "GET", url: "/nope/wrapped" })).statusCode).toBe(404);
  });

  it("answers to the story's questions: counted once per reader, wrong ones refused", async () => {
    const c = await start(null);
    const vote = (body: object, siteId = "4u", ip = "198.51.100.7") =>
      c.app.inject({
        method: "POST",
        url: `/api/v1/sites/${siteId}/wrapped/votes`,
        headers: { "cf-connecting-ip": ip },
        payload: body,
      });
    const ann = "voter-ann-0001";
    const bob = "voter-bob-0002";
    let response = await vote({ question: "rescue", choice: "powerbank", voter: ann });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ question: "rescue", votes: { powerbank: 1 } });
    // Ann changes her mind: her first answer stands.
    response = await vote({ question: "rescue", choice: "cafe", voter: ann });
    expect(response.json().votes).toEqual({ powerbank: 1 });
    await vote({ question: "rescue", choice: "cafe", voter: bob });
    await vote({ question: "hour", choice: "evening", voter: bob });
    await vote({ question: "month", choice: "2026-09", voter: bob });
    const wrapped = (await c.app.inject({ method: "GET", url: "/api/v1/sites/4u/wrapped" })).json();
    expect(wrapped.votes).toEqual({
      month: { "2026-09": 1 },
      hour: { evening: 1 },
      rescue: { powerbank: 1, cafe: 1 },
    });
    // What the questions do not take (the share of light is not asked any more); a building
    // without a story asks nothing.
    for (const bad of [
      { question: "rescue", choice: "generator", voter: ann },
      { question: "light", choice: "right", voter: ann },
      { question: "hour", choice: "noon", voter: ann },
      { question: "month", choice: "2026-13", voter: ann },
      { question: "colour", choice: "red", voter: ann },
      { question: "hour", choice: "day", voter: "x" },
    ]) {
      expect((await vote(bad)).statusCode).toBe(400);
    }
    expect((await vote({ question: "hour", choice: "day", voter: ann }, "new")).statusCode).toBe(
      404,
    );
    expect((await vote({ question: "hour", choice: "day", voter: ann }, "nope")).statusCode).toBe(
      404,
    );
  });

  it("one address answers at most 24 times an hour", async () => {
    const c = await start(null);
    const statuses: number[] = [];
    for (let i = 0; i < 25; i++) {
      const response = await c.app.inject({
        method: "POST",
        url: "/api/v1/sites/4u/wrapped/votes",
        headers: { "cf-connecting-ip": "203.0.113.9" },
        payload: {
          question: "hour",
          choice: "evening",
          voter: `voter-${String(i).padStart(4, "0")}`,
        },
      });
      statuses.push(response.statusCode);
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(24);
    expect(statuses.at(-1)).toBe(429);
    expect(c.store.wrappedVotes.tally("4u").hour).toEqual({ evening: 24 });
  });

  it("the preview's words are escaped", () => {
    const html = withPreview(INDEX, {
      title: `<b>"А&Б"</b>`,
      description: "1 < 2",
      url: "https://x.test/a",
      image: null,
    });
    expect(html).toContain("<title>&lt;b&gt;&quot;А&amp;Б&quot;&lt;/b&gt;</title>");
    expect(html).toContain('<meta name="description" content="1 &lt; 2" />');
  });
});
