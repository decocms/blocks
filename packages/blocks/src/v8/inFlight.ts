/**
 * One shared attempt at a time, for reads that outlive a request.
 *
 * On Cloudflare Workers an attempt's I/O and timers belong to the request that
 * started it, its `AbortSignal.timeout` included: if that request ends first,
 * the promise never settles and nothing inside it can free the slot. So an
 * attempt holds its slot only until its deadline, by the clock of whoever asks
 * next, and a request that joins one waits on a timer of its own.
 */

import { ContentUnavailableError } from "./errors.ts";

export class InFlight<T> {
  #held: { promise: Promise<T>; until: number } | undefined;

  /** `onStart` gets each attempt started (`keepAlive`, for one later requests may join). */
  constructor(
    readonly label: string,
    readonly onStart?: (attempt: Promise<T>) => void,
  ) {}

  /**
   * Joins the attempt in flight, or starts `work` when there is none or it is
   * past its deadline. A joined attempt still pending at its deadline rejects
   * with a `"timeout"` `ContentUnavailableError`.
   */
  run(work: () => Promise<T>, deadlineMs: number): Promise<T> {
    const joined = this.#join();
    if (joined !== undefined) return joined;
    const attempt = { promise: work(), until: Date.now() + deadlineMs };
    this.#held = attempt;
    // By identity: an attempt that was replaced frees nothing.
    const free = () => {
      if (this.#held === attempt) this.#held = undefined;
    };
    attempt.promise.then(free, free);
    this.onStart?.(attempt.promise);
    return attempt.promise;
  }

  /** Resolves once the attempt in flight now, if any, has ended or passed its deadline. */
  async idle(): Promise<void> {
    await this.#join()?.catch(() => {});
  }

  #join(): Promise<T> | undefined {
    const held = this.#held;
    const left = held === undefined ? 0 : held.until - Date.now();
    if (held === undefined || left <= 0) return undefined;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#held === held) this.#held = undefined;
        reject(new ContentUnavailableError("timeout", `${this.label}: no answer in time`));
      }, left);
      (timer as unknown as { unref?: () => void }).unref?.();
      held.promise.then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }
}
