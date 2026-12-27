import { describe, expect, it, vi } from "vitest";
import { AnswerCache } from "./answers.ts";

const MINUTE = 60_000;

function setup(max = 10) {
  const time = { now: 1_000_000 };
  const cache = new AnswerCache({ ttlMs: 5 * MINUTE, max, now: () => time.now });
  /** Ask; every count gives the next number, so a kept answer shows. */
  let counted = 0;
  const ask = (siteId: string, question = "summary") =>
    cache.get(siteId, question, () => ++counted);
  return { cache, time, ask };
}

describe("AnswerCache", () => {
  it("counts once for everyone who asks within 5 minutes, then anew", () => {
    const { ask, time } = setup();
    expect([ask("4u"), ask("4u"), ask("4u")]).toEqual([1, 1, 1]);
    time.now += 5 * MINUTE - 1;
    expect(ask("4u")).toBe(1);
    time.now += 1;
    expect(ask("4u")).toBe(2);
    // asking does not prolong it: 5 minutes from when it was counted
    time.now += 4 * MINUTE;
    expect(ask("4u")).toBe(2);
    time.now += MINUTE;
    expect(ask("4u")).toBe(3);
  });

  it("another question and another building have answers of their own", () => {
    const { ask } = setup();
    expect([ask("4u", "7 days"), ask("4u", "30 days"), ask("hub-test", "7 days")]).toEqual([
      1, 2, 3,
    ]);
    expect([ask("4u", "7 days"), ask("4u", "30 days"), ask("hub-test", "7 days")]).toEqual([
      1, 2, 3,
    ]);
  });

  it("drop: everything of that building is counted anew, the others stay", () => {
    const { cache, ask } = setup();
    ask("4u", "7 days");
    ask("4u", "30 days");
    ask("4u-2", "7 days");
    cache.drop("4u");
    expect(cache.size).toBe(1);
    expect([ask("4u", "7 days"), ask("4u", "30 days"), ask("4u-2", "7 days")]).toEqual([4, 5, 3]);
  });

  it("keeps no more than `max`: the one counted longest ago goes first", () => {
    const { cache, ask, time } = setup(2);
    ask("4u", "a");
    ask("4u", "b");
    time.now += 6 * MINUTE;
    expect(ask("4u", "a")).toBe(3); // counted anew: now the newest
    ask("4u", "c");
    expect(cache.size).toBe(2);
    expect(ask("4u", "a")).toBe(3);
    expect(ask("4u", "b")).toBe(5);
  });

  it("a failure is not an answer: the next one asks again", () => {
    const { cache } = setup();
    const count = vi.fn(() => {
      throw new Error("no such range");
    });
    expect(() => cache.get("4u", "summary", count)).toThrow("no such range");
    expect(() => cache.get("4u", "summary", count)).toThrow("no such range");
    expect(count).toHaveBeenCalledTimes(2);
    expect(cache.size).toBe(0);
  });

  it("a clock set back does not keep an answer from the future", () => {
    const { ask, time } = setup();
    ask("4u");
    time.now -= 60 * MINUTE;
    expect(ask("4u")).toBe(2);
  });
});
