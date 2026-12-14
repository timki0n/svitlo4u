import {
  closeDatabase,
  createStore,
  type Db,
  type OutboxItem,
  openDatabase,
} from "@svitlo/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ManualClock } from "../runtime/clock.ts";
import {
  type DeliveryResult,
  MAX_AGE_MS,
  Outbox,
  RETRACT_RETRY_MS,
  type RetractResult,
} from "./outbox.ts";

const T0 = Date.UTC(2026, 10, 10, 6, 0, 0);

let db: Db;
let store: ReturnType<typeof createStore>;
let clock: ManualClock;
beforeEach(() => {
  db = openDatabase(":memory:");
  store = createStore(db);
  store.sites.upsert({
    id: "4u",
    name: "ЖК 4U",
    tz: "Europe/Kyiv",
    yasnoRegion: 25,
    yasnoDso: 902,
    yasnoGroup: "12.1",
  });
  clock = new ManualClock(T0);
});
afterEach(() => closeDatabase(db));

/** A sender that answers from a script, then "sent" forever; the n-th call is message n. */
function scripted(...results: DeliveryResult[]) {
  const calls: { target: string; text: string; at: number }[] = [];
  const send = async (item: OutboxItem): Promise<DeliveryResult> => {
    calls.push({
      target: item.target,
      text: (JSON.parse(item.payloadJson) as { text: string }).text,
      at: clock.now(),
    });
    return results.shift() ?? { status: "sent", messageId: calls.length };
  };
  return { calls, send };
}

/** A remover that answers from a script, then "gone" forever. */
function remover(...results: RetractResult[]) {
  const calls: { target: string; messageId: number | null; at: number }[] = [];
  const remove = async (item: OutboxItem): Promise<RetractResult> => {
    calls.push({ target: item.target, messageId: item.messageId, at: clock.now() });
    return results.shift() ?? { status: "gone" };
  };
  return { calls, remove };
}

function setup(
  sender: { send: (item: OutboxItem) => Promise<DeliveryResult> },
  taking?: ReturnType<typeof remover>,
) {
  const undelivered: { item: OutboxItem; error: string }[] = [];
  const outbox = new Outbox({
    store,
    clock,
    senders: new Map([["telegram", sender.send]]),
    ...(taking ? { removers: new Map([["telegram", taking.remove]]) } : {}),
    onUndelivered: (item, error) => undelivered.push({ item, error }),
  });
  outbox.start();
  return { outbox, undelivered };
}

const msg = (target: string, text: string, dedupeKey?: string) => ({
  siteId: "4u",
  channel: "telegram",
  target,
  kind: "power",
  payload: { text },
  ...(dedupeKey ? { dedupeKey } : {}),
});

const network: DeliveryResult = { status: "retry", error: "network: ECONNRESET" };

describe("Outbox", () => {
  it("sends at once, in parallel for different targets", async () => {
    const sender = scripted();
    const { outbox } = setup(sender);
    expect(outbox.enqueue([msg("1", "a"), msg("2", "a")])).toBe(2);
    await outbox.idle();
    expect(sender.calls.map((c) => [c.target, c.at])).toEqual([
      ["1", T0],
      ["2", T0],
    ]);
    expect(store.outbox.pending()).toEqual([]);
  });

  it("does not enqueue the same dedupe key twice", async () => {
    const sender = scripted();
    const { outbox } = setup(sender);
    expect(outbox.enqueue([msg("1", "a", "power:off:1")])).toBe(1);
    expect(outbox.enqueue([msg("1", "a", "power:off:1")])).toBe(0);
    await outbox.idle();
    expect(sender.calls).toHaveLength(1);
  });

  it("retries network errors with backoff 5 s, 10 s, 15 s …", async () => {
    const sender = scripted(network, network, network);
    const { outbox } = setup(sender);
    outbox.enqueue([msg("1", "a")]);
    await outbox.idle();
    for (const step of [5_000, 10_000, 15_000]) {
      clock.advanceBy(step - 1);
      await outbox.idle();
      clock.advanceBy(1);
      await outbox.idle();
    }
    expect(sender.calls.map((c) => c.at - T0)).toEqual([0, 5_000, 15_000, 30_000]);
    expect(store.outbox.pending()).toEqual([]);
  });

  it("gives up after 30 minutes and reports it once", async () => {
    const sender = scripted(...Array.from({ length: 50 }, () => network));
    const { outbox, undelivered } = setup(sender);
    outbox.enqueue([msg("1", "a")]);
    await outbox.idle();
    for (let t = 0; t <= MAX_AGE_MS + 60_000; t += 5_000) {
      clock.advanceTo(T0 + t);
      await outbox.idle();
    }
    expect(undelivered).toHaveLength(1);
    expect(undelivered[0]?.error).toMatch(/30 хв/);
    expect(store.outbox.pending()).toEqual([]);
    expect(sender.calls.at(-1)?.at).toBeLessThan(T0 + MAX_AGE_MS);
  });

  it("does not retry permanent errors; quiet ones are not reported", async () => {
    const sender = scripted(
      { status: "failed", error: "400 Bad Request: chat not found" },
      { status: "failed", error: "403 Forbidden: bot was blocked by the user", quiet: true },
    );
    const { outbox, undelivered } = setup(sender);
    outbox.enqueue([msg("1", "a"), msg("2", "a")]);
    await outbox.idle();
    clock.advanceBy(60_000);
    await outbox.idle();
    expect(sender.calls).toHaveLength(2);
    expect(undelivered.map((u) => u.item.target)).toEqual(["1"]);
  });

  it("keeps the order per target; a new message pulls a waiting retry forward", async () => {
    const sender = scripted(network);
    const { outbox } = setup(sender);
    outbox.enqueue([msg("1", "off")]);
    await outbox.idle();
    expect(sender.calls.map((c) => c.text)).toEqual(["off"]);

    // 2 s later power is back; the "off" retry was due only at +5 s.
    clock.advanceBy(2_000);
    outbox.enqueue([msg("1", "on")]);
    await outbox.idle();
    expect(sender.calls.map((c) => [c.text, c.at - T0])).toEqual([
      ["off", 0],
      ["off", 2_000],
      ["on", 2_000],
    ]);
  });

  it("any new message retries the site's waiting messages at once, except 429 waits", async () => {
    const sender = scripted(network, {
      status: "retry",
      error: "429 Too Many Requests: retry after 60",
      retryAt: T0 + 60_000,
    });
    const { outbox } = setup(sender);
    outbox.enqueue([msg("1", "a"), msg("2", "a")]);
    await outbox.idle();
    clock.advanceBy(1_000);
    outbox.enqueue([msg("3", "b")]);
    await outbox.idle();
    expect(sender.calls.map((c) => [c.target, c.at - T0])).toEqual([
      ["1", 0],
      ["2", 0],
      ["1", 1_000],
      ["3", 1_000],
    ]);
    clock.advanceTo(T0 + 60_000);
    await outbox.idle();
    expect(sender.calls.at(-1)).toMatchObject({ target: "2", at: T0 + 60_000 });
  });

  it("a success retries the site's waiting messages at once (connectivity is back)", async () => {
    const sender = scripted(network);
    const { outbox } = setup(sender);
    outbox.enqueue([msg("1", "a")]);
    await outbox.idle();
    // A message enqueued directly (e.g. by another process) and sent on the next pass.
    store.outbox.enqueue(msg("2", "b"), clock.now());
    store.outbox.markFailed(2, "network: ECONNRESET", T0 + 180_000);
    clock.advanceBy(5_000); // "1" retries and succeeds → "2" goes right away, not at +180 s
    await outbox.idle();
    expect(sender.calls.map((c) => [c.target, c.at - T0])).toEqual([
      ["1", 0],
      ["1", 5_000],
      ["2", 5_000],
    ]);
  });

  it("delivers what was pending before a restart; expired items are dropped", async () => {
    store.outbox.enqueue(msg("1", "old"), T0 - MAX_AGE_MS - 1);
    store.outbox.enqueue(msg("1", "fresh"), T0 - 60_000);
    const sender = scripted();
    const { outbox, undelivered } = setup(sender);
    await outbox.idle();
    expect(sender.calls.map((c) => c.text)).toEqual(["fresh"]);
    expect(undelivered).toHaveLength(1);
  });

  it("follows a chat that moved to a supergroup", async () => {
    const sender = scripted({ status: "redirect", error: "400 migrated", target: "-1009" });
    const { outbox } = setup(sender);
    outbox.enqueue([msg("-1", "a")]);
    await outbox.idle();
    expect(sender.calls.map((c) => c.target)).toEqual(["-1", "-1009"]);
  });
});

describe("Outbox: taking messages back", () => {
  const OUTAGE = "power:4u:off:1";
  const off = (target: string) => msg(target, "off", `${OUTAGE}|${target}`);
  const correction = (target: string) => ({ ...msg(target, "correction"), kind: "false-alarm" });
  const takeBack = (outbox: Outbox, keepMs = 10_000) =>
    outbox.retract({
      siteId: "4u",
      channel: "telegram",
      kinds: ["power", "false-alarm"],
      sinceKey: OUTAGE,
      at: clock.now() + keepMs,
    });
  /** What was deleted, by chat: the text of the n-th sent message. */
  const deleted = (sender: ReturnType<typeof scripted>, taking: ReturnType<typeof remover>) => {
    const out: Record<string, string[]> = {};
    for (const call of taking.calls) {
      const text = sender.calls[(call.messageId ?? 0) - 1]?.text ?? "?";
      out[call.target] = [...(out[call.target] ?? []), text];
    }
    return out;
  };

  it("deletes everything told from a message on at its time; what came before and others stay", async () => {
    const sender = scripted();
    const taking = remover();
    const { outbox } = setup(sender, taking);
    outbox.enqueue([msg("1", "a real outage")]);
    outbox.enqueue([off("1"), off("2")]);
    outbox.enqueue([{ ...msg("1", "tomorrow's schedule"), kind: "schedule" }]);
    outbox.enqueue([msg("1", "on"), correction("1"), correction("2")]);
    await outbox.idle();
    expect(takeBack(outbox)).toBe(5);
    clock.advanceBy(9_999);
    await outbox.idle();
    expect(taking.calls).toEqual([]);
    clock.advanceBy(1);
    await outbox.idle();
    expect(taking.calls.every((c) => c.at === T0 + 10_000)).toBe(true);
    // One chat's go one after another, in the order they came.
    expect(deleted(sender, taking)).toEqual({
      "1": ["off", "on", "correction"],
      "2": ["off", "correction"],
    });
    expect(store.outbox.retracting()).toEqual([]);
    expect(sender.calls).toHaveLength(7);
  });

  it("what is still waiting at that time is never sent", async () => {
    const sender = scripted(network, network, network, network);
    const taking = remover();
    const { outbox, undelivered } = setup(sender, taking);
    outbox.enqueue([off("1")]);
    await outbox.idle();
    outbox.enqueue([correction("1")]);
    takeBack(outbox);
    for (let t = 0; t <= 60_000; t += 1_000) {
      clock.advanceTo(T0 + t);
      await outbox.idle();
    }
    expect(sender.calls.every((c) => c.text === "off" && c.at < T0 + 10_000)).toBe(true);
    expect(store.outbox.pending()).toEqual([]);
    expect(taking.calls).toEqual([]);
    expect(undelivered).toEqual([]);
  });

  it("a message on its way at that time is deleted once it arrives; the next waiting is dropped", async () => {
    const arrivals: (() => void)[] = [];
    const texts: string[] = [];
    const sender = {
      send: async (item: OutboxItem): Promise<DeliveryResult> => {
        texts.push((JSON.parse(item.payloadJson) as { text: string }).text);
        await new Promise<void>((resolve) => arrivals.push(resolve));
        return { status: "sent", messageId: 77 };
      },
    };
    const taking = remover();
    const { outbox } = setup(sender, taking);
    outbox.enqueue([off("1"), correction("1")]);
    await new Promise((r) => setImmediate(r));
    takeBack(outbox, 1_000);
    clock.advanceBy(1_000);
    await new Promise((r) => setImmediate(r));
    expect(taking.calls).toEqual([]);
    arrivals[0]?.();
    await outbox.idle();
    expect(taking.calls.map((c) => [c.target, c.messageId])).toEqual([["1", 77]]);
    expect(texts).toEqual(["off"]);
  });

  it("a group that became a supergroup meanwhile: deleted in the new chat", async () => {
    const sender = scripted({ status: "redirect", error: "400 migrated", target: "-1009" });
    const taking = remover();
    const { outbox } = setup(sender, taking);
    outbox.enqueue([off("-1")]);
    takeBack(outbox);
    await outbox.idle();
    expect(sender.calls.map((c) => c.target)).toEqual(["-1", "-1009"]);
    clock.advanceBy(10_000);
    await outbox.idle();
    expect(taking.calls.map((c) => [c.target, c.messageId])).toEqual([["-1009", 2]]);
  });

  it("no internet while deleting: again in 30 s, 429 when Telegram says", async () => {
    const sender = scripted();
    const taking = remover(
      { status: "retry", error: "network: ETIMEDOUT" },
      { status: "retry", error: "429 Too Many Requests", retryAt: T0 + 10_000 + 60_000 },
    );
    const { outbox } = setup(sender, taking);
    outbox.enqueue([off("1"), correction("1")]);
    await outbox.idle();
    takeBack(outbox);
    for (let t = 0; t <= 80_000; t += 1_000) {
      clock.advanceTo(T0 + t);
      await outbox.idle();
    }
    expect(
      taking.calls.map((c) => [sender.calls[(c.messageId ?? 0) - 1]?.text, c.at - T0]),
    ).toEqual([
      ["off", 10_000],
      ["off", 10_000 + RETRACT_RETRY_MS],
      ["off", 70_000],
      ["correction", 70_000],
    ]);
  });

  it("news that cannot be deleted keeps its correction", async () => {
    // Sent by a version that did not keep the ids of messages.
    const sender = scripted({ status: "sent" }, { status: "sent", messageId: 2 });
    const taking = remover();
    const { outbox } = setup(sender, taking);
    outbox.enqueue([off("1"), off("2")]);
    await outbox.idle();
    outbox.enqueue([correction("1"), correction("2")]);
    await outbox.idle();
    takeBack(outbox);
    clock.advanceBy(10_000);
    await outbox.idle();
    expect(deleted(sender, taking)).toEqual({ "2": ["off", "correction"] });
    expect(store.outbox.retracting()).toEqual([]);
  });

  it("a restart in between does not matter", async () => {
    const sender = scripted();
    const first = setup(sender);
    first.outbox.enqueue([off("1"), correction("1")]);
    await first.outbox.idle();
    takeBack(first.outbox);
    first.outbox.stop();
    clock.advanceBy(60_000);
    const taking = remover();
    const { outbox } = setup(sender, taking);
    await outbox.idle();
    expect(deleted(sender, taking)).toEqual({ "1": ["off", "correction"] });
  });

  it("nothing was told about it: nothing to take back", async () => {
    const { outbox } = setup(scripted());
    outbox.enqueue([msg("1", "a real outage", "power:4u:off:10|1")]);
    expect(takeBack(outbox)).toBe(0);
  });
});
