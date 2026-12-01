/**
 * Site Globals Wrapper
 *
 * Opt-in helper that merges sections declared in the CMS `Site` block
 * (`site.theme + site.global + site.pageSections`) into every page's
 * `resolvedSections` array.
 *
 * Without this wrapper, only `site.seo` is consumed by `cmsRouteConfig` —
 * the rest of the Site block is dormant CMS data. Sites that declare
 * theme/analytics/wishlist/help-button blocks at the site level (rather
 * than per-page) can opt in here to have them rendered automatically.
 *
 * @example Site's `src/routes/$.tsx`:
 * ```ts
 * import { createFileRoute, notFound } from "@tanstack/react-router";
 * import { cmsRouteConfig, withSiteGlobals } from "@decocms/start/routes";
 *
 * export const Route = createFileRoute("/$")({
 *   ...withSiteGlobals(cmsRouteConfig({
 *     siteName: "Acme",
 *     defaultTitle: "Acme",
 *   })),
 *   component: ...,
 * });
 * ```
 */

import type { MatcherContext, ResolvedSection } from "@decocms/blocks/cms";
import {
  capAtNextDateBoundary,
  loadBlocks,
  onChange,
  resolvePageSections,
} from "@decocms/blocks/cms";
import {
  cacheBackground,
  createCacheStore,
  getCacheStorageContext,
} from "@decocms/blocks/sdk/cacheStorage";
import { joinInflight } from "@decocms/blocks/sdk/inflightTimeout";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * A raw site-block ref — the JSON object pulled from a `.deco/blocks/*.json`
 * file before block resolution. Always an object with at least
 * `__resolveType`; concrete props vary by block.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type SiteGlobalRef = Record<string, any>;

/** Loader output additions when site globals are merged into the page. */
export interface SiteGlobalsLoaderData {
  /**
   * Raw refs (before resolution) declared in `site.theme`, `site.global`, and
   * `site.pageSections`. Includes refs for sections that don't resolve into
   * the section tree (`SKIP_RESOLVE_TYPES`) — useful for sites that need to
   * read site-level data (analytics IDs, manifest config, etc.) outside the
   * normal section render path.
   *
   * Ordering: `theme`, then `global`, then `pageSections`.
   */
  rawRefs: SiteGlobalRef[];
}

interface SiteBlock {
  theme?: SiteGlobalRef;
  global?: SiteGlobalRef[];
  pageSections?: SiteGlobalRef[];
}

interface CacheEntry {
  resolvedSections: ResolvedSection[];
  rawRefs: SiteGlobalRef[];
  expiresAt: number;
}

// ---------------------------------------------------------------------------
// Globals resolution (cached, with onChange invalidation)
// ---------------------------------------------------------------------------

const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const cacheTtlMs = DEFAULT_CACHE_TTL_MS;

// Keyed by request path — site.global/site.pageSections can contain
// path-dependent matchers (pathname, multi(ETC Segment), date, etc.), so a
// single process-wide cache entry would leak one route's matched variant onto
// every other route (e.g. a /section-only alert winning on "/"). Caching a
// resolvedSections array per path preserves the original 5-minute SWR behavior
// while keeping each route's matcher evaluation correct.
const cache = createCacheStore<CacheEntry>("site-globals");
const inflight = new Map<string, Promise<CacheEntry>>();

onChange(() => {
  cache.clear();
  inflight.clear();
});

function readSiteBlock(): SiteBlock | null {
  const blocks = loadBlocks();
  // Block keys vary by site convention — try both common cases.
  const site = (blocks.site ?? blocks.Site) as SiteBlock | undefined;
  return site ?? null;
}

function gatherSectionRefs(site: SiteBlock): SiteGlobalRef[] {
  const refs: SiteGlobalRef[] = [];
  if (site.theme) refs.push(site.theme);
  if (Array.isArray(site.global)) refs.push(...site.global);
  if (Array.isArray(site.pageSections)) refs.push(...site.pageSections);
  return refs;
}

const EMPTY_ENTRY: CacheEntry = {
  resolvedSections: [],
  rawRefs: [],
  expiresAt: 0,
};

/**
 * Resolve `site.theme + site.global + site.pageSections` into a list of
 * `ResolvedSection`s, with in-flight dedup and 5-minute SWR caching.
 *
 * Cache is invalidated by `onChange()` from the CMS loader, so admin edits
 * and decofile reloads are reflected on the next request.
 *
 * Exposed as a util so sites can call it directly if they need globals
 * outside the route loader path (rare).
 */
export async function resolveSiteGlobals(matcherCtx?: MatcherContext): Promise<{
  resolvedSections: ResolvedSection[];
  rawRefs: SiteGlobalRef[];
}> {
  // Path/date/segment matchers inside site-global sections (e.g. a multivariate
  // `Alert` gated by a pathname matcher) must evaluate against the actual
  // request, and the result is cached per path so routes don't share variants.
  const cacheKey = cache.key(matcherCtx?.path ?? "");
  const now = Date.now();
  const cached = getCacheStorageContext()?.storage
    ? await cache.read(cacheKey)
    : cache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached;
  const inflightEntry = inflight.get(cacheKey);
  if (inflightEntry) {
    // Bounded by THIS request's timer: if the owner request was cancelled, its
    // I/O and timers died with it and the slot never settles (see joinInflight).
    return joinInflight(
      inflightEntry,
      () => {
        if (inflight.get(cacheKey) === inflightEntry) inflight.delete(cacheKey);
        return resolveSiteGlobals(matcherCtx);
      },
      undefined,
      `siteGlobals ${cacheKey}`,
    );
  }

  const site = readSiteBlock();
  if (!site) {
    // Cache the empty result so subsequent requests don't re-walk the
    // block registry. `onChange` invalidation still applies — if a Site
    // block appears later, the listener clears `cache` and we re-check.
    const empty = { ...EMPTY_ENTRY, expiresAt: Date.now() + cacheTtlMs };
    cache.set(cacheKey, empty, empty.expiresAt);
    return empty;
  }

  const rawRefs = gatherSectionRefs(site);
  if (rawRefs.length === 0) {
    const empty = { ...EMPTY_ENTRY, expiresAt: Date.now() + cacheTtlMs };
    cache.set(cacheKey, empty, empty.expiresAt);
    return empty;
  }

  // Cleanup lives in an outer `.finally` (always async) so it can compare by
  // identity: a stale owner must not evict a newer flight a joiner published.
  const p: Promise<CacheEntry> = (async () => {
    try {
      // The resolution evaluates the globals' matchers. A date matcher's answer
      // holds only until the next boundary after this instant: without the cap
      // a campaign alert scheduled for 23:59 kept the old variant up to
      // `cacheTtlMs` late (and the page cache then held that render). A
      // resolution straddling a boundary gets a past `expiresAt` and is not
      // stored (`cache.set` refuses it).
      const resolvedAt = Date.now();
      const resolvedSections = await resolvePageSections(rawRefs, matcherCtx);
      const entry: CacheEntry = {
        resolvedSections,
        rawRefs,
        expiresAt: capAtNextDateBoundary(Date.now() + cacheTtlMs, resolvedAt),
      };
      cache.set(cacheKey, entry, entry.expiresAt);
      return entry;
    } catch (err) {
      console.error("[site-globals] failed to resolve:", err);
      // Don't cache failures — let the next request retry.
      return { resolvedSections: [], rawRefs, expiresAt: 0 };
    }
  })().finally(() => {
    if (inflight.get(cacheKey) === p) inflight.delete(cacheKey);
  });

  // Keep the shared work alive past its owner request so joiners get it.
  cacheBackground(p);
  inflight.set(cacheKey, p);
  return p;
}

// ---------------------------------------------------------------------------
// Dedupe — collapse global/pageSection components that also exist on the page
// ---------------------------------------------------------------------------

/**
 * Filter `globals` to remove sections whose `component` already appears in
 * `existing` (page-level sections). Page sections take precedence — globals
 * that conflict are dropped.
 *
 * This collapses the common case where a section like `Session` is declared
 * both in `site.global` and in a page's section list, which would otherwise
 * render twice.
 */
export function dedupeGlobals(
  globals: ResolvedSection[],
  existing: ResolvedSection[],
): ResolvedSection[] {
  if (globals.length === 0) return [];
  const seenComponents = new Set<string>();
  for (const s of existing) {
    if (typeof s.component === "string") seenComponents.add(s.component);
  }
  const result: ResolvedSection[] = [];
  for (const s of globals) {
    if (typeof s.component === "string") {
      if (seenComponents.has(s.component)) continue;
      seenComponents.add(s.component); // also dedupe within globals (e.g. Session in both site.global AND site.pageSections)
    }
    result.push(s);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Public wrapper API (deprecated — kept for backward compat)
// ---------------------------------------------------------------------------

type AnyLoader = (...args: any[]) => Promise<any>;

/**
 * @deprecated Site globals are now resolved automatically inside the
 * `loadCmsPage` / `loadCmsHomePage` server functions. Wrapping
 * `cmsRouteConfig` is a no-op — the call is kept for backward compat so
 * existing sites don't need to change their `routes/$.tsx` immediately.
 *
 * Previously, this wrapper called `resolveSiteGlobals()` from the route
 * loader, which runs **client-side** on SPA navigations. On SPA, the vite
 * plugin replaces `blocks.gen.ts` with `{}` in the client bundle, so
 * `loadBlocks()` returned a stub and globals silently dropped — see #233.
 *
 * Moving resolution into the server function makes SSR (F5) and SPA
 * navigations both go through the same server-side path.
 */
export function withSiteGlobals<T extends { loader: AnyLoader }>(routeConfig: T): T {
  return routeConfig;
}

// ---------------------------------------------------------------------------
// Test-only resets (not exported in public types — used by withSiteGlobals.test.ts)
// ---------------------------------------------------------------------------

/** @internal */
export function __resetSiteGlobalsCache() {
  cache.clear();
  inflight.clear();
}
