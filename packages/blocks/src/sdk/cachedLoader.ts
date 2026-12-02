/**
 * Server-side loader caching with stale-while-revalidate + stale-if-error.
 *
 * Caches commerce loader results in memory and optional app-provided storage.
 * Supports:
 * - Single-flight dedup (identical concurrent requests share one fetch)
 * - SWR: serve stale immediately, refresh in background
 * - SIE: on origin error, fall back to stale entry within a configurable window
 *
 * Can be configured with explicit options or by passing a cache profile name
 * (e.g. "product") which derives timing from the unified profile system.
 */

import {
  recordCacheMetric,
  recordCacheSizeMetric,
  recordLoaderError,
  recordLoaderMetric,
  withTracing,
} from "../middleware/observability";
import { type CacheProfileName, loaderCacheOptions } from "./cacheHeaders";
import { cacheBackground, createCacheStore, getCacheStorageContext } from "./cacheStorage";
import { joinInflight, withInflightTimeout } from "./inflightTimeout";
import { RequestContext } from "./requestContext";

// Build-time constant injected by `decoVitePlugin()` (see @decocms/tanstack's
// vite plugin) — the same commit-SHA/deploy token the edge Cache API uses as
// its `__v` cache-key version. Declared here with a `typeof` guard so it's
// inert where the define is not applied (Node tests, non-plugin builds). Same
// pattern already used in `../cms/blockSource.ts`.
declare const __DECO_BUILD_HASH__: string | undefined;

// Include the build version even when called outside the TanStack worker. The
// request-scoped store additionally separates sites, content revisions and segments.
const BUILD =
  typeof __DECO_BUILD_HASH__ !== "undefined" && __DECO_BUILD_HASH__ ? __DECO_BUILD_HASH__ : "";

/**
 * `maxAge` above this (10 min) is almost always a mistake for a commerce loader:
 * upstream (catalog/price/stock) changes then take that long to propagate and a
 * redeploy is the only fast lever. Warned once per loader name.
 */
const LONG_MAXAGE_WARN = 600_000;
const warnedLongMaxAge = new Set<string>();

export type CachePolicy = "no-store" | "no-cache" | "stale-while-revalidate";

export interface CachedLoaderOptions {
  policy: CachePolicy;
  /** Max age in milliseconds before an entry is considered stale. Default: 60_000 (1 min). */
  maxAge?: number;
  /** How long to serve stale on origin error, in ms. Default: 0 (no error fallback). */
  staleIfError?: number;
  /** Maximum stale-while-revalidate window in ms. Default: 5 minutes. */
  staleWhileRevalidate?: number;
  /** Key function to generate a cache key from loader props. Default: JSON.stringify. */
  keyFn?: (props: unknown) => string;
  /**
   * Whether a resolved result is stored. Returning `false` hands the value to
   * the caller without writing it — e.g. an empty search that may just be the
   * index rebuilding, which would otherwise be served as "not found" for the
   * whole window. On a background SWR refresh the stale entry is kept. Use this
   * instead of throwing to skip the write: a throw is counted as a loader error.
   * Default: every resolved result is stored.
   */
  shouldCache?: (result: unknown) => boolean;
  /**
   * Opt this loader's results out of the per-build key. When set, entries are
   * keyed by `dataVersion` instead of the build hash and stored in the request's
   * data scope — which, with `DECO_DATA_CACHE_ON_DEPLOY=preserve`, excludes the
   * build hash and CMS revision, so results survive deploys and publishes
   * (props are still part of the key). Without preserve it behaves as before.
   *
   * Only for loaders whose result is a pure function of props + upstream data:
   * a CMS publish no longer invalidates these entries, so a loader that reads
   * decofile data outside its props would keep the old result until its TTL.
   * Bump the string whenever the result's shape/transform changes: a forgotten
   * bump serves the old shape to the new code until the entry expires. Purge
   * with `DECO_DATA_CACHE_PURGE` or `cache:data-version` in DECO_KV.
   */
  dataVersion?: string;
}

/**
 * The `@decocms/apps` loader/action module shape: a `default` loader plus the
 * optional `cache` / `cacheKey` exports Fresh loaders ship with.
 *
 *   export const cache = "stale-while-revalidate";
 *   export const cacheKey = (props, req) => `${new URL(req.url).pathname}...`;
 *
 * `cache` is the OPT-IN: absent (or `"no-store"`) means the loader runs on every
 * invocation, matching `@decocms/apps`' default. Any other value opts the loader
 * into single-flight dedup (concurrent identical calls in one render collapse to
 * one upstream call — the #339 N+1 fix). `cacheKey` computes the dedup identity
 * from `(props, req)`; returning `null` means "do not dedup, run fresh".
 *
 * `default` receives the Fresh-style `ctx` (AppContext) as its 3rd argument
 * when the caller has one (e.g. `/deco/invoke`). `ctx` never takes part in the
 * dedup key — same as deco, where the cache key is derived from props/req only.
 */
export interface LoaderModule<TProps = any, TResult = any> {
  default: (props: TProps, req?: Request, ctx?: any) => Promise<TResult>;
  cache?: CachePolicy | { maxAge: number };
  cacheKey?: (props: TProps, req?: Request) => string | null;
}

interface CacheEntry<T = unknown> {
  value: T;
  createdAt: number;
  refreshing: boolean;
  /** Estimated payload size in bytes (UTF-16 length of JSON.stringify). */
  estimatedBytes: number;
}

const DEFAULT_MAX_AGE = 60_000;

/**
 * Byte-cap for the in-memory loader cache. Default 32 MB — comfortably below
 * the Cloudflare Workers 128 MB isolate limit even when other caches (router,
 * VTEX fetch cache, V8 heap) are also resident.
 *
 * Override via env: `DECO_LOADER_CACHE_MAX_BYTES=67108864` (64 MB).
 *
 * Switched from entry-count to byte-based eviction because PLP payloads
 * (~0.5–2 MB each) blew past 128 MB at well under the previous 500-entry cap.
 */
const DEFAULT_MAX_CACHE_BYTES = 32 * 1024 * 1024;

function resolveMaxBytes(): number {
  const env = typeof globalThis.process !== "undefined" ? globalThis.process.env : undefined;
  const raw = env?.DECO_LOADER_CACHE_MAX_BYTES;
  if (!raw) return DEFAULT_MAX_CACHE_BYTES;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_CACHE_BYTES;
}

let maxCacheBytes = resolveMaxBytes();

/**
 * Override the loader cache byte cap at runtime.
 *
 * The `DECO_LOADER_CACHE_MAX_BYTES` env override above only lands when the
 * Worker's `compatibility_date` is new enough for `nodejs_compat` to populate
 * `process.env`. Verified in workerd: with `2024-09-23` it is empty both at
 * module scope and inside the handler; with `2025-06-01` it is populated. Sites
 * pinned to an older date — a common thing to do, since the date also gates
 * behaviour flags they may have tuned deliberately — had a documented knob that
 * silently did nothing.
 *
 * Call this from the site's `setup.ts`, before any loader is wrapped.
 *
 * Sizing note: the cap is per ISOLATE, not per site, and a Worker isolate has
 * 128 MB total, shared with the bundle, the V8 heap and the render working set.
 * Setting it at or near 128 MB does not give headroom — it removes the ceiling.
 */
export function setLoaderCacheMaxBytes(bytes: number): void {
  if (!Number.isFinite(bytes) || bytes <= 0) return;
  maxCacheBytes = bytes;
}

/** Current byte cap — exported for diagnostics and tests. */
export function getLoaderCacheMaxBytes(): number {
  return maxCacheBytes;
}

const cache = createCacheStore<CacheEntry>(
  "loaders",
  Infinity,
  Infinity,
  (entry) => entry.estimatedBytes,
  "loader",
);

// Bumped by clearLoaderCache(). A loader invocation captures this at entry and
// only writes its result back if the generation is unchanged when it settles —
// so a purge (e.g. POST /_cache/purge-loaders) that lands while a loader is
// in flight can't be silently undone by that in-flight loader repopulating a
// just-cleared entry with pre-purge data.
let cacheGeneration = 0;

// Floor each entry at 512 bytes so we never accumulate unbounded zero-cost
// entries when a loader legitimately returns `undefined` or an empty object
// — `JSON.stringify(undefined) === undefined` and the eviction loop would
// otherwise never reclaim them. JSON-length also under-counts V8's actual
// retention (structured objects retain 2–5× the JSON byte size); the 32 MB
// cap is conservative enough that this approximation is fine for an OOM
// safety net, but real RSS at the cap can land around 64–160 MB on
// object-heavy payloads.
const MIN_ENTRY_BYTES = 512;

function estimateBytes(value: unknown): number {
  try {
    // UTF-16 string length is an order-of-magnitude estimate of the bytes the
    // object retains in V8 (V8 keeps a structured representation, not JSON).
    // The absolute value is less important than the relative pressure signal.
    const len = JSON.stringify(value)?.length ?? 0;
    return Math.max(len, MIN_ENTRY_BYTES);
  } catch {
    // Circular refs / non-serializable values: fall back to a fixed budget so
    // the entry still counts against the cap.
    return 1024;
  }
}

/**
 * The single write path into the cache — both the cold-miss and the SWR
 * background-refresh callers route through here, which is why the size metric
 * is emitted at this chokepoint rather than at each call site.
 */
function setCacheEntry<T>(key: string, entry: CacheEntry<T>, name: string, retention: number) {
  recordCacheSizeMetric(entry.estimatedBytes, name);
  cache.set(key, entry, entry.createdAt + retention);
}

function deleteCacheEntry(key: string) {
  cache.delete(key);
}

function evictIfNeeded() {
  let cacheBytes = cache.estimatedBytes;
  if (cacheBytes <= maxCacheBytes) return;
  const oldest = [...cache.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt);
  for (const [key, entry] of oldest) {
    deleteCacheEntry(key);
    cacheBytes -= entry.estimatedBytes;
    if (cacheBytes <= maxCacheBytes) break;
  }
}

const inflightRequests = new Map<string, Promise<unknown>>();

/** Free a dedup slot only while it still holds `promise` — never a newer flight. */
function releaseSlot(map: Map<string, Promise<unknown>>, key: string, promise: Promise<unknown>) {
  if (map.get(key) === promise) map.delete(key);
}

/**
 * Start shared work: keep it alive past its own request and publish it in the
 * dedup map.
 *
 * On Workers a Promise's subrequests belong to the request that created it.
 * When that client disconnects the runtime cancels its pending I/O, the
 * Promise never settles, and every caller that joined it would wait forever.
 * `cacheBackground` registers it with the owner's `ctx.waitUntil`, so the
 * owner's invocation stays alive until the work settles and the joiners get
 * the answer. Inert outside the worker entry (no `waitUntil` bound).
 */
function publishInflight<T>(
  map: Map<string, Promise<unknown>>,
  key: string,
  promise: Promise<T>,
): Promise<T> {
  cacheBackground(promise);
  map.set(key, promise);
  return promise;
}

function resolveOptions(
  optionsOrProfile: CachedLoaderOptions | CacheProfileName,
): CachedLoaderOptions {
  if (typeof optionsOrProfile === "string") {
    return loaderCacheOptions(optionsOrProfile);
  }
  return optionsOrProfile;
}

/**
 * Wraps a loader function with server-side caching, single-flight dedup,
 * and stale-if-error resilience.
 *
 * Accepts either explicit options or a cache profile name:
 *
 * @example
 * ```ts
 * // Profile-driven (recommended):
 * const cachedPDP = createCachedLoader("vtex/productDetailsPage", pdpLoader, "product");
 *
 * // Explicit options (when loader needs different timing than its profile):
 * const cachedSuggestions = createCachedLoader("vtex/suggestions", suggestionsLoader, {
 *   policy: "stale-while-revalidate",
 *   maxAge: 120_000,
 *   staleIfError: 300_000,
 * });
 * ```
 */
export function createCachedLoader<TProps, TResult>(
  name: string,
  loaderFn: (props: TProps) => Promise<TResult>,
  optionsOrProfile: CachedLoaderOptions | CacheProfileName,
): (props: TProps) => Promise<TResult> {
  const resolved = resolveOptions(optionsOrProfile);
  const {
    policy,
    maxAge = DEFAULT_MAX_AGE,
    staleIfError = 0,
    staleWhileRevalidate = 300_000,
    keyFn = JSON.stringify,
    shouldCache,
    dataVersion,
  } = resolved;
  const keyVersion = dataVersion === undefined ? BUILD : `data:${dataVersion}`;

  const env = typeof globalThis.process !== "undefined" ? globalThis.process.env : undefined;
  const isDev = env?.DECO_CACHE_DISABLE === "true" || env?.NODE_ENV === "development";

  if (policy !== "no-store" && maxAge > LONG_MAXAGE_WARN && !warnedLongMaxAge.has(name)) {
    warnedLongMaxAge.add(name);
    console.warn(
      `[cachedLoader] ${name}: maxAge=${Math.round(maxAge / 1000)}s is very long — ` +
        `upstream changes take that long to propagate. Prefer a short window and use ` +
        `short TTLs for shared storage; the purge-loaders endpoint clears memory only.`,
    );
  }

  if (policy === "no-store") return loaderFn;

  const cachedFn = async (props: TProps): Promise<TResult> => {
    const cacheKey = cache.key(
      `${keyVersion}::${name}::${keyFn(props)}`,
      dataVersion === undefined ? "loader" : "data",
    );
    // Joining another caller's flight is bounded by a timer of THIS caller's
    // request (see `joinInflight`): if the owner's request was cancelled and
    // its Promise will never settle, evict the dead slot and run again.
    const join = (shared: Promise<unknown>): Promise<TResult> =>
      joinInflight(
        shared as Promise<TResult>,
        () => {
          releaseSlot(inflightRequests, cacheKey, shared);
          return cachedFn(props);
        },
        undefined,
        `cachedLoader ${cacheKey}`,
      );
    const retention =
      maxAge +
      Math.max(staleIfError, policy === "stale-while-revalidate" ? staleWhileRevalidate : 0);
    // Snapshot the cache generation; a purge during this invocation bumps it,
    // and the deferred writes below skip repopulating a just-cleared entry.
    const gen = cacheGeneration;

    const inflight = inflightRequests.get(cacheKey);
    if (inflight) {
      // Treat in-flight dedup as a cache hit — avoided the origin call.
      recordCacheMetric(true, name, undefined, "cachedLoader");
      const start = performance.now();
      return join(inflight).then((r) => {
        recordLoaderMetric(name, performance.now() - start, "HIT");
        return r as TResult;
      });
    }

    if (isDev) {
      // Dev mode: no caching, but still useful to count attempts.
      recordCacheMetric(false, name, undefined, "cachedLoader");
      const devStart = performance.now();
      const promise = withInflightTimeout(
        withTracing("deco.cachedLoader", () => loaderFn(props), {
          "deco.loader": name,
          "deco.cache.policy": "no-cache-dev",
        }),
        `cachedLoader:dev ${cacheKey}`,
      )
        .then((r) => {
          recordLoaderMetric(name, performance.now() - devStart, "BYPASS");
          return r;
        })
        .catch((err) => {
          recordLoaderMetric(name, performance.now() - devStart, "BYPASS");
          recordLoaderError(name);
          throw err;
        })
        .finally(() => releaseSlot(inflightRequests, cacheKey, promise));
      return publishInflight(inflightRequests, cacheKey, promise);
    }

    let entry = cache.get(cacheKey) as CacheEntry<TResult> | undefined;
    if (!entry && getCacheStorageContext()?.storage) {
      entry = (await cache.read(cacheKey)) as CacheEntry<TResult> | undefined;
      evictIfNeeded();
    }
    // Another caller may have started the origin fetch while storage was being read.
    const pending = inflightRequests.get(cacheKey);
    if (pending) return join(pending);
    const now = Date.now();
    const isStale = entry ? now - entry.createdAt > maxAge : true;

    if (policy === "no-cache") {
      if (entry && !isStale) {
        recordCacheMetric(true, name, "HIT", "cachedLoader");
        recordLoaderMetric(name, 0, "HIT");
        return entry.value;
      }
    }

    if (policy === "stale-while-revalidate") {
      if (entry && !isStale) {
        recordCacheMetric(true, name, "HIT", "cachedLoader");
        recordLoaderMetric(name, 0, "HIT");
        return entry.value;
      }

      if (
        entry &&
        isStale &&
        now - entry.createdAt <= maxAge + staleWhileRevalidate &&
        !entry.refreshing
      ) {
        // Stale-while-revalidate hit: serve stale, refresh in background.
        recordCacheMetric(true, name, "STALE-HIT", "cachedLoader");
        recordLoaderMetric(name, 0, "STALE-HIT");
        entry.refreshing = true;
        cacheBackground(
          Promise.resolve()
            .then(() => loaderFn(props))
            .then((result) => {
              // Skip the write if a purge cleared the cache mid-refresh — otherwise
              // we'd re-insert pre-purge data the purge was meant to drop.
              if (gen !== cacheGeneration) return;
              // Uncacheable result: keep serving the stale entry, retry on the next hit.
              if (shouldCache && !shouldCache(result)) {
                entry.refreshing = false;
                return;
              }
              setCacheEntry(
                cacheKey,
                {
                  value: result,
                  createdAt: Date.now(),
                  refreshing: false,
                  estimatedBytes: estimateBytes(result),
                },
                name,
                retention,
              );
              evictIfNeeded();
            })
            .catch(() => {
              // Background refresh failed — entry stays stale.
              // If past the SIE window, evict so we don't serve indefinitely stale data.
              entry.refreshing = false;
              if (staleIfError > 0 && now - entry.createdAt > maxAge + staleIfError) {
                deleteCacheEntry(cacheKey);
              }
            }),
        );
        return entry.value;
      }

      if (entry && now - entry.createdAt <= maxAge + staleWhileRevalidate) {
        // A background refresh is already running in this isolate.
        recordCacheMetric(true, name, "STALE-HIT", "cachedLoader");
        recordLoaderMetric(name, 0, "STALE-HIT");
        return entry.value;
      }
    }

    // Cache miss — emit metric, then run loader inside a span so individual
    // slow loaders are visible in traces.
    recordCacheMetric(false, name, "MISS", "cachedLoader");
    const loaderStart = performance.now();
    const promise = withInflightTimeout(
      withTracing("deco.cachedLoader", () => loaderFn(props), {
        "deco.loader": name,
        "deco.cache.policy": policy,
      }),
      `cachedLoader ${cacheKey}`,
    )
      .then((result) => {
        recordLoaderMetric(name, performance.now() - loaderStart, "MISS");
        // Skip caching if a purge landed while this loader was in flight — still
        // return the fresh value to the caller, just don't persist a raced entry.
        // Same for a result the caller marked uncacheable.
        if (gen === cacheGeneration && (!shouldCache || shouldCache(result))) {
          setCacheEntry(
            cacheKey,
            {
              value: result,
              createdAt: Date.now(),
              refreshing: false,
              estimatedBytes: estimateBytes(result),
            },
            name,
            retention,
          );
          evictIfNeeded();
        }
        return result;
      })
      .catch((err) => {
        // SIE fallback: if we have a stale entry within the error window, return it
        if (staleIfError > 0 && entry) {
          const age = Date.now() - entry.createdAt;
          if (age < maxAge + staleIfError) {
            console.warn(
              `[cachedLoader] ${name}: origin error, serving stale entry (age=${Math.round(age / 1000)}s, sie=${Math.round(staleIfError / 1000)}s)`,
            );
            recordLoaderMetric(name, performance.now() - loaderStart, "STALE-ERROR");
            return entry.value;
          }
        }
        recordLoaderMetric(name, performance.now() - loaderStart, "MISS");
        recordLoaderError(name);
        throw err;
      })
      .finally(() => releaseSlot(inflightRequests, cacheKey, promise));

    return publishInflight(inflightRequests, cacheKey, promise);
  };
  return cachedFn;
}

// ---------------------------------------------------------------------------
// Module loader dedup (the `@decocms/apps` cache/cacheKey convention)
//
// Distinct from `createCachedLoader` above (VTEX's byte-capped SWR cache): the
// module path is DEDUP-ONLY. A loader that opts in via `export const cache`
// gets single-flight — concurrent identical invocations in one render (N
// sections referencing the same loader) share one upstream call — but nothing
// is retained past settlement, so there is zero cross-request staleness. This
// is the deliberately-conservative fix for the #339 N+1 (2–3× product GraphQL
// per PDP render) without the SWR machinery's stale-serving semantics.
// ---------------------------------------------------------------------------

const moduleInflight = new Map<string, Promise<unknown>>();

/**
 * Wrap an `@decocms/apps`-shaped loader module so its `cache`/`cacheKey` exports
 * drive single-flight dedup. Loaders without a `cache` export (or `"no-store"`)
 * are returned unwrapped — they run on every call, matching apps' default.
 *
 * The dedup key is `${name}::${cacheKey(props, req)}`; `req` comes from the
 * caller or, on the CMS-resolution path (which passes only props), from
 * `RequestContext.current` — both execute inside the same AsyncLocalStorage
 * scope. `cacheKey` returning `null`, or `req` being unavailable when `cacheKey`
 * needs it, falls back to running fresh / keying on `JSON.stringify(props)`.
 * An optional `ctx` is forwarded untouched to `mod.default` and is NOT part of
 * the key: joiners of an in-flight call share the owner's result.
 */
export function createCachedLoaderFromModule<TProps, TResult>(
  name: string,
  mod: LoaderModule<TProps, TResult>,
): (props: TProps, req?: Request, ctx?: any) => Promise<TResult> {
  const policy: CachePolicy =
    typeof mod.cache === "string"
      ? mod.cache
      : mod.cache && typeof mod.cache === "object"
        ? "stale-while-revalidate"
        : "no-store";

  // Only `stale-while-revalidate` (or `{ maxAge }`) opts into dedup — matching
  // `@decocms/apps`/deco, where `no-store` (the default) and `no-cache` both
  // bypass single-flight and run on every call. Return unwrapped otherwise.
  if (policy !== "stale-while-revalidate") return mod.default;

  const cacheKeyFn = mod.cacheKey;

  const dedupedFn = (props: TProps, req?: Request, ctx?: any): Promise<TResult> => {
    const request = req ?? RequestContext.current?.request ?? undefined;

    let keyPart: string | null;
    if (cacheKeyFn) {
      // A cacheKey that dereferences `req` (e.g. `new URL(req.url)`) would throw
      // when the request is unavailable — fall back to props-hash dedup instead.
      keyPart = request ? cacheKeyFn(props, request) : JSON.stringify(props);
    } else {
      keyPart = JSON.stringify(props);
    }

    // Explicit null → the loader declared this call uncacheable: run fresh.
    if (keyPart === null) return mod.default(props, req, ctx);

    const key = cache.key(`${BUILD}::${name}::${keyPart}`);
    const existing = moduleInflight.get(key) as Promise<TResult> | undefined;
    if (existing) {
      // Bounded by this caller's own timer: a flight whose owner request was
      // cancelled never settles — evict it and run again (see `joinInflight`).
      return joinInflight(
        existing,
        () => {
          releaseSlot(moduleInflight, key, existing);
          return dedupedFn(props, req, ctx);
        },
        undefined,
        `dedupLoader ${key}`,
      );
    }

    const promise: Promise<TResult> = Promise.resolve(mod.default(props, req, ctx)).finally(() => {
      releaseSlot(moduleInflight, key, promise);
    });
    return publishInflight(moduleInflight, key, promise);
  };
  return dedupedFn;
}

/**
 * Registry entry factory for generated loader maps (`.deco/loaders.gen.ts`).
 * Lazily imports the loader module on first call, then delegates to a memoized
 * `createCachedLoaderFromModule` wrapper so `cache`/`cacheKey` exports take
 * effect. Keeps generated code a one-liner while the dedup logic stays here,
 * unit-tested, in the framework.
 */
export function createLoaderEntry<TProps = any, TResult = any>(
  name: string,
  importFn: () => Promise<LoaderModule<TProps, TResult>>,
): (props: TProps, req?: Request, ctx?: any) => Promise<TResult> {
  // Memoize the import+build PROMISE (not the resolved wrapper) so concurrent
  // first-calls — exactly the N-sections-per-render case — share one import
  // instead of racing into N. Reset on failure so a transient import error can
  // retry rather than poisoning the entry forever.
  let wrappedPromise:
    | Promise<(props: TProps, req?: Request, ctx?: any) => Promise<TResult>>
    | undefined;
  return (props: TProps, req?: Request, ctx?: any): Promise<TResult> => {
    if (!wrappedPromise) {
      wrappedPromise = importFn()
        .then((mod) => createCachedLoaderFromModule(name, mod))
        .catch((err) => {
          wrappedPromise = undefined;
          throw err;
        });
    }
    return wrappedPromise.then((wrapped) => wrapped(props, req, ctx));
  };
}

/**
 * Clear all cached entries in THIS isolate. Used both by decofile hot-reload
 * (`@decocms/blocks-admin`) and by the `POST /_cache/purge-loaders` route — an
 * memory eviction hook. Shared storage entries expire by TTL and may hydrate
 * memory again. Deployment/content scopes prevent reuse across versions. Bumps the cache
 * generation so any loader in flight at purge time won't repopulate a cleared
 * entry with pre-purge data.
 */
export function clearLoaderCache() {
  cache.clear();
  inflightRequests.clear();
  moduleInflight.clear();
  cacheGeneration++;
}

/** Get cache stats for diagnostics. */
export function getLoaderCacheStats() {
  return {
    entries: cache.size,
    inflight: inflightRequests.size,
    estimatedBytes: cache.estimatedBytes,
    maxBytes: maxCacheBytes,
  };
}
