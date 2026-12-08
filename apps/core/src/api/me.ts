/**
 * The Mini App's personal part, signed in by Telegram (`Authorization: tma <initData>`):
 *
 *   GET  /api/v1/me                            my building, my buildings and hubs, their chats
 *   PUT  /api/v1/me/site            {siteId}   my building: the Mini App opens on it everywhere
 *   POST /api/v1/me/hubs/:hubId/name  {name}   rename the building of my hub
 *   POST /api/v1/me/hubs/:hubId/release        let the hub go: the next scan of its sticker takes it
 *   POST /api/v1/me/favorites  {siteId}       keep a building at hand (★); DELETE …/:siteId: drop it
 *   POST /api/v1/me/chats/:chatId/feed   {threadId, on}  a chat of my building: clean or not (the
 *                                                        bot deletes all but its admins' messages
 *                                                        and every command)
 *   POST /api/v1/me/chats/:chatId/notify {threadId, on}  the building's notices go there or not
 *   POST /api/v1/me/chats/:chatId/remove {threadId}      stop the notices there; the bot leaves
 *                                                        when nothing else is followed there
 *   PUT  /api/v1/me/buildings/:siteId/address {street, house, streetName, houseName}
 *        my building moved: its address (YASNO's search) and the queue YASNO gives it
 *   POST /api/v1/me/buildings/:siteId/maintenance {minutes: 30|60|180}
 *        «Обслуговування»: nothing my hub reports is recorded or announced till then (a building
 *        I own; the admin: any); DELETE …/maintenance: it is over
 */
import type { Store } from "@svitlo/storage";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { YasnoAddresses } from "../adapters/yasno-addresses.ts";
import type { Clock } from "../runtime/clock.ts";
import {
  MAINTENANCE_MINUTES,
  type MaintenanceMinutes,
  type MaintenanceService,
} from "../services/maintenance.ts";
import { cleanName, type HubOwnership, NAME_MAX } from "../services/ownership.ts";
import { isAdminUser, SITE_ID, type SiteConfig } from "../sites-config.ts";
import type { MeView } from "./me-view.ts";
import { type MiniAppUser, verifyInitData } from "./telegram-auth.ts";

export type MeDeps = {
  sites: () => readonly SiteConfig[];
  store: Store;
  clock: Clock;
  ownership: HubOwnership;
  /** The bot's @username for t.me links (null until it has connected). */
  botUsername: () => string | null;
  /** The bot leaves a chat. */
  leaveChat: (siteId: string, chatId: number) => Promise<boolean>;
  /** YASNO's address search: a moved building's queue. */
  addresses: YasnoAddresses;
  maintenance: MaintenanceService;
  /** A building got another address and queue: its schedule follows. */
  moved: (site: SiteConfig, byUserId: number) => void;
};

const HubParams = z.object({ hubId: z.string().regex(/^hub-[0-9a-f]{6}$/) });
const SiteBody = z.object({ siteId: z.string().regex(SITE_ID) });
const NameBody = z.object({
  name: z
    .string()
    .min(1)
    .max(NAME_MAX * 4),
});
const ChatParams = z.object({ chatId: z.coerce.number().int().negative() });
const FeedBody = z.object({ threadId: z.number().int().min(0), on: z.boolean() });
const RemoveBody = z.object({ threadId: z.number().int().min(0) });
const BuildingParams = z.object({ siteId: z.string().regex(SITE_ID) });
const YasnoId = z.number().int().positive().max(1e9);
const AddressBody = z.object({
  street: YasnoId,
  house: YasnoId,
  streetName: z.string().min(1).max(120),
  houseName: z.string().min(1).max(40),
});
const MaintenanceBody = z.object({
  minutes: z
    .number()
    .refine((m): m is MaintenanceMinutes => (MAINTENANCE_MINUTES as readonly number[]).includes(m)),
});

export function registerMe(app: FastifyInstance, deps: MeDeps): void {
  const fail = (reply: FastifyReply, status: number, error: string) =>
    reply.code(status).send({ error });

  /** The signed-in Telegram user (any bot of the configured buildings may have signed it). */
  const signedIn = (request: FastifyRequest, reply: FastifyReply): MiniAppUser | null => {
    reply.header("cache-control", "no-store");
    const header = request.headers.authorization ?? "";
    const initData = header.startsWith("tma ") ? header.slice(4) : "";
    const tokens = new Set(deps.sites().flatMap((s) => (s.telegram ? [s.telegram.botToken] : [])));
    for (const token of initData ? tokens : []) {
      const user = verifyInitData(initData, token, deps.clock.now());
      if (user) return user;
    }
    fail(reply, 401, "unauthorized");
    return null;
  };

  const me = (user: MiniAppUser): MeView => {
    const username = deps.botUsername();
    const sites = deps.sites();
    const mine = deps.store.telegramUsers.site(user.id);
    return {
      user: { id: user.id, firstName: user.firstName },
      siteId: mine && sites.some((s) => s.id === mine) ? mine : null,
      favorites: deps.store.favorites.list(user.id).flatMap((id) => {
        const site = sites.find((s) => s.id === id);
        return site ? [{ id: site.id, name: site.name }] : [];
      }),
      admin: isAdminUser(sites, user.id),
      buildings: deps.ownership.buildingsOf(user.id).map((building) => ({
        ...building,
        groupLink: username ? `https://t.me/${username}?startgroup=${building.site.id}` : null,
        channelLink: username ? `https://t.me/${username}?startchannel&admin=post_messages` : null,
      })),
    };
  };

  /** A chat (topic) of a building the user owns: its building, or an error reply. */
  const ownChat = (
    user: MiniAppUser,
    request: FastifyRequest,
    reply: FastifyReply,
    schema: typeof RemoveBody,
  ): { siteId: string; chatId: number; threadId: number } | null => {
    const params = ChatParams.safeParse(request.params);
    const body = schema.safeParse(request.body);
    if (!params.success || !body.success) {
      fail(reply, 400, "invalid_request");
      return null;
    }
    const { chatId } = params.data;
    const siteId = deps.ownership.ownedFollow(user.id, chatId, body.data.threadId);
    if (!siteId) {
      fail(reply, 403, "not_yours");
      return null;
    }
    return { siteId, chatId, threadId: body.data.threadId };
  };

  app.get("/api/v1/me", async (request, reply) => {
    const user = signedIn(request, reply);
    return user ? me(user) : reply;
  });

  app.put("/api/v1/me/site", async (request, reply) => {
    const user = signedIn(request, reply);
    if (!user) return reply;
    const body = SiteBody.safeParse(request.body);
    if (!body.success || !deps.sites().some((s) => s.id === body.data.siteId))
      return fail(reply, 404, "unknown_site");
    deps.store.telegramUsers.setSite(user.id, body.data.siteId, deps.clock.now());
    return me(user);
  });

  app.post("/api/v1/me/favorites", async (request, reply) => {
    const user = signedIn(request, reply);
    if (!user) return reply;
    const body = SiteBody.safeParse(request.body);
    if (!body.success || !deps.sites().some((s) => s.id === body.data.siteId))
      return fail(reply, 404, "unknown_site");
    deps.store.favorites.add(user.id, body.data.siteId, deps.clock.now());
    return me(user);
  });

  app.delete("/api/v1/me/favorites/:siteId", async (request, reply) => {
    const user = signedIn(request, reply);
    if (!user) return reply;
    const params = SiteBody.safeParse(request.params);
    if (!params.success) return fail(reply, 404, "unknown_site");
    deps.store.favorites.remove(user.id, params.data.siteId);
    return me(user);
  });

  app.post("/api/v1/me/hubs/:hubId/name", async (request, reply) => {
    const user = signedIn(request, reply);
    if (!user) return reply;
    const params = HubParams.safeParse(request.params);
    const body = NameBody.safeParse(request.body);
    const name = body.success ? cleanName(body.data.name) : null;
    if (!params.success || !name) return fail(reply, 400, "invalid_name");
    if (!deps.ownership.rename(user.id, params.data.hubId, name))
      return fail(reply, 403, "not_yours");
    return me(user);
  });

  app.post("/api/v1/me/hubs/:hubId/release", async (request, reply) => {
    const user = signedIn(request, reply);
    if (!user) return reply;
    const params = HubParams.safeParse(request.params);
    if (!params.success || !deps.ownership.release(user.id, params.data.hubId))
      return fail(reply, 403, "not_yours");
    return me(user);
  });

  app.post("/api/v1/me/chats/:chatId/feed", async (request, reply) => {
    const user = signedIn(request, reply);
    if (!user) return reply;
    const on = FeedBody.safeParse(request.body);
    const chat = ownChat(user, request, reply, RemoveBody);
    if (!chat) return reply;
    if (!on.success) return fail(reply, 400, "invalid_request");
    deps.store.telegram.setReadOnly(chat.siteId, chat.chatId, chat.threadId, on.data.on);
    return me(user);
  });

  app.post("/api/v1/me/chats/:chatId/notify", async (request, reply) => {
    const user = signedIn(request, reply);
    if (!user) return reply;
    const on = FeedBody.safeParse(request.body);
    const chat = ownChat(user, request, reply, RemoveBody);
    if (!chat) return reply;
    if (!on.success) return fail(reply, 400, "invalid_request");
    deps.store.telegram.setNotify(chat.siteId, chat.chatId, chat.threadId, on.data.on);
    return me(user);
  });

  app.put("/api/v1/me/buildings/:siteId/address", async (request, reply) => {
    const user = signedIn(request, reply);
    if (!user) return reply;
    const params = BuildingParams.safeParse(request.params);
    const body = AddressBody.safeParse(request.body);
    if (!params.success || !body.success) return fail(reply, 400, "invalid_request");
    const { street, house, streetName, houseName } = body.data;
    const text = `${cleanName(streetName) ?? ""}, ${cleanName(houseName) ?? ""}`;
    let group: string | null;
    try {
      group = await deps.addresses.group(street, house);
    } catch {
      return fail(reply, 502, "yasno_unavailable");
    }
    if (!group) return fail(reply, 422, "no_group");
    const site = deps.ownership.move(
      user.id,
      params.data.siteId,
      { text, streetId: street, houseId: house },
      group,
    );
    if (!site) return fail(reply, 403, "not_yours");
    deps.moved(site, user.id);
    return me(user);
  });

  /** A building the person may pause: one they own, or any for the admin. */
  const pausable = (user: MiniAppUser, siteId: string) =>
    deps.sites().some((s) => s.id === siteId) &&
    (deps.ownership.sitesOwnedBy(user.id).includes(siteId) || isAdminUser(deps.sites(), user.id));

  app.post("/api/v1/me/buildings/:siteId/maintenance", async (request, reply) => {
    const user = signedIn(request, reply);
    if (!user) return reply;
    const params = BuildingParams.safeParse(request.params);
    const body = MaintenanceBody.safeParse(request.body);
    if (!params.success || !body.success) return fail(reply, 400, "invalid_request");
    if (!pausable(user, params.data.siteId)) return fail(reply, 403, "not_yours");
    deps.maintenance.start(params.data.siteId, body.data.minutes as MaintenanceMinutes, user.id);
    return me(user);
  });

  app.delete("/api/v1/me/buildings/:siteId/maintenance", async (request, reply) => {
    const user = signedIn(request, reply);
    if (!user) return reply;
    const params = BuildingParams.safeParse(request.params);
    if (!params.success) return fail(reply, 400, "invalid_request");
    if (!pausable(user, params.data.siteId)) return fail(reply, 403, "not_yours");
    deps.maintenance.end(params.data.siteId);
    return me(user);
  });

  app.post("/api/v1/me/chats/:chatId/remove", async (request, reply) => {
    const user = signedIn(request, reply);
    if (!user) return reply;
    const chat = ownChat(user, request, reply, RemoveBody);
    if (!chat) return reply;
    deps.store.telegram.unsubscribe(chat.siteId, chat.chatId, chat.threadId);
    // Nothing else is followed there: the bot leaves (Telegram then tells it it is gone).
    if (deps.store.telegram.ofChat(chat.chatId).length === 0)
      await deps.leaveChat(chat.siteId, chat.chatId);
    return me(user);
  });
}
