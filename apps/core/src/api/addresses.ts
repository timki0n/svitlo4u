/**
 * «Знайти мій будинок»: find any Kyiv address (YASNO's search), see whether Світло4U is there, and if
 * not, leave a request — the first people who want a hub.
 *
 *   GET  /api/v1/addresses/streets?q=…                 streets ({id, name}), YASNO's spelling
 *   GET  /api/v1/addresses/houses?street=…&q=…         houses of a street
 *   GET  /api/v1/addresses/lookup?street=…&house=…[&streetName=…&houseName=…]
 *        its queue, and the public building there — by the ids, else by the names: YASNO gives
 *        its streets and houses new ids now and then (in November 2026 «вул. Генерала Наумова»
 *        went from 195 to 181, its house 1 from 8822 to 8828 to 9263), the names stay
 *   POST /api/v1/requests {street, house, streetName, houseName, canAdmin, sparePhone, routerOk,
 *        wantsVoltage, contact?}
 *        a request; the Mini App's user is known, on the site a contact is needed. canAdmin: the
 *        person can run Світло4U in the building; only then the rest count — an old phone that can
 *        stay on charge (the quick start), a router that works without light, the voltage wanted
 *   POST /api/v1/admin/addresses {siteId, street, house, streetName, houseName}
 *        the admin gives a public building an address (the search then finds it there); owners
 *        do not: a building's address is not theirs to claim. The same address under older ids
 *        is replaced, so each address has one row
 *   GET    /api/v1/admin/addresses                    the admin's view (#/addresses): every public
 *          building, and any other with an address, with the addresses the search finds it by
 *   DELETE /api/v1/admin/addresses/:street/:house     the search stops finding the building there;
 *          answers with the view
 */
import type { Store } from "@svitlo/storage";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { YasnoAddresses } from "../adapters/yasno-addresses.ts";
import type { Bus } from "../runtime/bus.ts";
import type { Clock } from "../runtime/clock.ts";
import { cleanName } from "../services/ownership.ts";
import { isAdminUser, SITE_ID, type SiteConfig } from "../sites-config.ts";
import { clientKey } from "./rate-limit.ts";
import { type MiniAppUser, verifyInitData } from "./telegram-auth.ts";

export type AddressDeps = {
  addresses: YasnoAddresses;
  sites: () => readonly SiteConfig[];
  store: Store;
  clock: Clock;
  bus: Bus;
};

const Id = z.coerce.number().int().positive().max(1e9);
const StreetsQuery = z.object({ q: z.string().max(60) });
const HousesQuery = z.object({ street: Id, q: z.string().max(20).default("") });
const LookupQuery = z.object({
  street: Id,
  house: Id,
  streetName: z.string().max(120).optional(),
  houseName: z.string().max(40).optional(),
});
const RequestBody = z.object({
  street: Id,
  house: Id,
  streetName: z.string().min(1).max(120),
  houseName: z.string().min(1).max(40),
  canAdmin: z.boolean().default(false),
  sparePhone: z.boolean().default(false),
  routerOk: z.boolean().default(false),
  wantsVoltage: z.boolean().default(false),
  contact: z.string().max(100).optional(),
});
const AttachBody = RequestBody.pick({
  street: true,
  house: true,
  streetName: true,
  houseName: true,
}).extend({
  siteId: z.string().regex(SITE_ID),
});
const AddressParams = z.object({ street: Id, house: Id });

/** An address of a building, as the admin's view lists it. */
export type AddressLink = {
  street: number;
  house: number;
  text: string;
  createdAt: number;
  /** The building has this address more than once (under YASNO's older ids): one can go. */
  duplicate: boolean;
};

/** The admin's view: buildings and the addresses the search finds them by. */
export type AddressBook = {
  buildings: {
    id: string;
    name: string;
    /** null: the building is no longer in sites.yaml nor in the database. */
    access: "public" | "link" | null;
    /** The address its owner gave in the bot: a public one is found there too. */
    own: string | null;
    addresses: AddressLink[];
  }[];
};

/** An address as the search compares it: "вул. Хрещатик, 1/2" whatever the case and spacing. */
export function addressKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’ʼ`´]/g, "'")
    .replace(/[‐-―]/g, "-")
    .replace(/\s*([,/-])\s*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** Requests per client in a window: a form, not a feed. */
const REQUESTS_PER_WINDOW = 5;
const REQUEST_WINDOW_MS = 10 * 60_000;

export function registerAddresses(app: FastifyInstance, deps: AddressDeps): void {
  const fail = (reply: FastifyReply, status: number, error: string) =>
    reply.code(status).send({ error });
  const recent = new Map<string, number[]>();

  /** The Mini App's Telegram user, or null (a plain browser). */
  const telegramUser = (request: FastifyRequest): MiniAppUser | null => {
    const header = request.headers.authorization ?? "";
    const initData = header.startsWith("tma ") ? header.slice(4) : "";
    if (!initData) return null;
    const tokens = new Set(deps.sites().flatMap((s) => (s.telegram ? [s.telegram.botToken] : [])));
    for (const token of tokens) {
      const user = verifyInitData(initData, token, deps.clock.now());
      if (user) return user;
    }
    return null;
  };

  const addressText = (street: string, house: string) =>
    `${cleanName(street) ?? ""}, ${cleanName(house) ?? ""}`;

  /**
   * The public building at an address: one the admin gave it (under these ids, else under these
   * names), else an owner's building that has it as its own. A building only by its link never.
   */
  const publicSiteAt = (street: number, house: number, text: string | null): SiteConfig | null => {
    const sites = deps.sites();
    const listed = (id: string | null | undefined) =>
      sites.find((s) => s.id === id && s.access === "public") ?? null;
    const key = text ? addressKey(text) : null;
    const given =
      listed(deps.store.siteAddresses.siteAt(street, house)) ??
      (key
        ? listed(deps.store.siteAddresses.list().find((r) => addressKey(r.text) === key)?.siteId)
        : null);
    if (given) return given;
    return (
      sites.find((s) => {
        const own = s.access === "public" ? s.address : null;
        if (!own) return false;
        return (
          (own.streetId === street && own.houseId === house) ||
          (key !== null && addressKey(own.text) === key)
        );
      }) ?? null
    );
  };

  /** null for the admin (signed by the Mini App), else the answer to give. */
  const notAdmin = (request: FastifyRequest): [status: number, error: string] | null => {
    const user = telegramUser(request);
    if (!user) return [401, "unauthorized"];
    return isAdminUser(deps.sites(), user.id) ? null : [403, "admins_only"];
  };

  /**
   * Every public building (even without an address yet), then any other one with an address: given
   * by the admin, or its owner's own.
   */
  const addressBook = (): AddressBook => {
    const sites = deps.sites();
    const rows = deps.store.siteAddresses.list();
    const ids = [
      ...new Set([
        ...sites.filter((s) => s.access === "public").map((s) => s.id),
        ...rows.map((r) => r.siteId),
        ...sites.filter((s) => s.address).map((s) => s.id),
      ]),
    ];
    return {
      buildings: ids.map((id) => {
        const site = sites.find((s) => s.id === id);
        const own = rows.filter((r) => r.siteId === id);
        const times = new Map<string, number>();
        for (const r of own)
          times.set(addressKey(r.text), (times.get(addressKey(r.text)) ?? 0) + 1);
        const addresses = own
          .map((r) => ({
            street: r.streetId,
            house: r.houseId,
            text: r.text,
            createdAt: r.createdAt,
            duplicate: (times.get(addressKey(r.text)) ?? 0) > 1,
          }))
          .sort((a, b) => a.text.localeCompare(b.text, "uk") || a.createdAt - b.createdAt);
        return {
          id,
          name: site?.name ?? id,
          access: site?.access ?? null,
          own: site?.address?.text ?? null,
          addresses,
        };
      }),
    };
  };

  app.get("/api/v1/addresses/streets", async (request, reply) => {
    const query = StreetsQuery.safeParse(request.query);
    if (!query.success) return fail(reply, 400, "invalid_query");
    try {
      return { streets: (await deps.addresses.streets(query.data.q)).slice(0, 20) };
    } catch {
      return fail(reply, 502, "yasno_unavailable");
    }
  });

  app.get("/api/v1/addresses/houses", async (request, reply) => {
    const query = HousesQuery.safeParse(request.query);
    if (!query.success) return fail(reply, 400, "invalid_query");
    try {
      return {
        houses: (await deps.addresses.houses(query.data.street, query.data.q)).slice(0, 60),
      };
    } catch {
      return fail(reply, 502, "yasno_unavailable");
    }
  });

  app.get("/api/v1/addresses/lookup", async (request, reply) => {
    const query = LookupQuery.safeParse(request.query);
    if (!query.success) return fail(reply, 400, "invalid_query");
    const { street, house, streetName, houseName } = query.data;
    const text = streetName && houseName ? addressText(streetName, houseName) : null;
    // Only public buildings: a private house is found by its link, never by its address.
    const site = publicSiteAt(street, house, text);
    return {
      group: await deps.addresses.group(street, house),
      site: site ? { id: site.id, name: site.name } : null,
    };
  });

  app.post("/api/v1/requests", async (request, reply) => {
    const body = RequestBody.safeParse(request.body);
    if (!body.success) return fail(reply, 400, "invalid_request");
    const user = telegramUser(request);
    const contact = body.data.contact?.trim() ?? "";
    if (!user && contact.length < 3) return fail(reply, 400, "contact_needed");
    const now = deps.clock.now();
    const key = clientKey(request);
    const times = (recent.get(key) ?? []).filter((t) => now - t < REQUEST_WINDOW_MS);
    if (times.length >= REQUESTS_PER_WINDOW) return fail(reply, 429, "rate_limited");
    recent.set(key, [...times, now]);

    const { street, house, streetName, houseName, canAdmin } = body.data;
    // The setup questions open under «можу адмініструвати»: without it they say nothing.
    const has = {
      canAdmin,
      sparePhone: canAdmin && body.data.sparePhone,
      routerOk: canAdmin && body.data.routerOk,
      wantsVoltage: canAdmin && body.data.wantsVoltage,
    };
    const group = await deps.addresses.group(street, house);
    const address = addressText(streetName, houseName);
    const id = deps.store.requests.add({
      streetId: street,
      houseId: house,
      address,
      yasnoGroup: group,
      ...has,
      contact: contact ? (cleanName(contact) ?? null) : null,
      userId: user?.id ?? null,
      username: user?.username ?? null,
      createdAt: now,
    });
    deps.bus.emit("request.new", {
      id,
      address,
      group,
      ...has,
      contact: user ? (user.username ? `@${user.username}` : `tg ${user.id}`) : contact,
    });
    return { ok: true };
  });

  app.get("/api/v1/admin/addresses", async (request, reply) => {
    const denied = notAdmin(request);
    if (denied) return fail(reply, ...denied);
    return addressBook();
  });

  app.delete("/api/v1/admin/addresses/:street/:house", async (request, reply) => {
    const denied = notAdmin(request);
    if (denied) return fail(reply, ...denied);
    const params = AddressParams.safeParse(request.params);
    if (!params.success) return fail(reply, 400, "invalid_request");
    deps.store.siteAddresses.remove(params.data.street, params.data.house);
    return addressBook();
  });

  app.post("/api/v1/admin/addresses", async (request, reply) => {
    const denied = notAdmin(request);
    if (denied) return fail(reply, ...denied);
    const body = AttachBody.safeParse(request.body);
    if (!body.success) return fail(reply, 400, "invalid_request");
    const { siteId, street, house, streetName, houseName } = body.data;
    const site = deps.sites().find((s) => s.id === siteId);
    if (site?.access !== "public") return fail(reply, 404, "unknown_site");
    const text = addressText(streetName, houseName);
    const key = addressKey(text);
    for (const row of deps.store.siteAddresses.list()) {
      const older = row.streetId !== street || row.houseId !== house;
      if (older && addressKey(row.text) === key) {
        deps.store.siteAddresses.remove(row.streetId, row.houseId);
      }
    }
    deps.store.siteAddresses.attach(
      siteId,
      { streetId: street, houseId: house, text },
      deps.clock.now(),
    );
    return { ok: true };
  });
}
