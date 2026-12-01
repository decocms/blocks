/**
 * Date-matcher boundaries of the decofile.
 *
 * Every `website/matchers/date.ts` rule has a `start` and/or `end`; each of
 * those instants is a boundary after which the same request can resolve to a
 * different variant. Caches that hold matcher OUTPUT (the resolved site
 * globals, resolved layout sections, layout loader output, the edge HTML) are
 * otherwise timed from when the entry was written, so a campaign scheduled for
 * 23:59 keeps showing the old variant for the rest of the TTL — measured on a
 * production store: a site-global tip bar flipped 16 min late on desktop
 * (5 min site-globals cache + 900 s of edge freshness on the home page).
 *
 * These helpers let each cache stop at the next boundary instead:
 * - {@link capAtNextDateBoundary} — clamp an `expiresAt` so the entry dies
 *   right after the next boundary;
 * - {@link dateBoundaryCrossed} — was a cached copy rendered before a boundary
 *   that has since passed (serve it and you serve the old variant);
 * - {@link nextDateBoundary} — when the current state stops being valid.
 *
 * The boundary set is the whole decofile, not just the blocks a given entry
 * depends on: walking references per entry costs more than the handful of
 * extra expiries a day this causes (a real store: 66 distinct boundaries,
 * 1–4 per day). Computed once per decofile object (WeakMap, like the page
 * index) — ~25 ms warm / ~120 ms cold on an 18 MB decofile.
 *
 * Two date matchers ship: `matchers/builtins.ts` is strict (`now > start`,
 * `now < end`) and the fallback in `cms/resolve.ts` is inclusive (`now >= start`,
 * `now <= end`), so at exactly `b` the variant depends on which one the site
 * registered. Everything here treats `b` itself as ambiguous: an entry computed
 * before `b` is gone by `b - 1`, and a copy rendered at or before `b` counts as
 * crossed once `now` reaches `b`.
 */
import { loadPublishedBlocks } from "./loader";

export const DATE_MATCHER_KEY = "website/matchers/date.ts";

/** Guard only: a decofile is JSON (acyclic). */
const MAX_DEPTH = 64;

function walk(node: unknown, out: Set<number>, depth: number): void {
  if (node === null || typeof node !== "object" || depth > MAX_DEPTH) return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) walk(node[i], out, depth + 1);
    return;
  }
  const obj = node as Record<string, unknown>;
  if (obj.__resolveType === DATE_MATCHER_KEY) {
    for (const key of ["start", "end"]) {
      const v = obj[key];
      if (typeof v !== "string" || v === "") continue;
      const ms = Date.parse(v);
      if (Number.isFinite(ms)) out.add(ms);
    }
  }
  for (const key in obj) {
    const v = obj[key];
    if (v !== null && typeof v === "object") walk(v, out, depth + 1);
  }
}

/** Every `start`/`end` (ms) of a date matcher anywhere in `value`, sorted, unique. */
export function collectDateBoundaries(value: unknown): number[] {
  const out = new Set<number>();
  walk(value, out, 0);
  return [...out].sort((a, b) => a - b);
}

// globalThis-backed, like the loader's page index: split server-function
// module instances must share one memo.
const G = globalThis as any;
if (!G.__deco) G.__deco = {};
if (!G.__deco.dateBoundaryCache) G.__deco.dateBoundaryCache = new WeakMap();
const boundaryCache: WeakMap<object, number[]> = G.__deco.dateBoundaryCache;
// `setBlocks` drops the entry of an object it is handed again (mutated in
// place), the same way it does for the page index.

/**
 * Boundaries of the published decofile, memoized per decofile object. Request
 * overlays (draft, admin preview) are left out on purpose: they rebuild the
 * decofile object on every `loadBlocks()` call, so a memo keyed on it would walk
 * the whole decofile per call, and their renders never reach a shared cache.
 */
export function decofileDateBoundaries(
  blocks: Record<string, unknown> = loadPublishedBlocks(),
): number[] {
  if (!blocks || typeof blocks !== "object") return [];
  let boundaries = boundaryCache.get(blocks);
  if (!boundaries) {
    boundaries = collectDateBoundaries(blocks);
    boundaryCache.set(blocks, boundaries);
  }
  return boundaries;
}

/** Index of the first boundary `>= at` (`boundaries.length` if none). */
function firstAtOrAfter(boundaries: number[], at: number): number {
  let lo = 0;
  let hi = boundaries.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (boundaries[mid] < at) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The first boundary at or after `at`: the variant observed at `at` may change
 * AT that instant. `undefined` = never changes.
 */
export function nextDateBoundary(
  at: number,
  boundaries: number[] = decofileDateBoundaries(),
): number | undefined {
  return boundaries[firstAtOrAfter(boundaries, at)];
}

/**
 * Whether a boundary has been reached since `since` (when a copy was
 * rendered): some `b` with `since <= b <= now`. Such a copy may show a variant
 * that is no longer live, so it must not be served as fresh or stale.
 */
export function dateBoundaryCrossed(
  since: number,
  now: number,
  boundaries: number[] = decofileDateBoundaries(),
): boolean {
  const b = nextDateBoundary(since, boundaries);
  return b !== undefined && b <= now;
}

/**
 * Clamp a cache entry's `expiresAt` so the entry, computed at `now`, is gone
 * BEFORE the next boundary. Pass the time resolution STARTED as `now`: a
 * resolution that straddles a boundary then gets an `expiresAt` already in the
 * past, and cache stores refuse those.
 */
export function capAtNextDateBoundary(
  expiresAt: number,
  now: number,
  boundaries: number[] = decofileDateBoundaries(),
): number {
  const b = nextDateBoundary(now, boundaries);
  return b === undefined ? expiresAt : Math.min(expiresAt, b - 1);
}
