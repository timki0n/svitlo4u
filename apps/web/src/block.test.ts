/** A block asks for its data only when it is on the screen, and shows only what it was asked for last. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BlockLoader, type Got, LEAVE_MS } from "./block.ts";

type Request = { key: string; signal: AbortSignal; answer(data: string): void; fail(): void };

function setup() {
  const requests: Request[] = [];
  const got: Got<string>[] = [];
  const loader = new BlockLoader<string>((g) => got.push(g));
  /** The page wants `key` shown; its request is kept, to be answered when the test says. */
  const want = (key: string | null) =>
    loader.want(
      key,
      (signal) =>
        new Promise<string>((resolve, reject) => {
          requests.push({
            key: String(key),
            signal,
            answer: resolve,
            fail: () => reject(new Error(`500 ${key}`)),
          });
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    );
  const asked = () => requests.map((r) => r.key);
  const last = () => requests.at(-1) as Request;
  return { loader, want, requests, asked, last, got };
}

/** Let the promises settle, and what was shown before leave. */
const settle = (ms = LEAVE_MS) => vi.advanceTimersByTimeAsync(ms);

const errors = vi.spyOn(console, "error");
beforeEach(() => {
  vi.useFakeTimers();
  errors.mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  errors.mockReset();
});

describe("BlockLoader", () => {
  it("off the screen it asks for nothing, on the screen once", async () => {
    const { loader, want, asked, last, got } = setup();
    want("30 days");
    expect(asked()).toEqual([]);
    loader.show(true);
    expect(asked()).toEqual(["30 days"]);
    last().answer("71%");
    await settle();
    expect(got).toEqual([{ key: "30 days", data: "71%" }]);
    // scrolled away and back, drawn again: it is here already
    loader.show(false);
    loader.show(true);
    want("30 days");
    expect(asked()).toEqual(["30 days"]);
  });

  it("the building is not known yet: nothing to ask, even on the screen", () => {
    const { loader, want, asked } = setup();
    want(null);
    loader.show(true);
    expect(asked()).toEqual([]);
    want("30 days");
    expect(asked()).toEqual(["30 days"]);
  });

  it("scrolled away while it loads: the request goes on to its end, no second one", async () => {
    const { loader, want, asked, last, got } = setup();
    want("30 days");
    loader.show(true);
    loader.show(false);
    expect(last().signal.aborted).toBe(false);
    loader.show(true);
    last().answer("71%");
    await settle();
    expect(asked()).toEqual(["30 days"]);
    expect(got).toHaveLength(1);
  });

  it("another period: on the screen at once, off the screen when it is scrolled to", async () => {
    const { loader, want, asked, last } = setup();
    want("30 days");
    loader.show(true);
    last().answer("71%");
    await settle();
    want("90 days");
    expect(asked()).toEqual(["30 days", "90 days"]);
    last().answer("75%");
    await settle();

    loader.show(false);
    want("7 days");
    want("30 days");
    want("7 days");
    expect(asked()).toEqual(["30 days", "90 days"]);
    loader.show(true);
    expect(asked()).toEqual(["30 days", "90 days", "7 days"]);
  });

  it("changed one's mind while it loads: the old request is dropped, its answer never shown", async () => {
    const { loader, want, requests, got } = setup();
    want("90 days");
    loader.show(true);
    want("7 days");
    const [ninety, seven] = requests as [Request, Request];
    expect([ninety.signal.aborted, seven.signal.aborted]).toEqual([true, false]);
    ninety.answer("75%");
    await settle();
    expect(got).toEqual([]);
    seven.answer("72%");
    await settle();
    expect(got).toEqual([{ key: "7 days", data: "72%" }]);
    expect(errors).not.toHaveBeenCalled(); // a dropped request is no error
  });

  it("back to the period still shown: it is here, nothing to ask", async () => {
    const { loader, want, asked, last, got } = setup();
    want("30 days");
    loader.show(true);
    last().answer("71%");
    await settle();
    want("90 days");
    want("30 days");
    await settle();
    expect(asked()).toEqual(["30 days", "90 days"]);
    expect(last().signal.aborted).toBe(true);
    expect(got).toEqual([{ key: "30 days", data: "71%" }]);
  });

  it("a quick answer waits until the old numbers have left; nothing else waits", async () => {
    const { loader, want, last, got } = setup();
    want("30 days");
    loader.show(true);
    last().answer("71%");
    await settle(0); // the first numbers: there is nothing to leave
    expect(got).toHaveLength(1);

    want("90 days");
    last().answer("75%");
    await settle(LEAVE_MS - 1);
    expect(got).toHaveLength(1);
    await settle(1);
    expect(got.at(-1)).toEqual({ key: "90 days", data: "75%" });

    want("7 days");
    await settle(LEAVE_MS * 4);
    last().answer("72%");
    await settle(0); // a slow answer: they have left by now
    expect(got.at(-1)).toEqual({ key: "7 days", data: "72%" });

    loader.show(false);
    want("30 days");
    await settle(LEAVE_MS * 4);
    loader.show(true);
    last().answer("71%");
    await settle(0); // scrolled to later: the same
    expect(got).toHaveLength(4);
  });

  it("failed: says so once, and asks again when the block comes back", async () => {
    const { loader, want, asked, last, got } = setup();
    want("90 days");
    loader.show(true);
    last().fail();
    await settle();
    expect(got).toEqual([{ key: "90 days", data: null }]);
    expect(errors).toHaveBeenCalledTimes(1);
    want("90 days"); // drawn again after the failure: no second request by itself
    expect(asked()).toEqual(["90 days"]);

    loader.show(false);
    loader.show(true);
    expect(asked()).toEqual(["90 days", "90 days"]);
    last().answer("75%");
    await settle();
    expect(got.at(-1)).toEqual({ key: "90 days", data: "75%" });
  });

  it("the page is closed: the request is dropped", async () => {
    const { loader, want, last, got } = setup();
    want("30 days");
    loader.show(true);
    loader.stop();
    expect(last().signal.aborted).toBe(true);
    await settle();
    expect(got).toEqual([]);
    expect(errors).not.toHaveBeenCalled();
  });
});
