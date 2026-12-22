/**
 * One shared run at a time, for state that outlives a request (a release
 * check, a read of `latest.json`).
 *
 * On Cloudflare Workers a run's I/O and timers belong to the request that
 * started it, its `AbortSignal.timeout` included: if that request ends first,
 * the promise never settles and nothing scheduled inside it can clear the
 * slot. So a run holds its slot only until `deadlineMs`, by the clock of
 * whoever asks next, and a request that joins one waits on a timer of its own.
 */

import { ContentUnavailableError } from "./errors.ts";

export class InFlight<T> {
  #run: { promise: Promise<T>; at: number } | undefined;

  constructor(
    readonly label: string,
    readonly deadlineMs: number,
  ) {}

  /**
   * The run in flight, or `undefined` when there is none or it is past its
   * deadline (the caller then starts its own). Rejects with a `"timeout"`
   * `ContentUnavailableError` if the run is still pending at its deadline.
   */
  join(): Promise<T> | undefined {
    const run = this.#run;
    if (run === undefined) return undefined;
    const left = run.at + this.deadlineMs - Date.now();
    if (left <= 0) return undefined;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#run === run) this.#run = undefined;
        reject(
          new ContentUnavailableError(
            "timeout",
            `${this.label}: no answer within ${this.deadlineMs} ms`,
          ),
        );
      }, left);
      (timer as unknown as { unref?: () => void }).unref?.();
      run.promise.then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }

  /**
   * Starts a run in the slot, which is freed when it settles, or earlier by
   * `release`. A run it replaced can still settle, but frees nothing.
   */
  start(work: (release: () => void) => Promise<T>): Promise<T> {
    const release = () => {
      if (this.#run?.promise === promise) this.#run = undefined;
    };
    const promise = work(release);
    this.#run = { promise, at: Date.now() };
    promise.then(release, release);
    return promise;
  }
}
