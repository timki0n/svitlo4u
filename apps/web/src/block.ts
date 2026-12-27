/**
 * A block of a page that asks for its data only when it is on the screen. What it shows is named by
 * a key (a building and its days). For another key it asks at once while it is on the screen, else
 * when it comes there; a request that failed is made again when the block comes back.
 */
import { type RefCallback, useEffect, useState } from "react";

/** The old numbers fade out this long (styles.css, .awaited); the new ones come after. */
export const LEAVE_MS = 150;

type Load<T> = (signal: AbortSignal) => Promise<T>;

/** What came for a key; null: the request failed. */
export type Got<T> = { key: string; data: T | null };

export class BlockLoader<T> {
  private readonly onGot: (got: Got<T>) => void;
  private key: string | null = null;
  private load: Load<T> | null = null;
  private visible = false;
  private got: Got<T> | null = null;
  private request: AbortController | null = null;
  /** Until the numbers of the key before have left. */
  private left: Promise<void> | null = null;

  constructor(onGot: (got: Got<T>) => void) {
    this.onGot = onGot;
  }

  /** What to show from now on (null: not known yet). The request for another key is dropped. */
  want(key: string | null, load: Load<T>): void {
    this.load = load;
    if (key === this.key) return;
    this.key = key;
    if (this.got && this.got.data !== null)
      this.left = new Promise((resolve) => setTimeout(resolve, LEAVE_MS));
    this.stop();
    this.ask();
  }

  /** The block came onto the screen, or left it: a request once made goes on to its end. */
  show(visible: boolean): void {
    if (visible === this.visible) return;
    this.visible = visible;
    this.ask();
  }

  stop(): void {
    this.request?.abort();
    this.request = null;
  }

  private ask(): void {
    const { key, load, got } = this;
    if (!this.visible || key === null || !load || this.request) return;
    if (got?.key === key && got.data !== null) return;
    const request = new AbortController();
    this.request = request;
    Promise.allSettled([load(request.signal), this.left]).then(([answer]) => {
      if (this.request !== request) return; // dropped: the block shows something else by now
      this.request = null;
      if (answer.status === "rejected") console.error(answer.reason);
      this.got = { key, data: answer.status === "fulfilled" ? answer.value : null };
      this.onGot(this.got);
    });
  }
}

export type Block<T> = {
  /** On the element whose coming onto the screen asks for the data. */
  ref: RefCallback<HTMLElement>;
  /** The data wanted is not here yet; `data`, if there is any, is of the previous key. */
  busy: boolean;
  /** null: nothing has come yet (busy), or the request failed. */
  data: T | null;
  /** The key of `data`. */
  of: string | null;
};

export function useBlock<T>(key: string | null, load: Load<T>): Block<T> {
  const [got, setGot] = useState<Got<T> | null>(null);
  const [{ loader, ref }] = useState(() => {
    const loader = new BlockLoader<T>(setGot);
    const ref: RefCallback<HTMLElement> = (element) => {
      if (!element) return;
      const sight = new IntersectionObserver((entries) =>
        loader.show(entries.at(-1)?.isIntersecting ?? false),
      );
      sight.observe(element);
      return () => {
        sight.disconnect();
        loader.show(false);
      };
    };
    return { loader, ref };
  });
  useEffect(() => loader.want(key, load));
  useEffect(() => () => loader.stop(), [loader]);
  return {
    ref,
    busy: got === null || got.key !== key,
    data: got?.data ?? null,
    of: got?.key ?? null,
  };
}
