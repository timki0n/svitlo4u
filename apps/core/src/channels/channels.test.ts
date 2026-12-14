import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDay } from "@svitlo/domain";
import type { Transformer } from "grammy";
import type { UserFromGetMe } from "grammy/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Core, startCore } from "../app.ts";
import { loadConfig } from "../config.ts";
import type { CoreEvents } from "../runtime/bus.ts";
import { ManualClock } from "../runtime/clock.ts";
import type { ScheduleImages } from "../services/images.ts";
import { powerLabel, SUB_PRIVATE_ONLY_TEXT, statusText } from "./messages.ts";
import { PLUG_SILENT_ALERT_MS, STARTUP_ALERT_DELAY_MS, ZIGBEE_START_ALERT_MS } from "./notifier.ts";
import { PHOTO_ATTEMPTS, SEND_HOLD_MAX_MS, webhookSecret } from "./telegram.ts";

const LIVE = readFileSync(
  fileURLToPath(
    new URL(
      "../../../../packages/domain/test/fixtures/yasno/live-2026-11-06.json",
      import.meta.url,
    ),
  ),
  "utf8",
);
const fakeYasno = async () =>
  new Response(LIVE, { status: 200, headers: { "content-type": "application/json" } });

const TOKEN = "123:test-token";
const ADMIN = 42;
const T0 = Date.UTC(2026, 10, 6, 10, 0, 0); // 12:00 Kyiv
const BOT_INFO = {
  id: 123,
  is_bot: true,
  first_name: "svitlo4u",
  username: "svitlo4u_test_bot",
  can_join_groups: true,
  can_read_all_group_messages: true,
  supports_inline_queries: false,
} as UserFromGetMe;

type Call = {
  method: string;
  payload: Record<string, unknown>;
  /** The id the fake gave the sent message. */
  messageId?: number;
};
type Reply =
  | { ok: true; result: unknown }
  | { ok: false; error_code: number; description: string; parameters?: object };

/** Bot API stand-in: records calls; `respond` may fail a call, everything else succeeds. */
function fakeTelegram() {
  const calls: Call[] = [];
  let respond: (call: Call) => Reply | "network" | undefined | Promise<Reply> = () => undefined;
  let messageId = 1;
  const transformer = (async (_prev, method, payload) => {
    const call: Call = { method, payload: payload as Record<string, unknown> };
    calls.push(call);
    const custom = await respond(call);
    if (custom === "network") throw new Error("connect ECONNREFUSED");
    if (custom) return custom;
    if (method === "sendMessage") {
      call.messageId = messageId++;
      return {
        ok: true,
        result: { message_id: call.messageId, date: 0, chat: { id: call.payload.chat_id } },
      };
    }
    if (method === "getChatMember")
      return { ok: true, result: { status: "member", user: { id: 1 } } };
    return { ok: true, result: true };
  }) as Transformer;
  return {
    calls,
    transformer,
    respondWith(fn: typeof respond) {
      respond = fn;
    },
    sent: () => calls.filter((c) => c.method === "sendMessage"),
    sentTo: (chatId: number) =>
      calls.filter((c) => c.method === "sendMessage" && c.payload.chat_id === chatId),
  };
}

function sitesYaml(telegram: string, owners: readonly number[] = []) {
  return `
sites:
  - id: 4u
    name: ЖК 4U
    yasno: { region: 25, dso: 902, group: "12.1" }
    owners: [${owners.join(", ")}]
    devices:
      - { id: esp-4u, kind: esp, transport: udp, secretEnv: ESP_4U_SECRET }
    telegram:
      botTokenEnv: TG_4U_TOKEN
      adminChatId: ${ADMIN}
${telegram}
`;
}

const LIVE_CHATS = `      shadow: false
      chats: ["-1001", "-1002_7"]
      blockedChats: ["-1003"]
      silentChats: ["-1002_7"]`;

let dir: string;
let core: Core | null = null;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "svitlo-channels-"));
});
afterEach(async () => {
  await core?.stop();
  core = null;
  rmSync(dir, { recursive: true, force: true });
});

async function start(
  telegramYaml: string,
  options: {
    clock?: ManualClock;
    listen?: boolean;
    tg?: ReturnType<typeof fakeTelegram>;
    images?: ScheduleImages | null;
    /** Connect like in production: getMe, commands, webhook through the fake. */
    getMe?: boolean;
    /** ЖК 4U's owners (sites.yaml). */
    owners?: readonly number[];
  } = {},
) {
  const tg = options.tg ?? fakeTelegram();
  const clock = options.clock ?? new ManualClock(T0);
  writeFileSync(join(dir, "sites.yaml"), sitesYaml(telegramYaml, options.owners));
  const config = {
    ...loadConfig({ LOG_LEVEL: "silent", PUBLIC_URL: "https://svitlo4u.test" }),
    host: "127.0.0.1",
    port: 0,
    dbPath: join(dir, "core.db"),
    sitesPath: join(dir, "sites.yaml"),
    udpPort: 0,
  };
  core = await startCore(config, {
    clock,
    env: { ESP_4U_SECRET: "s", TG_4U_TOKEN: TOKEN },
    fetch: fakeYasno,
    listen: options.listen ?? false,
    telegram: {
      transformer: tg.transformer,
      ...(options.getMe ? {} : { botInfo: BOT_INFO }),
      paceMs: 0,
    },
    ...(options.images !== undefined ? { images: options.images } : {}),
  });
  await core.outbox.idle();
  return { core, tg, clock };
}

const flush = async (c: Core) => {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setImmediate(r));
    await c.outbox.idle();
  }
};

const powerEvent = (
  state: "on" | "off",
  overrides: Partial<CoreEvents["power.changed"]> = {},
): CoreEvents["power.changed"] => ({
  siteId: "4u",
  state,
  at: T0 - 9_000,
  detectedAt: T0,
  reason: "probe-timeout",
  approximate: false,
  previous: state === "off" ? "on" : "off",
  previousSince: T0 - 3 * 3_600_000 - 9_000,
  ...overrides,
});

let updateId = 1;
function message(chat: { id: number; type: string }, text: string, extra: object = {}) {
  const isCommand = text.startsWith("/");
  return {
    update_id: updateId++,
    message: {
      message_id: updateId,
      date: 0,
      chat,
      from: { id: 7, is_bot: false, first_name: "Ann", username: "ann" },
      text,
      ...(isCommand
        ? {
            entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]?.length ?? 0 }],
          }
        : {}),
      ...extra,
    },
  };
}

async function postUpdate(c: Core, update: object, secret = webhookSecret(TOKEN)) {
  return c.app.inject({
    method: "POST",
    url: "/telegram/4u",
    headers: { "x-telegram-bot-api-secret-token": secret },
    payload: update,
  });
}

describe("Telegram channel", () => {
  it("registers the webhook with a secret and the command menu on start; says hello to the admin", async () => {
    const { core: c, tg, clock } = await start(LIVE_CHATS);
    await vi.waitFor(() => expect(tg.calls.some((c) => c.method === "setWebhook")).toBe(true));
    const webhook = tg.calls.find((c) => c.method === "setWebhook");
    expect(webhook?.payload).toMatchObject({
      url: "https://svitlo4u.test/telegram/4u",
      secret_token: webhookSecret(TOKEN),
      allowed_updates: ["message", "callback_query", "my_chat_member"],
    });
    const menus = tg.calls.filter((c) => c.method === "setMyCommands").map((c) => c.payload);
    const commands = (menu: Record<string, unknown> | undefined) =>
      ((menu?.commands ?? []) as { command: string }[]).map((c) => c.command);
    expect(menus).toHaveLength(2);
    expect(commands(menus[0])).toEqual(["status", "today", "tomorrow", "sub", "start"]);
    // Groups: no /sub (a person's own, in a private chat) and no choice of a building.
    expect(menus[1]?.scope).toEqual({ type: "all_group_chats" });
    expect(commands(menus[1])).toEqual(["status", "today", "tomorrow"]);
    expect(tg.calls.some((c) => c.method === "setChatMenuButton")).toBe(false);
    // The hello waits until the detector has settled the power state.
    const hello = () =>
      tg
        .sentTo(ADMIN)
        .map((m) => String(m.payload.text))
        .filter((t) => t.includes("запущено"));
    expect(hello()).toEqual([]);
    clock.advanceBy(STARTUP_ALERT_DELAY_MS);
    await flush(c);
    expect(hello()).toHaveLength(1);
    expect(hello()[0]).toMatch(/Ядро svitlo4u .* запущено/);
    expect(hello()[0]).toContain(`ЖК 4U: світло ${powerLabel(c.state.get("4u").power)}`);
  });

  it("after a start messages wait until the bot has set up with Telegram", async () => {
    // 2026-11-11 03:11: right after a router reboot Telegram answered 502 yet posted the messages,
    // and the retries came as duplicates. Sends start once commands and webhook are set.
    const tg = fakeTelegram();
    let webhookUp = () => {};
    const webhook = new Promise<Reply>((resolve) => {
      webhookUp = () => resolve({ ok: true, result: true });
    });
    tg.respondWith((call) => {
      if (call.method === "getMe") return { ok: true, result: BOT_INFO };
      if (call.method === "setWebhook") return webhook;
      return undefined;
    });
    const { core: c, clock } = await start(LIVE_CHATS, { tg, getMe: true });
    clock.advanceBy(STARTUP_ALERT_DELAY_MS);
    await flush(c);
    expect(tg.calls.some((call) => call.method === "getMe")).toBe(true);
    expect(tg.sent()).toHaveLength(0);
    const held = c.store.outbox.pending();
    expect(held.length).toBeGreaterThan(0);
    expect(held.every((item) => item.attempts === 0)).toBe(true); // waiting, not failing

    webhookUp();
    await vi.waitFor(() => expect(tg.sentTo(ADMIN)).toHaveLength(held.length));
    expect(tg.sentTo(ADMIN).some((m) => String(m.payload.text).includes("запущено"))).toBe(true);
  });

  it("…but not longer than 2 minutes", async () => {
    const tg = fakeTelegram();
    tg.respondWith((call) => {
      if (call.method === "getMe") return { ok: true, result: BOT_INFO };
      if (call.method === "setWebhook") return new Promise<Reply>(() => {});
      return undefined;
    });
    const { core: c, clock } = await start(LIVE_CHATS, { tg, getMe: true });
    clock.advanceBy(STARTUP_ALERT_DELAY_MS);
    await flush(c);
    expect(tg.sent()).toHaveLength(0);
    clock.advanceBy(SEND_HOLD_MAX_MS - STARTUP_ALERT_DELAY_MS);
    await vi.waitFor(() =>
      expect(tg.sentTo(ADMIN).some((m) => String(m.payload.text).includes("запущено"))).toBe(true),
    );
  });

  it("puts the web app on the menu button when webApp is configured", async () => {
    const { tg } = await start(`${LIVE_CHATS}
      webApp: { url: "https://svitlo4u.test" }`);
    await vi.waitFor(() =>
      expect(tg.calls.some((c) => c.method === "setChatMenuButton")).toBe(true),
    );
    expect(tg.calls.find((c) => c.method === "setChatMenuButton")?.payload).toEqual({
      menu_button: { type: "web_app", text: "Відкрити", web_app: { url: "https://svitlo4u.test" } },
    });
  });

  it("announces power changes to every chat and topic with the legacy wording", async () => {
    const { core: c, tg } = await start(LIVE_CHATS);
    c.bus.emit("power.changed", powerEvent("off"));
    await flush(c);
    const off = tg.sentTo(-1001);
    expect(off).toHaveLength(1);
    expect(off[0]?.payload).toMatchObject({ parse_mode: "HTML" });
    expect(String(off[0]?.payload.text)).toMatch(/^🔔⚠️ Світло ЗНИКЛО\.\nЧас зі світлом: 3 год\.\n/);
    expect(tg.sentTo(-1002)[0]?.payload).toMatchObject({ message_thread_id: 7 });

    c.bus.emit(
      "power.changed",
      powerEvent("on", { previousSince: T0 - 9_000, at: T0 + 3_600_000 }),
    );
    await flush(c);
    expect(String(tg.sentTo(-1001)[1]?.payload.text)).toMatch(
      /^🔔✅ Світло ВІДНОВЛЕНО\.\nЧас без світла: 1 год\.\n/,
    );
  });

  it("says when it happened if the news is late, and corrects a false alarm", async () => {
    const { core: c, tg } = await start(LIVE_CHATS);
    c.bus.emit("power.changed", powerEvent("off", { at: T0 - 20 * 60_000, approximate: true }));
    c.bus.emit("power.false-alarm", {
      siteId: "4u",
      outageStartedAt: T0 - 20 * 60_000,
      detectedAt: T0,
    });
    await flush(c);
    const texts = tg.sentTo(-1001).map((m) => String(m.payload.text));
    expect(texts[0]).toMatch(/\(орієнтовно\)\nЗникло орієнтовно о 11:40\./);
    expect(texts[1]).toMatch(/Хибна тривога/);
  });

  /** ЖК 4U's ESP fell silent and the plug answered too late; then its uptime shows no outage. */
  const falseOutage = (c: Core) => {
    c.bus.emit("power.changed", powerEvent("off"));
    c.bus.emit("power.changed", powerEvent("on", { at: T0 + 3_000, detectedAt: T0 + 3_000 }));
    c.bus.emit("power.false-alarm", {
      siteId: "4u",
      outageStartedAt: T0 - 9_000,
      detectedAt: T0 + 6_000,
    });
  };
  const deletions = (tg: ReturnType<typeof fakeTelegram>) =>
    tg.calls
      .filter((x) => x.method === "deleteMessage")
      .map((x) => [x.payload.chat_id, x.payload.message_id]);

  it("10 s after a false alarm's correction the whole false story leaves every chat", async () => {
    const { core: c, tg, clock } = await start(LIVE_CHATS);
    c.store.telegram.subscribe("4u", 7);
    // A real outage an hour before stays in the chats.
    c.bus.emit("power.changed", powerEvent("off", { at: T0 - 3_600_000 }));
    c.bus.emit("power.changed", powerEvent("on", { at: T0 - 1_800_000 }));
    await flush(c);
    const before = tg.sent().length;
    expect(before).toBe(6);

    falseOutage(c);
    c.bus.emit("schedule.notification", {
      siteId: "4u",
      notification: { kind: "today_updated", telegramText: "📅 Графік змінено" },
    } as CoreEvents["schedule.notification"]);
    await flush(c);
    const told = tg.sent().slice(before);
    const falseStory = told.filter((m) => m.payload.text !== "📅 Графік змінено");
    expect(told).toHaveLength(12);
    expect(falseStory).toHaveLength(9);
    expect(tg.sentTo(7).map((m) => String(m.payload.text).split("\n")[0])).toEqual([
      expect.stringContaining("ЗНИКЛО"),
      expect.stringContaining("ВІДНОВЛЕНО"),
      expect.stringContaining("ЗНИКЛО"),
      expect.stringContaining("ВІДНОВЛЕНО"),
      expect.stringContaining("Хибна тривога"),
      expect.stringContaining("Графік"),
    ]);

    clock.advanceBy(9_999);
    await flush(c);
    expect(deletions(tg)).toEqual([]);
    clock.advanceBy(1);
    await flush(c);
    const gone = deletions(tg);
    expect(gone).toHaveLength(9);
    expect(new Set(gone.map(String))).toEqual(
      new Set(falseStory.map((m) => String([m.payload.chat_id, m.messageId]))),
    );
    // In one chat the news goes before its correction.
    const of7 = falseStory.filter((m) => m.payload.chat_id === 7).map((m) => m.messageId);
    expect(gone.filter(([chat]) => chat === 7).map(([, id]) => id)).toEqual(of7);
  });

  it("a person deleted the notice first: done; Telegram refuses: it stays with its correction", async () => {
    const { core: c, tg, clock } = await start(LIVE_CHATS);
    c.store.telegram.subscribe("4u", 7);
    tg.respondWith((call) => {
      if (call.method !== "deleteMessage") return undefined;
      const description =
        call.payload.chat_id === 7
          ? "Bad Request: message to delete not found"
          : call.payload.chat_id === -1001
            ? "Bad Request: message can't be deleted"
            : null;
      return description ? { ok: false, error_code: 400, description } : undefined;
    });
    falseOutage(c);
    await flush(c);
    clock.advanceBy(10_000);
    await flush(c);
    const tried = (chatId: number) => deletions(tg).filter(([chat]) => chat === chatId).length;
    expect(tried(7)).toBe(3);
    expect(tried(-1002)).toBe(3);
    expect(tried(-1001)).toBe(1);
    expect(c.store.outbox.retracting()).toEqual([]);
  });

  it("a false alarm about an outage nobody was told of goes unsaid", async () => {
    const { core: c, tg } = await start(LIVE_CHATS);
    c.bus.emit("power.changed", powerEvent("off", { previous: "unknown", previousSince: null }));
    c.bus.emit("power.false-alarm", {
      siteId: "4u",
      outageStartedAt: T0 - 9_000,
      detectedAt: T0,
    });
    await flush(c);
    expect(tg.sentTo(-1001)).toEqual([]);
  });

  it("announces low and high voltage and when it stabilized", async () => {
    const { core: c, tg } = await start(LIVE_CHATS);
    c.bus.emit("voltage.alert", {
      siteId: "4u",
      kind: "low",
      critical: false,
      voltage: 189,
      since: T0,
    });
    c.bus.emit("voltage.stabilized", {
      siteId: "4u",
      kind: "low",
      voltage: 206,
      since: T0,
      at: T0 + 14 * 60_000,
    });
    c.bus.emit("voltage.alert", {
      siteId: "4u",
      kind: "high",
      critical: false,
      voltage: 251,
      since: T0,
    });
    c.bus.emit("voltage.alert", {
      siteId: "4u",
      kind: "low",
      critical: true,
      voltage: 104,
      since: T0,
    });
    c.bus.emit("voltage.stabilized", {
      siteId: "4u",
      kind: "high",
      voltage: 236,
      since: T0,
      at: T0 + 6 * 60_000,
    });
    await flush(c);
    expect(tg.sentTo(-1001).map((m) => m.payload.text)).toEqual([
      "⚠️ Низька напруга: 189 В.\nБережіть техніку.",
      "✅ Напругу стабілізовано: 206 В (середня за 2 хв).\nНизька напруга трималася 14 хв.",
      "⚠️ Висока напруга: 251 В.\nБережіть техніку.",
      "🚨 Критично низька напруга: 104 В.\nВимкніть чутливу техніку.",
      "✅ Напругу стабілізовано: 236 В (середня за 2 хв).\nВисока напруга трималася 6 хв.",
    ]);
  });

  it("does not announce the first state after a fresh start", async () => {
    const { core: c, tg } = await start(LIVE_CHATS);
    c.bus.emit("power.changed", powerEvent("on", { previous: "unknown", previousSince: null }));
    await flush(c);
    expect(tg.sentTo(-1001)).toHaveLength(0);
    expect(String(tg.sentTo(ADMIN).at(-1)?.payload.text)).toMatch(/перший стан після запуску/);
  });

  it("shadow mode: only the admin gets a marked copy with measured latency", async () => {
    const { core: c, tg } = await start('      chats: ["-1001"]');
    c.bus.emit("power.changed", powerEvent("off"));
    await flush(c);
    expect(tg.sentTo(-1001)).toHaveLength(0);
    const copy = String(tg.sentTo(ADMIN).at(-1)?.payload.text);
    expect(copy).toMatch(/^🧪 <b>shadow<\/b> · 4u → 1 чат\n🔔⚠️ Світло ЗНИКЛО\./);
    expect(copy).toMatch(/⏱ виявлено через 9\.0 с · відправка через 0\.0 с після виявлення$/);
  });

  it("retries while the internet is down and delivers in order when it is back", async () => {
    const { core: c, tg, clock } = await start(LIVE_CHATS);
    let online = false;
    tg.respondWith((call) => (call.method === "sendMessage" && !online ? "network" : undefined));
    c.bus.emit("power.changed", powerEvent("off"));
    await flush(c);
    clock.advanceBy(5_000);
    await flush(c);
    online = true;
    c.bus.emit("power.changed", powerEvent("on", { at: T0 + 6_000, previousSince: T0 - 9_000 }));
    await flush(c);
    const delivered = tg.calls
      .filter((m) => m.method === "sendMessage" && m.payload.chat_id === -1001)
      .map((m) => String(m.payload.text).split("\n")[0]);
    expect(delivered.slice(-2)).toEqual(["🔔⚠️ Світло ЗНИКЛО.", "🔔✅ Світло ВІДНОВЛЕНО."]);
    expect(c.store.outbox.pending()).toEqual([]);
  });

  it("drops subscribers who blocked the bot quietly; alerts the admin about a broken configured chat", async () => {
    const { core: c, tg } = await start(LIVE_CHATS);
    c.store.telegram.subscribe("4u", 555);
    tg.respondWith((call) => {
      if (call.method !== "sendMessage") return undefined;
      if (call.payload.chat_id === 555)
        return {
          ok: false,
          error_code: 403,
          description: "Forbidden: bot was blocked by the user",
        };
      if (call.payload.chat_id === -1001)
        return { ok: false, error_code: 400, description: "Bad Request: chat not found" };
      return undefined;
    });
    c.bus.emit("power.changed", powerEvent("off"));
    await flush(c);
    expect(c.store.telegram.list("4u")).toEqual([]);
    const alerts = tg.sentTo(ADMIN).map((m) => String(m.payload.text));
    expect(alerts.filter((t) => t.includes("Не доставлено"))).toEqual([
      "⚠️ Не доставлено «power» в -1001: 400 Bad Request: chat not found",
    ]);
  });

  it("follows a group that became a supergroup", async () => {
    const { core: c, tg } = await start(LIVE_CHATS);
    c.store.telegram.subscribe("4u", -500);
    tg.respondWith((call) =>
      call.method === "sendMessage" && call.payload.chat_id === -500
        ? {
            ok: false,
            error_code: 400,
            description: "Bad Request: group chat was upgraded to a supergroup chat",
            parameters: { migrate_to_chat_id: -100500 },
          }
        : undefined,
    );
    c.bus.emit("power.changed", powerEvent("off"));
    await flush(c);
    expect(tg.sentTo(-100500)).toHaveLength(1);
    expect(c.store.telegram.list("4u").map((s) => s.chatId)).toEqual([-100500]);
  });

  it("at the start asks Telegram about followed groups and channels it never heard of", async () => {
    // Followed before the core kept track of the bot's chats: ЖК 4U's group topic and a channel;
    // a group it knows, one the bot was removed from meanwhile, a person.
    const before = (await start(LIVE_CHATS)).core;
    for (const chatId of [-1005, -1006, -1009, -1010, 7]) {
      before.store.telegram.follow("4u", chatId, chatId === -1005 ? 12 : 0);
    }
    before.store.telegramChats.touch({ chatId: -1009, type: "supergroup", title: "Знайомий" });
    await before.stop();
    core = null;

    const tg = fakeTelegram();
    tg.respondWith(({ method, payload }) => {
      const chatId = payload.chat_id;
      if (chatId === -1010) {
        return { ok: false, error_code: 403, description: "Forbidden: bot was kicked" };
      }
      if (method === "getChat") {
        return {
          ok: true,
          result:
            chatId === -1006
              ? { id: chatId, type: "channel", title: "Новини 4U" }
              : { id: chatId, type: "supergroup", title: "Мешканці 4U", is_forum: true },
        };
      }
      if (method === "getChatMember") {
        // An admin of both, but the channel's owner never let it post.
        return {
          ok: true,
          result: {
            status: "administrator",
            user: BOT_INFO,
            can_delete_messages: chatId === -1005,
            can_post_messages: false,
          },
        };
      }
      return undefined;
    });
    const { core: c } = await start(LIVE_CHATS, { tg });
    const asked = (method: string) =>
      tg.calls.filter((x) => x.method === method).map((x) => x.payload);
    await vi.waitFor(() => expect(asked("getChat")).toHaveLength(3));
    await flush(c);
    expect(new Set(asked("getChat").map((p) => p.chat_id))).toEqual(new Set([-1005, -1006, -1010]));
    // About the bot itself there.
    expect(asked("getChatMember").map((p) => p.user_id)).toEqual([BOT_INFO.id, BOT_INFO.id]);
    expect(c.store.telegramChats.get(-1005)).toMatchObject({
      type: "supergroup",
      title: "Мешканці 4U",
      status: "administrator",
      canDelete: true,
      canPost: true,
      addedBy: null,
    });
    expect(c.store.telegramChats.get(-1006)).toMatchObject({ type: "channel", canPost: false });
    // The one it could not see stays followed: the next notice finds out whether it is gone.
    expect(c.store.telegramChats.get(-1010)).toBeNull();
    expect(c.store.telegram.ofChat(-1010)).toHaveLength(1);
    // «Мої будинки» shows their names and the right the bot lacks.
    expect(c.ownership.chatsOf("4u")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ chatId: -1005, threadId: 12, title: "Мешканці 4U", bot: "ok" }),
        expect.objectContaining({ chatId: -1006, title: "Новини 4U", bot: "no-post" }),
      ]),
    );
  });
});

describe("Telegram commands (webhook)", () => {
  const group = { id: -1001, type: "supergroup" };

  it("rejects updates without the secret token", async () => {
    const { core: c } = await start(LIVE_CHATS);
    expect((await postUpdate(c, message(group, "/status"), "wrong")).statusCode).toBe(401);
    expect(
      (await c.app.inject({ method: "POST", url: "/telegram/nope", payload: {} })).statusCode,
    ).toBe(404);
  });

  it("/status answers from memory and logs the request to the admin", async () => {
    const { core: c, tg } = await start(LIVE_CHATS);
    c.state.update("4u", {
      power: "on",
      since: T0 - 2 * 3_600_000,
      lastVoltage: 228,
      lastPlugAt: T0 - 40_000,
    });
    expect((await postUpdate(c, message(group, "/status@svitlo4u_test_bot"))).statusCode).toBe(200);
    await vi.waitFor(() => expect(tg.sentTo(-1001)).toHaveLength(1));
    expect(String(tg.sentTo(-1001)[0]?.payload.text)).toMatch(
      /^✅ світло є вже 2 год\.\n🔌 Напруга: 228 В\n/,
    );
    await flush(c);
    expect(String(tg.sentTo(ADMIN).at(-1)?.payload.text)).toBe(
      "📮 /status від chat=-1001, login=@ann",
    );
  });

  it("/status of a building with no link says so: neither «є» nor «немає», and since when", async () => {
    const { core: c, tg } = await start(LIVE_CHATS);
    // Its hub was last heard at 09:35 (Kyiv), 2 h 25 min ago.
    c.state.update("4u", { power: "unknown", since: T0 - 145 * 60_000 });
    await postUpdate(c, message(group, "/status"));
    await vi.waitFor(() => expect(tg.sentTo(-1001)).toHaveLength(1));
    const text = String(tg.sentTo(-1001)[0]?.payload.text);
    expect(text).toMatch(
      /^❔ Стан світла невідомий: немає зв'язку з будинком з 09:35 \(уже 2 год\. 25 хв\.\)\.\n/,
    );
    expect(text).not.toMatch(/світло є|світла немає/);

    // The light becoming unknown, and known again, is no power notice: nothing more is sent.
    await flush(c);
    const sent = tg.sent().length;
    c.bus.emit("hub.unknown", { siteId: "4u", deviceId: "hub-1", since: T0 - 145 * 60_000 });
    c.bus.emit("hub.fresh", { siteId: "4u", deviceId: "hub-1" });
    await flush(c);
    expect(tg.sent()).toHaveLength(sent);

    const plan = { restore: "(restore)", outage: "Найближче відключення о 16:00" };
    const base = { now: T0, plan, linkUrl: "https://svitlo4u.info" };
    expect(statusText({ ...base, power: "unknown", since: T0 - 145 * 60_000 })).toBe(
      "❔ Стан світла невідомий: немає зв'язку з будинком з 09:35 (уже 2 год. 25 хв.).\n" +
        "Найближче відключення о 16:00",
    );
    // Nothing was ever heard from the building: the old wording.
    expect(statusText({ ...base, power: "unknown", since: null })).toBe(
      "❔ Стан світла поки невідомий: датчик ще не відповів.\nНайближче відключення о 16:00",
    );
  });

  it("/today and /tomorrow use the schedule in memory; an emergency day lists its own last schedule", async () => {
    const { core: c, tg } = await start(LIVE_CHATS);
    await vi.waitFor(() => expect(c.state.get("4u").schedule).not.toBeNull());
    // The live fixture has emergency shutdowns on both days. 06.11 had a schedule before the
    // emergency; 07.11 never had one, and the schedule of 05.11 must not stand in for it.
    const published = (date: string) => ({
      ...parseDay({
        date: `${date}T00:00:00+02:00`,
        status: "ScheduleApplies",
        slots: [{ start: 480, end: 720, type: "Definite" }],
      }),
      date,
    });
    c.store.schedules.saveIfChanged("4u", "2026-11-05", published("2026-11-05"), T0 - 86_400_000);
    c.store.schedules.saveIfChanged("4u", "2026-11-06", published("2026-11-06"), T0 - 3_600_000);
    await postUpdate(c, message(group, "/today"));
    await postUpdate(c, message(group, "/tomorrow"));
    await vi.waitFor(() => expect(tg.sentTo(-1001)).toHaveLength(2));
    const [today, tomorrow] = tg.sentTo(-1001).map((m) => String(m.payload.text));
    expect(today).toMatch(/^📅 Розклад на 06\.11\.2026/);
    expect(today).toContain(
      "Діють екстрені відключення.\n\nОстанній згаданий графік:\n1. 08:00 – 12:00 (4 год.)",
    );
    expect(tomorrow).toMatch(/^📅 Розклад на 07\.11\.2026/);
    expect(tomorrow).not.toContain("Останній згаданий графік");
  });

  it("/sub toggles a personal subscription", async () => {
    const { core: c, tg } = await start(LIVE_CHATS);
    const dm = { id: 7, type: "private" };
    await postUpdate(c, message(dm, "/sub"));
    await vi.waitFor(() => expect(c.store.telegram.list("4u")).toHaveLength(1));
    await postUpdate(c, message(dm, "/sub"));
    await vi.waitFor(() => expect(c.store.telegram.list("4u")).toHaveLength(0));
    const replies = tg.sentTo(7).map((m) => String(m.payload.text).split("\n")[0]);
    expect(replies).toEqual([
      "✅ Ви підписані на сповіщення про світло.",
      "🔕 Ви відписались від сповіщень.",
    ]);
  });

  it("deletes commands in blocked chats and non-admin messages in silent topics", async () => {
    const { core: c, tg } = await start(LIVE_CHATS);
    await postUpdate(c, message({ id: -1003, type: "supergroup" }, "/status"));
    await postUpdate(
      c,
      message({ id: -1002, type: "supergroup" }, "hello", {
        message_thread_id: 7,
        is_topic_message: true,
      }),
    );
    await postUpdate(
      c,
      message({ id: -1002, type: "supergroup" }, "elsewhere", {
        message_thread_id: 8,
        is_topic_message: true,
      }),
    );
    await vi.waitFor(() =>
      expect(tg.calls.filter((x) => x.method === "deleteMessage")).toHaveLength(2),
    );
    expect(
      tg.calls.filter((x) => x.method === "deleteMessage").map((x) => x.payload.chat_id),
    ).toEqual([-1003, -1002]);
    expect(tg.sentTo(-1003)).toHaveLength(0);
  });

  it("keeps messages of chat admins in silent topics", async () => {
    const { core: c, tg } = await start(LIVE_CHATS);
    tg.respondWith((call) =>
      call.method === "getChatMember"
        ? { ok: true, result: { status: "administrator", user: { id: 7 } } }
        : undefined,
    );
    await postUpdate(
      c,
      message({ id: -1002, type: "supergroup" }, "news", {
        message_thread_id: 7,
        is_topic_message: true,
      }),
    );
    await vi.waitFor(() => expect(tg.calls.some((x) => x.method === "getChatMember")).toBe(true));
    await flush(c);
    expect(tg.calls.some((x) => x.method === "deleteMessage")).toBe(false);
  });

  it("a clean chat keeps its admins' posts and the notices; every command goes, an admin's too", async () => {
    const { core: c, tg } = await start(LIVE_CHATS);
    const forum = { id: -1005, type: "supergroup" };
    const inTopic = { message_thread_id: 12, is_topic_message: true };
    const member = { from: { id: 8, is_bot: false, first_name: "Bob" } };
    const deletedIds = () =>
      tg.calls.filter((x) => x.method === "deleteMessage").map((x) => x.payload.message_id);
    // «Видаляти повідомлення не адмінів» ticked for the topic in «Мої будинки»; Ann (7) is the
    // group's admin, Bob is not.
    c.store.telegram.follow("4u", -1005, 12);
    c.store.telegram.setReadOnly("4u", -1005, 12, true);
    tg.respondWith((call) =>
      call.method === "getChatMember"
        ? {
            ok: true,
            result: {
              status: call.payload.user_id === 7 ? "administrator" : "member",
              user: { id: call.payload.user_id },
            },
          }
        : undefined,
    );

    await postUpdate(c, message(forum, "hello", { ...inTopic, ...member }));
    await postUpdate(c, message(forum, "/status", { ...inTopic, ...member }));
    await postUpdate(c, message(forum, "/status", inTopic));
    await vi.waitFor(() => expect(deletedIds()).toHaveLength(3));
    // An admin's post stays; another topic is not clean.
    await postUpdate(c, message(forum, "Світло дадуть о 18:00", inTopic));
    await postUpdate(
      c,
      message(forum, "elsewhere", { message_thread_id: 13, is_topic_message: true, ...member }),
    );
    await flush(c);
    expect(deletedIds()).toHaveLength(3);
    // The commands went unanswered.
    expect(tg.sentTo(-1005)).toHaveLength(0);

    // Only an admin's «Додати в групу» link still works there, and it goes too.
    await postUpdate(c, message(forum, "/start 4u", { ...inTopic, ...member }));
    await postUpdate(c, message(forum, "/start 4u", inTopic));
    await vi.waitFor(() => expect(tg.sentTo(-1005)).toHaveLength(1));
    await flush(c);
    expect(deletedIds()).toHaveLength(5);
    expect(tg.sentTo(-1005)).toHaveLength(1);
    expect(c.store.telegram.isReadOnly("4u", -1005, 12)).toBe(true);

    // The notices still come.
    c.bus.emit("power.changed", powerEvent("off"));
    await flush(c);
    expect(tg.sentTo(-1005)).toHaveLength(2);
    expect(tg.sentTo(-1005).at(-1)?.payload).toMatchObject({ message_thread_id: 12 });

    // Unticked: anyone writes there again.
    c.store.telegram.setReadOnly("4u", -1005, 12, false);
    await postUpdate(c, message(forum, "free again", { ...inTopic, ...member }));
    await flush(c);
    expect(deletedIds()).toHaveLength(5);
  });

  it("the building's owner writes in its clean chat like an admin there; their commands go too", async () => {
    // ЖК 4U's owner (9) is a plain member of the residents' group: the fake says so of everyone.
    const { core: c, tg } = await start(LIVE_CHATS, { owners: [9] });
    const forum = { id: -1005, type: "supergroup" };
    const inTopic = { message_thread_id: 12, is_topic_message: true };
    const owner = { from: { id: 9, is_bot: false, first_name: "Owner" } };
    const deleted = () => tg.calls.filter((x) => x.method === "deleteMessage");
    c.store.telegram.follow("4u", -1005, 12);
    c.store.telegram.setReadOnly("4u", -1005, 12, true);

    await postUpdate(c, message(forum, "Світло дадуть о 18:00", { ...inTopic, ...owner }));
    await flush(c);
    expect(deleted()).toHaveLength(0);
    // No need to ask Telegram whether the owner is the group's admin.
    const askedAbout = tg.calls.filter((x) => x.method === "getChatMember");
    expect(askedAbout.filter((x) => x.payload.user_id === 9)).toEqual([]);

    await postUpdate(c, message(forum, "/status", { ...inTopic, ...owner }));
    await vi.waitFor(() => expect(deleted()).toHaveLength(1));
    await flush(c);
    expect(tg.sentTo(-1005)).toHaveLength(0);
    // Anyone else who is not an admin there still goes.
    await postUpdate(c, message(forum, "hello", inTopic));
    await vi.waitFor(() => expect(deleted()).toHaveLength(2));
  });

  it("a chat with its notices off keeps its building but gets none", async () => {
    const { core: c, tg } = await start(LIVE_CHATS);
    const chat = { id: -1008, type: "supergroup" };
    c.store.telegram.follow("4u", -1008, 0);
    c.store.telegram.setNotify("4u", -1008, 0, false);
    c.bus.emit("power.changed", powerEvent("off"));
    await flush(c);
    expect(tg.sentTo(-1008)).toHaveLength(0);
    // Its commands still answer about its building.
    await postUpdate(c, message(chat, "/status"));
    await vi.waitFor(() => expect(tg.sentTo(-1008)).toHaveLength(1));
    // Ticked again: the notices come.
    c.store.telegram.setNotify("4u", -1008, 0, true);
    c.bus.emit("power.changed", powerEvent("on"));
    await flush(c);
    expect(tg.sentTo(-1008)).toHaveLength(2);
  });

  it("/sub in a group is a person's own switch: it says so there and changes nothing", async () => {
    const { core: c, tg } = await start(LIVE_CHATS);
    const forum = { id: -1005, type: "supergroup" };
    const inTopic = { message_thread_id: 12, is_topic_message: true };
    tg.respondWith((call) =>
      call.method === "getChatMember"
        ? { ok: true, result: { status: "administrator", user: { id: 7 } } }
        : undefined,
    );
    // Its admin too: a group's notices are ticked in «Мої будинки».
    await postUpdate(c, message(forum, "/sub", inTopic));
    await vi.waitFor(() => expect(tg.sentTo(-1005)).toHaveLength(1));
    expect(tg.sentTo(-1005)[0]?.payload).toMatchObject({
      text: SUB_PRIVATE_ONLY_TEXT,
      message_thread_id: 12,
    });
    expect(c.store.telegram.list("4u")).toEqual([]);
    // A group that follows its building keeps it as it was; /feed is gone.
    const group = { id: -1007, type: "supergroup" };
    c.store.telegram.follow("4u", -1007, 0);
    await postUpdate(c, message(group, "/sub"));
    await postUpdate(c, message(group, "/feed"));
    await vi.waitFor(() => expect(tg.sentTo(-1007)).toHaveLength(1));
    await flush(c);
    expect(tg.sentTo(-1007)).toHaveLength(1);
    expect(c.store.telegram.list("4u")).toMatchObject([
      { chatId: -1007, threadId: 0, notify: true, readOnly: false },
    ]);
  });

  it("admin commands work only in the admin chat", async () => {
    const { core: c, tg } = await start(LIVE_CHATS);
    const admin = { id: ADMIN, type: "private" };
    await postUpdate(c, message(group, "/health"));
    await postUpdate(c, message(admin, "/health"));
    await postUpdate(c, message(admin, "/stats"));
    await vi.waitFor(() => expect(tg.sentTo(ADMIN).length).toBeGreaterThanOrEqual(2));
    const texts = tg.sentTo(ADMIN).map((m) => String(m.payload.text));
    expect(texts.some((t) => t.startsWith("🩺 <b>svitlo4u</b>"))).toBe(true);
    expect(texts.some((t) => t.startsWith("📊 <b>ЖК 4U</b>"))).toBe(true);
    expect(tg.sentTo(-1001)).toHaveLength(0);

    await postUpdate(c, message(admin, "/notify Тестове <b>оголошення</b>"));
    await vi.waitFor(() => expect(tg.sentTo(-1001)).toHaveLength(1));
    expect(tg.sentTo(-1001)[0]?.payload.text).toBe("Тестове <b>оголошення</b>");
  });
});

describe("admin alerts", () => {
  it("zigbee2mqtt: alert only when offline for over a minute, then on recovery", async () => {
    const { core: c, tg, clock } = await start(LIVE_CHATS);
    const alerts = () => tg.sentTo(ADMIN).map((m) => String(m.payload.text));
    c.bus.emit("zigbee.bridge", { online: true });
    c.bus.emit("zigbee.bridge", { online: false });
    clock.advanceBy(30_000);
    c.bus.emit("zigbee.bridge", { online: true }); // a restart
    clock.advanceBy(60_000);
    await flush(c);
    expect(alerts().some((t) => t.includes("zigbee2mqtt"))).toBe(false);

    c.bus.emit("zigbee.bridge", { online: false });
    clock.advanceBy(61_000);
    await flush(c);
    c.bus.emit("zigbee.bridge", { online: true });
    await flush(c);
    expect(alerts().filter((t) => t.includes("zigbee2mqtt"))).toEqual([
      "⚠️ zigbee2mqtt offline понад хвилину — розетка не підтверджує стан світла й не міряє напругу.",
      "✅ zigbee2mqtt знову online.",
    ]);
  });

  it("zigbee2mqtt never up since the start: alert after 3 minutes, then on recovery", async () => {
    // 2026-11-11: after a power loss the MQTT broker did not start; no alert for 14 hours.
    const { core: c, tg, clock } = await start(LIVE_CHATS);
    const alerts = () =>
      tg
        .sentTo(ADMIN)
        .map((m) => String(m.payload.text))
        .filter((t) => t.includes("zigbee2mqtt"));
    c.notifier.watchZigbee(["4u"]);
    clock.advanceBy(ZIGBEE_START_ALERT_MS - 1_000);
    await flush(c);
    expect(alerts()).toEqual([]);
    clock.advanceBy(1_000);
    await flush(c);
    expect(alerts()).toEqual([
      "⚠️ Немає зв'язку з zigbee2mqtt 3 хв від запуску ядра — розетка не підтверджує стан світла й не міряє напругу. Перевір контейнери mosquitto і zigbee2mqtt.",
    ]);
    c.bus.emit("zigbee.bridge", { online: true });
    await flush(c);
    expect(alerts().at(-1)).toBe("✅ zigbee2mqtt знову online.");
  });

  it("zigbee2mqtt up within 3 minutes of the start: no alert", async () => {
    const { core: c, tg, clock } = await start(LIVE_CHATS);
    c.notifier.watchZigbee(["4u"]);
    clock.advanceBy(20_000);
    c.bus.emit("zigbee.bridge", { online: true });
    clock.advanceBy(ZIGBEE_START_ALERT_MS);
    await flush(c);
    expect(tg.sentTo(ADMIN).some((m) => String(m.payload.text).includes("zigbee2mqtt"))).toBe(
      false,
    );
  });

  it("a plug silent for 10 minutes while there is power: alert, then on recovery; none without power", async () => {
    // 2026-11-11: zigbee2mqtt lost the plug from its database in a power loss; no voltage all day.
    const { core: c, tg, clock } = await start(LIVE_CHATS);
    const alerts = () =>
      tg
        .sentTo(ADMIN)
        .map((m) => String(m.payload.text))
        .filter((t) => t.includes("розетка"));
    c.notifier.watchZigbee(["4u"]);
    c.bus.emit("zigbee.bridge", { online: true });
    c.state.update("4u", { power: "off", since: clock.now(), lastPlugAt: clock.now() });
    clock.advanceBy(30 * 60_000); // no power, no answers: as it should be
    await flush(c);
    expect(alerts()).toEqual([]);

    c.state.update("4u", { power: "on", since: clock.now() });
    clock.advanceBy(PLUG_SILENT_ALERT_MS - 60_000);
    await flush(c);
    expect(alerts()).toEqual([]);
    clock.advanceBy(60_000);
    await flush(c);
    expect(alerts()).toEqual([
      "⚠️ ЖК 4U: розетка мовчить 10 хв, хоча світло є — напруга не міряється, світло видно лише по ESP. Перевір розетку в zigbee2mqtt.",
    ]);
    clock.advanceBy(30 * 60_000);
    await flush(c);
    expect(alerts()).toHaveLength(1); // once

    c.state.update("4u", { lastPlugAt: clock.now() });
    clock.advanceBy(60_000);
    await flush(c);
    expect(alerts().at(-1)).toBe("✅ ЖК 4U: розетка знову на зв'язку.");
  });

  it("Yasno: alert after 3 failures in a row and on recovery; rejected packets at most every 6 h", async () => {
    const { core: c, tg, clock } = await start(LIVE_CHATS);
    for (let n = 1; n <= 4; n++) c.bus.emit("yasno.error", { error: "timeout", failures: n });
    c.bus.emit("yasno.recovered", { failures: 4 });
    await flush(c);
    for (let i = 0; i < 3; i++) {
      c.bus.emit("heartbeat.rejected", { reason: "bad-signature", remote: "192.0.2.5" });
      await flush(c);
      clock.advanceBy(3_600_000);
    }
    clock.advanceBy(3 * 3_600_000);
    c.bus.emit("heartbeat.rejected", { reason: "bad-signature", remote: "192.0.2.5" });
    await flush(c);
    const alerts = tg.sentTo(ADMIN).map((m) => String(m.payload.text));
    expect(alerts.filter((t) => t.includes("Yasno"))).toEqual([
      "⚠️ Yasno не відповідає (3 спроби поспіль): timeout",
      "✅ Yasno знову відповідає (після 4 помилок).",
    ]);
    expect(alerts.filter((t) => t.includes("heartbeat"))).toHaveLength(2);
  });

  it("backup: alert after 3 failures in a row, then once when it works again", async () => {
    const { core: c, tg } = await start(LIVE_CHATS);
    const failed = (n: number) => ({
      lastOk: null,
      lastError: { at: T0, error: "upload failed: 403 AccessDenied" },
      failuresInRow: n,
    });
    for (const n of [1, 2, 3, 4]) c.notifier.onBackup(failed(n), null);
    c.notifier.onBackup(
      { lastOk: { at: T0, gzBytes: 50_000, key: "k" }, lastError: null, failuresInRow: 0 },
      { keys: ["k"], bytes: 200_000, gzBytes: 50_000, ms: 300, counts: {} },
    );
    await flush(c);
    const alerts = tg.sentTo(ADMIN).map((m) => String(m.payload.text));
    expect(alerts.filter((t) => t.includes("Бекап"))).toEqual([
      "⚠️ Бекап БД не вдався 3 рази поспіль: upload failed: 403 AccessDenied",
      "✅ Бекап БД знову працює.",
    ]);
  });

  it("tells how long the core was down", async () => {
    const clock = new ManualClock(T0);
    await start(LIVE_CHATS, { clock });
    await core?.stop(); // saves the detector state at T0
    core = null;
    const later = new ManualClock(T0 + 21 * 3_600_000);
    const { core: c, tg } = await start(LIVE_CHATS, { clock: later });
    later.advanceBy(STARTUP_ALERT_DELAY_MS); // the alert waits, the downtime is still up to the start
    await flush(c);
    expect(
      tg
        .sentTo(ADMIN)
        .map((m) => String(m.payload.text))
        .join("\n"),
    ).toMatch(/Перерва в роботі: 21 год\. \(з 12:00 06\.11\)/);
  });
});

describe("SSE", () => {
  it("streams a snapshot on connect and changes as they happen", async () => {
    const { core: c } = await start(LIVE_CHATS, { listen: true });
    const { port } = c.app.server.address() as AddressInfo;
    expect((await c.app.inject({ url: "/api/v1/sites/nope/events" })).statusCode).toBe(404);

    const abort = new AbortController();
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/sites/4u/events`, {
      signal: abort.signal,
    });
    expect(response.headers.get("content-type")).toMatch(/text\/event-stream/);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const readUntil = async (pattern: RegExp) => {
      while (!pattern.test(buffer)) {
        const { value, done } = await reader.read();
        if (done) throw new Error("stream ended");
        buffer += decoder.decode(value);
      }
    };
    await readUntil(/event: state\ndata: .*\n\n/);
    expect(buffer).toMatch(/^retry: 3000\n\n/);
    expect(c.sse.count).toBe(1);

    c.bus.emit("power.changed", powerEvent("off"));
    await readUntil(/event: power\n/);
    expect(buffer).toMatch(/event: power\ndata: \{"state":"off","at":\d+/);
    c.bus.emit("voltage.sample", { siteId: "4u", t: T0, voltage: 229.5 });
    await readUntil(/event: voltage\n/);

    // The building's hub is silent for long, then heard again: a fresh state, no power event.
    buffer = "";
    c.state.update("4u", { power: "unknown", since: T0 - 600_000 });
    c.bus.emit("hub.unknown", { siteId: "4u", deviceId: "hub-1", since: T0 - 600_000 });
    await readUntil(/event: state\ndata: .*"power":"unknown".*"noLink":true.*\n\n/);
    c.state.update("4u", { power: "on", since: T0 - 3_600_000 });
    c.bus.emit("hub.fresh", { siteId: "4u", deviceId: "hub-1" });
    await readUntil(/event: state\ndata: .*"power":"on".*"noLink":false.*\n\n/);
    expect(buffer).not.toMatch(/event: power\n/);

    abort.abort();
    await vi.waitFor(() => expect(c.sse.count).toBe(0));
  });
});

describe("schedule pictures", () => {
  /** A picture renderer that hands out one PNG file and remembers what it was asked for. */
  function fakeImages(file: string | null) {
    const asked: string[] = [];
    const images: ScheduleImages = {
      render: async (siteId, day) => {
        asked.push(`${siteId}/${day}`);
        return file;
      },
    };
    return { images, asked };
  }
  const png = () => {
    const file = join(dir, "pic.png");
    writeFileSync(file, "png");
    return file;
  };
  const photoReply = (call: Call): Reply | undefined =>
    call.method === "sendPhoto"
      ? {
          ok: true,
          result: {
            message_id: 1,
            date: 0,
            chat: { id: call.payload.chat_id },
            photo: [{ file_id: "SMALL" }, { file_id: "PHOTO-1" }],
          },
        }
      : undefined;
  const notice = (kind: "today_updated" | "tomorrow_published", text: string) => ({
    siteId: "4u",
    notification: {
      kind,
      telegramText: text,
      web: {
        type: "schedule_updated" as const,
        category: "schedule_change" as const,
        title: "",
        body: "",
      },
    },
  });
  const photos = (tg: ReturnType<typeof fakeTelegram>, chatId: number) =>
    tg.calls.filter((c) => c.method === "sendPhoto" && c.payload.chat_id === chatId);

  it("the day's picture goes with the notice as its caption; later sends reuse the upload", async () => {
    const tg = fakeTelegram();
    tg.respondWith(photoReply);
    const { images, asked } = fakeImages(png());
    const { core: c } = await start(LIVE_CHATS, { tg, images });
    c.bus.emit("schedule.notification", notice("tomorrow_published", "📅 Графік на завтра"));
    await flush(c);
    expect(asked).toEqual(["4u/tomorrow"]);
    for (const chat of [-1001, -1002]) {
      expect(photos(tg, chat)).toHaveLength(1);
      expect(photos(tg, chat)[0]?.payload).toMatchObject({
        caption: "📅 Графік на завтра",
        parse_mode: "HTML",
      });
      expect(tg.sentTo(chat)).toHaveLength(0);
    }
    expect(photos(tg, -1002)[0]?.payload).toMatchObject({ message_thread_id: 7 });

    c.bus.emit("schedule.notification", notice("today_updated", "📅 Графік змінено"));
    await flush(c);
    expect(asked).toEqual(["4u/tomorrow", "4u/today"]);
    expect(photos(tg, -1001)[1]?.payload.photo).toBe("PHOTO-1");
  });

  it("a new picture is uploaded once: the other chats get its file_id", async () => {
    const tg = fakeTelegram();
    tg.respondWith(photoReply);
    const { core: c } = await start(LIVE_CHATS, { tg, images: fakeImages(png()).images });
    c.bus.emit("schedule.notification", notice("tomorrow_published", "📅 Графік на завтра"));
    await flush(c);
    const sent = tg.calls.filter((call) => call.method === "sendPhoto").map((call) => call.payload);
    expect(sent).toHaveLength(2);
    expect(sent.filter((p) => typeof p.photo !== "string")).toHaveLength(1);
    expect(sent.filter((p) => p.photo === "PHOTO-1")).toHaveLength(1);
  });

  it("a picture Telegram fails to process: the next chat uploads it, the first gets its file_id", async () => {
    const tg = fakeTelegram();
    let uploads = 0;
    tg.respondWith((call) => {
      if (call.method !== "sendPhoto") return undefined;
      if (typeof call.payload.photo !== "string" && uploads++ === 0) {
        return { ok: false, error_code: 400, description: "Bad Request: IMAGE_PROCESS_FAILED" };
      }
      return photoReply(call);
    });
    const { core: c } = await start(LIVE_CHATS, { tg, images: fakeImages(png()).images });
    c.bus.emit("schedule.notification", notice("tomorrow_published", "📅 Графік на завтра"));
    await flush(c);
    // the other chat's success sends the waiting retry at once (the outbox's rule)
    expect(c.store.outbox.pending()).toEqual([]);
    const sent = tg.calls.filter((call) => call.method === "sendPhoto").map((call) => call.payload);
    // the first upload refused, the second one taken, the retry by its file_id
    expect(sent.map((p) => (typeof p.photo === "string" ? p.photo : "upload"))).toEqual([
      "upload",
      "upload",
      "PHOTO-1",
    ]);
    expect(tg.sent().filter((m) => m.payload.chat_id !== ADMIN)).toHaveLength(0);
  });

  it("a picture Telegram keeps refusing: three tries, then the text alone", async () => {
    const tg = fakeTelegram();
    tg.respondWith((call) =>
      call.method === "sendPhoto"
        ? { ok: false, error_code: 400, description: "Bad Request: IMAGE_PROCESS_FAILED" }
        : undefined,
    );
    const { core: c, clock } = await start(LIVE_CHATS, { tg, images: fakeImages(png()).images });
    c.bus.emit("schedule.notification", notice("tomorrow_published", "📅 Графік на завтра"));
    await flush(c);
    clock.advanceBy(5_000);
    await flush(c);
    expect(tg.sentTo(-1001)).toHaveLength(0);
    clock.advanceBy(10_000);
    await flush(c);
    for (const chat of [-1001, -1002]) {
      expect(photos(tg, chat)).toHaveLength(PHOTO_ATTEMPTS);
      expect(tg.sentTo(chat).map((m) => m.payload.text)).toEqual(["📅 Графік на завтра"]);
    }
    expect(c.store.outbox.pending()).toEqual([]);
  });

  it("a text too long for a caption follows the picture; no picture → text alone", async () => {
    const tg = fakeTelegram();
    tg.respondWith(photoReply);
    const long = `📅 ${"дуже довгий графік ".repeat(70)}`;
    const { core: c } = await start(LIVE_CHATS, { tg, images: fakeImages(png()).images });
    c.bus.emit("schedule.notification", notice("tomorrow_published", long));
    await flush(c);
    const toFirst = tg.calls.filter(
      (call) => call.payload.chat_id === -1001 && /^send(Photo|Message)$/.test(call.method),
    );
    expect(toFirst.map((call) => call.method)).toEqual(["sendPhoto", "sendMessage"]);
    expect(toFirst[0]?.payload.caption).toBeUndefined();
    expect(toFirst[1]?.payload.text).toBe(long);
    await core?.stop();
    core = null;

    const tg2 = fakeTelegram();
    const { core: c2 } = await start(LIVE_CHATS, { tg: tg2, images: fakeImages(null).images });
    c2.bus.emit("schedule.notification", notice("today_updated", "📅 Графік змінено"));
    await flush(c2);
    expect(tg2.calls.some((call) => call.method === "sendPhoto")).toBe(false);
    expect(tg2.sentTo(-1001)[0]?.payload.text).toBe("📅 Графік змінено");
  });

  it("/testscreenshot sends the picture to the admin chat only", async () => {
    const tg = fakeTelegram();
    tg.respondWith(photoReply);
    const { images, asked } = fakeImages(png());
    const { core: c } = await start(LIVE_CHATS, { tg, images });
    await postUpdate(c, message({ id: ADMIN, type: "private" }, "/testscreenshot завтра"));
    await vi.waitFor(() => expect(photos(tg, ADMIN)).toHaveLength(1));
    expect(photos(tg, ADMIN)[0]?.payload).toMatchObject({ caption: "🧪 Графік на завтра" });
    expect(asked).toEqual(["4u/tomorrow"]);

    await postUpdate(c, message({ id: 555, type: "private" }, "/testscreenshot"));
    await flush(c);
    expect(asked).toHaveLength(1);
  });
});
