/**
 * Answers counted once for every reader. The numbers of a building's history are the same for all of
 * them, and counting some takes the core's only thread for a good part of a second (90 days of
 * voltage readings), so an answer is kept for `ttlMs` or until its building's status changes (drop).
 */
export type AnswerCacheOptions = {
  ttlMs: number;
  /** The most answers kept: the days asked for come from the reader, so there is no end to them. */
  max: number;
  now: () => number;
};

type Answer = { siteId: string; at: number; value: unknown };

export class AnswerCache {
  private readonly options: AnswerCacheOptions;
  /** By building and question, the oldest first. */
  private readonly answers = new Map<string, Answer>();

  constructor(options: AnswerCacheOptions) {
    this.options = options;
  }

  /** The kept answer, or a new one from `count` (when that throws, nothing is kept). */
  get<T>(siteId: string, question: string, count: () => T): T {
    const { ttlMs, max, now } = this.options;
    const key = `${siteId} ${question}`;
    const at = now();
    const kept = this.answers.get(key);
    // a clock set back would keep an answer "from the future" for as long as it was set back
    if (kept && at >= kept.at && at - kept.at < ttlMs) return kept.value as T;
    const value = count();
    this.answers.delete(key); // to the end: the oldest stay first
    this.answers.set(key, { siteId, at, value });
    for (const oldest of this.answers.keys()) {
      if (this.answers.size <= max) break;
      this.answers.delete(oldest);
    }
    return value;
  }

  /** The building's history is not what it was: count everything of it anew. */
  drop(siteId: string): void {
    for (const [key, answer] of this.answers)
      if (answer.siteId === siteId) this.answers.delete(key);
  }

  get size(): number {
    return this.answers.size;
  }
}
