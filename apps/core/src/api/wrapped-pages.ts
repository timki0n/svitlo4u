/**
 * «Світловий рік» outside the read-only API:
 * - svitlo4u.info/<building>/wrapped — the web app's page, with link-preview tags (Open Graph)
 *   that name the year's numbers and show its picture in any messenger;
 * - …/wrapped/story.png (1080×1920) and …/wrapped/og.png (1200×630) — the share pictures, drawn by
 *   the headless browser once a day per building (none without a renderer);
 * - POST /api/v1/sites/<building>/wrapped/votes {question, choice, voter} — a reader's answer to
 *   one of the story's questions; the answer back is how everyone has answered it so far.
 */
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type LightYear, localDate } from "@svitlo/domain";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { plural } from "../channels/messages.ts";
import type { Clock } from "../runtime/clock.ts";
import { PAGE_HEADERS } from "../server.ts";
import type { CardFormat, ScheduleImages } from "../services/images.ts";
import { isWrappedChoice, WRAPPED_QUESTIONS, type WrappedService } from "../services/wrapped.ts";
import type { SiteConfig } from "../sites-config.ts";
import { clientKey } from "./rate-limit.ts";

const VoteBody = z.object({
  question: z.enum(WRAPPED_QUESTIONS),
  choice: z.string().max(16),
  /** A random id the browser keeps for its answers. */
  voter: z.string().regex(/^[A-Za-z0-9-]{8,64}$/),
});
/** Answers one address may give an hour: a household or two going through the story. */
const VOTES_PER_HOUR = 24;
const HOUR = 3_600_000;

export type WrappedPagesDeps = {
  sites: () => readonly SiteConfig[];
  wrapped: WrappedService;
  images: ScheduleImages | null;
  clock: Clock;
  /** The built web app (its index.html), null: no pages served here. */
  webDir: string | null;
  /** https://svitlo4u.info: link previews need whole addresses. */
  publicUrl: string | null;
};

const FILES: Record<string, CardFormat> = { "story.png": "story", "og.png": "og" };

const attr = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch,
  );

/** The words of the link preview: what the year was. */
export function previewText(year: LightYear): string {
  const percent = Math.floor(year.onShare * 100);
  const days = year.lightDays;
  return (
    `${percent}% часу зі світлом` +
    (days > 0 ? `, ${days} ${plural(days, "день", "дні", "днів")} без жодного відключення.` : ".") +
    " Дізнайтеся, як справи зі світлом у вашому будинку."
  );
}

/** The page's head with the year's title, description and preview tags. */
export function withPreview(
  html: string,
  page: { title: string; description: string; url: string; image: string | null },
): string {
  const tags = [
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="Світло4U" />`,
    `<meta property="og:title" content="${attr(page.title)}" />`,
    `<meta property="og:description" content="${attr(page.description)}" />`,
    `<meta property="og:url" content="${attr(page.url)}" />`,
    ...(page.image
      ? [
          `<meta property="og:image" content="${attr(page.image)}" />`,
          `<meta property="og:image:width" content="1200" />`,
          `<meta property="og:image:height" content="630" />`,
          `<meta name="twitter:card" content="summary_large_image" />`,
        ]
      : []),
  ].join("\n    ");
  return html
    .replace(/<title>[^<]*<\/title>/, `<title>${attr(page.title)}</title>\n    ${tags}`)
    .replace(
      /<meta name="description" content="[^"]*"\s*\/?>/,
      `<meta name="description" content="${attr(page.description)}" />`,
    );
}

export function registerWrappedPages(app: FastifyInstance, deps: WrappedPagesDeps): void {
  const site = (id: string) => deps.sites().find((s) => s.id === id) ?? null;
  const notFound = (reply: FastifyReply) =>
    reply.code(404).send({ error: "not_found", message: "Немає такого світлового року" });
  /** By building and picture: the day it was drawn on and the file (null: it failed). */
  const drawn = new Map<string, { date: string; file: Promise<string | null> }>();

  app.get<{ Params: { siteId: string; file: string } }>(
    "/:siteId/wrapped/:file",
    async (request, reply) => {
      const format = FILES[request.params.file];
      const building = site(request.params.siteId);
      const now = deps.clock.now();
      const images = deps.images;
      if (!format || !building || !images?.wrapped || !deps.wrapped.of(building.id, now))
        return notFound(reply);
      const date = localDate(now, building.tz);
      const key = `${building.id}:${format}`;
      let entry = drawn.get(key);
      if (!entry || entry.date !== date) {
        entry = { date, file: images.wrapped(building.id, format) };
        drawn.set(key, entry);
      }
      const file = await entry.file;
      if (!file || !existsSync(file)) {
        // Failed or cleaned away: the next request draws it again.
        if (drawn.get(key) === entry) drawn.delete(key);
        return notFound(reply);
      }
      reply.header("cache-control", "public, max-age=3600");
      reply.header("x-content-type-options", "nosniff");
      return reply.type("image/png").send(createReadStream(file));
    },
  );

  /** By client address: when it answered lately. */
  const answered = new Map<string, number[]>();
  app.post<{ Params: { siteId: string } }>(
    "/api/v1/sites/:siteId/wrapped/votes",
    async (request, reply) => {
      const building = site(request.params.siteId);
      const now = deps.clock.now();
      // Only a building with a story asks anything.
      if (!building || !deps.wrapped.of(building.id, now))
        return reply.code(404).send({ error: "unknown_site" });
      const body = VoteBody.safeParse(request.body);
      if (!body.success || !isWrappedChoice(body.data.question, body.data.choice))
        return reply.code(400).send({ error: "invalid_vote" });
      const key = clientKey(request);
      const recent = (answered.get(key) ?? []).filter((t) => now - t < HOUR);
      if (recent.length >= VOTES_PER_HOUR) return reply.code(429).send({ error: "rate_limited" });
      answered.set(key, [...recent, now]);
      if (answered.size > 5000) {
        for (const [client, times] of answered) {
          if (times.every((t) => now - t >= HOUR)) answered.delete(client);
        }
      }
      const { question, voter, choice } = body.data;
      deps.wrapped.vote(building.id, question, voter, choice, now);
      return { question, votes: deps.wrapped.votes(building.id)[question] };
    },
  );

  const webDir = deps.webDir;
  if (!webDir || !existsSync(join(webDir, "index.html"))) return;
  let index: string | null = null;
  app.get<{ Params: { siteId: string } }>("/:siteId/wrapped", async (request, reply) => {
    index ??= readFileSync(join(webDir, "index.html"), "utf8");
    const building = site(request.params.siteId);
    reply.headers(PAGE_HEADERS());
    reply.type("text/html; charset=utf-8");
    // The page itself says there is no such building or no year yet.
    if (!building) return reply.code(404).send(index);
    const year = deps.wrapped.of(building.id, deps.clock.now());
    if (!year) return reply.send(index);
    const base = (deps.publicUrl ?? `${request.protocol}://${request.host}`).replace(/\/$/, "");
    const path = `/${encodeURIComponent(building.id)}/wrapped`;
    return reply.send(
      withPreview(index, {
        title: `Світловий рік · ${building.name}`,
        description: previewText(year),
        url: `${base}${path}`,
        image: deps.images?.wrapped ? `${base}${path}/og.png` : null,
      }),
    );
  });
}
