/**
 * The page a request rendered, for the request metric's `deco.page`: when
 * `matchRoute` finds a CMS page it tells the listener a binding registered
 * (`@decocms/nextjs/instrumentation` keeps it on the request's span). A
 * `Symbol.for` global so a second copy of the module still reaches it. No
 * listener: nothing happens.
 */
const LISTENER = Symbol.for("decocms.blocks.pageMatched");

type Listener = (page: string) => void;

/** Registers the one listener (replacing any) or clears it with `undefined`. */
export function onPageMatched(listener: Listener | undefined): void {
  (globalThis as Record<symbol, Listener | undefined>)[LISTENER] = listener;
}

/** Called by `matchRoute` on a match; never throws. */
export function pageMatched(page: unknown): void {
  try {
    const listener = (globalThis as Record<symbol, Listener | undefined>)[LISTENER];
    if (listener !== undefined && typeof page === "string" && page !== "") listener(page);
  } catch {
    // A metric never breaks a route lookup.
  }
}
