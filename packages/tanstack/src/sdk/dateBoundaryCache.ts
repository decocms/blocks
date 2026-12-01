/**
 * Downstream caches (browser, Cloudflare CDN) that do not outlive a
 * date-matcher boundary.
 *
 * The worker stops serving an edge copy rendered before a boundary that has
 * since passed (`dateBoundaryCrossed`), but the BROWSER keeps its own copy for
 * the profile's `max-age`, then serves it again under `stale-while-revalidate`
 * (and, where supported, `stale-if-error`): `static` is 120 s + 1800 s. Someone
 * who loaded the page at 23:58 and reloads at 00:00 would still see the old
 * campaign. The same goes for a `CDN-Cache-Control` TTL.
 *
 * Every window is cut at the next boundary after the moment the CONTENT was
 * rendered (`contentAt`: the render start for a MISS, `X-Deco-Stored-At` for a
 * cached copy), not after the moment of the response: a render that straddled a
 * boundary, or a STALE-ERROR copy from before one, gets no window at all.
 */
import { nextDateBoundary } from "@decocms/blocks/cms";
import { type CacheProfileName, cacheHeaders } from "@decocms/blocks/sdk/cacheHeaders";

/** Seconds the content rendered at `contentAt` stays valid from `now` (`Infinity` = no boundary ahead). */
export function secondsUntilDateBoundary(
  contentAt: number,
  now: number = Date.now(),
  boundaries?: number[],
): number {
  const b = boundaries ? nextDateBoundary(contentAt, boundaries) : nextDateBoundary(contentAt);
  if (b === undefined) return Number.POSITIVE_INFINITY;
  return Math.max(0, Math.floor((b - now) / 1000));
}

/**
 * A public `Cache-Control` whose whole browser window (`max-age`, then
 * `stale-while-revalidate`, then `stale-if-error`) ends within `secsToBoundary`.
 * `null` when there is nothing to change (not public, no `max-age`, or the
 * window already fits).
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
  const sie = directive("stale-if-error");
  if (maxAge.i < 0) return null;
  const s = Math.max(0, Math.floor(secsToBoundary));
  if (maxAge.v + Math.max(swr.v, sie.v) <= s) return null;
  const newMaxAge = Math.min(maxAge.v, s);
  const rest = Math.max(0, s - newMaxAge);
  parts[maxAge.i] = `max-age=${newMaxAge}`;
  const drop: number[] = [];
  for (const [d, name] of [
    [swr, "stale-while-revalidate"],
    [sie, "stale-if-error"],
  ] as const) {
    if (d.i < 0) continue;
    const v = Math.min(d.v, rest);
    if (v > 0) parts[d.i] = `${name}=${v}`;
    else drop.push(d.i);
  }
  return parts.filter((_, i) => !drop.includes(i)).join(", ");
}

/** `cacheHeaders(profile)` with the browser window cut at the next boundary after `contentAt`. */
export function cacheHeadersUntilDateBoundary(
  profile: CacheProfileName,
  contentAt: number = Date.now(),
  now: number = Date.now(),
  boundaries?: number[],
): Record<string, string> {
  const headers = cacheHeaders(profile);
  const cc = headers["Cache-Control"];
  if (!cc) return headers;
  const secs = secondsUntilDateBoundary(contentAt, now, boundaries);
  if (secs === Number.POSITIVE_INFINITY) return headers;
  const clamped = clampCacheControl(cc, secs);
  return clamped === null ? headers : { ...headers, "Cache-Control": clamped };
}

/**
 * A `CDN-Cache-Control: public, max-age=<ttl>` value cut at the next boundary
 * after `contentAt`; `no-store` when the content is already past one.
 */
export function cdnCacheControlUntilDateBoundary(
  ttl: number,
  contentAt: number = Date.now(),
  now: number = Date.now(),
  boundaries?: number[],
): string {
  const secs = Math.min(ttl, secondsUntilDateBoundary(contentAt, now, boundaries));
  return secs > 0 ? `public, max-age=${secs}` : "no-store";
}
