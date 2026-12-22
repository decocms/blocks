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
  /** Attempts that ended, settled or past their deadline: callers that shared one read the same number. */
  ended = 0;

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
    const end = () => this.#end(attempt);
    attempt.promise.then(end, end);
    this.onStart?.(attempt.promise);
    return attempt.promise;
  }

  /** Resolves once the attempt in flight now, if any, has ended or passed its deadline. */
  async idle(): Promise<void> {
    await this.#join()?.catch(() => {});
  }

  /** By identity: an attempt that was replaced frees nothing. */
  #end(attempt: object): void {
    if (this.#held !== attempt) return;
    this.#held = undefined;
    this.ended++;
  }

  #join(): Promise<T> | undefined {
    const held = this.#held;
    const left = held === undefined ? 0 : held.until - Date.now();
    if (held === undefined || left <= 0) return undefined;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#end(held);
        reject(new ContentUnavailableError("timeout", `${this.label}: no answer in time`));
      }, left);
      (timer as unknown as { unref?: () => void }).unref?.();
      held.promise.then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }
}
