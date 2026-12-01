/**
 * Browser cache that does not outlive a date-matcher boundary.
 *
 * The worker stops serving an edge copy rendered before a boundary that has
 * since passed (`dateBoundaryCrossed`), but the BROWSER keeps its own copy for
 * the profile's `max-age` and then serves it once more under
 * `stale-while-revalidate` (`static`: 120 s + 1800 s). Someone who loaded the
 * page at 23:58 and reloads at 00:00 would still see the old campaign. Near a
 * boundary both directives are cut to end at it; far from one the profile's
 * header goes out unchanged.
 */
import { nextDateBoundary } from "@decocms/blocks/cms";
import { type CacheProfileName, cacheHeaders } from "@decocms/blocks/sdk/cacheHeaders";

/**
 * A public `Cache-Control` with `max-age` / `stale-while-revalidate` cut so the
 * browser's fresh + stale window ends within `secsToBoundary`. `null` when there
 * is nothing to change (not public, no `max-age`, or the window already fits).
 */
export function clampCacheControl(cacheControl: string, secsToBoundary: number): string | null {
  const parts = cacheControl
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const lower = parts.map((p) => p.toLowerCase());
  if (!lower.includes("public")) return null;
  const directive = (name: string) => {
    const i = lower.findIndex((p) => p.startsWith(`${name}=`));
    if (i < 0) return { i, v: 0 };
    const v = Number(lower[i].slice(name.length + 1));
    return { i, v: Number.isFinite(v) && v > 0 ? v : 0 };
  };
  const maxAge = directive("max-age");
  const swr = directive("stale-while-revalidate");
  if (maxAge.i < 0) return null;
  const s = Math.max(0, Math.floor(secsToBoundary));
  if (maxAge.v + swr.v <= s) return null;
  const newMaxAge = Math.min(maxAge.v, s);
  const newSwr = Math.min(swr.v, Math.max(0, s - newMaxAge));
  parts[maxAge.i] = `max-age=${newMaxAge}`;
  if (swr.i >= 0) {
    if (newSwr > 0) parts[swr.i] = `stale-while-revalidate=${newSwr}`;
    else parts.splice(swr.i, 1);
  }
  return parts.join(", ");
}

/** `cacheHeaders(profile)` with the browser window cut at the next date-matcher boundary. */
export function cacheHeadersUntilDateBoundary(
  profile: CacheProfileName,
  now: number = Date.now(),
  boundaries?: number[],
): Record<string, string> {
  const headers = cacheHeaders(profile);
  const cc = headers["Cache-Control"];
  if (!cc) return headers;
  const next = boundaries ? nextDateBoundary(now, boundaries) : nextDateBoundary(now);
  if (next === undefined) return headers;
  const clamped = clampCacheControl(cc, (next - now) / 1000);
  return clamped === null ? headers : { ...headers, "Cache-Control": clamped };
}
