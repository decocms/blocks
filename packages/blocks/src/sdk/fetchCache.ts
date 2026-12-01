/**
 * Shared SWR fetch cache for commerce API responses.
 *
 * Provides in-flight deduplication + stale-while-revalidate + stale-if-error
 * for server-side GET requests, keyed by full URL string. Ported from the
 * VTEX app's `fetchCache.ts` (itself inspired by deco-cx/deco
 * `runtime/fetch/fetchCache.ts`) and generalized so every commerce app
 * (VTEX, Magento, Shopify, ...) shares ONE implementation instead of each
 * rolling its own uninstrumented copy.
 *
 * **Why this lives in `@decocms/blocks/sdk` (the chokepoint):** cache hit/miss
 * telemetry only becomes automatic when a single shared util emits it. Each
 * cache instance calls {@link recordCacheMetric} with `layer: "swr"` on every
 * decision branch, so any app that routes upstream GETs through
 * {@link createFetchCache} lands hit/miss/stale in ClickHouse for free — no
 * per-app wiring. The metric is a no-op when no meter is configured (dev,
 * tests), so there is zero cost off the instrumented path.
 *
 * **Provider isolation:** every {@link createFetchCache} call owns its own
 * bounded memory tier and in-flight Map. Shared storage keys include the
 * provider name, so VTEX / Magento / Shopify entries never collide. The `provider` string rides on the `provider` metric label so
 * dashboards can slice hit ratio per backend.
 *
 * Note on why the SWR cache — not `createInstrumentedFetch` — must emit the
 * hit/miss counter: on a HIT the cache returns BEFORE invoking `doFetch`, so
 * the instrumented fetch (and its `http.client.request.duration` histogram)
 * never runs. Hit ratio can only be measured here.
 */

import { type CacheDecision, recordCacheMetric } from "../middleware/observability";
import { cacheBackground, createCacheStore, getCacheStorageContext } from "./cacheStorage";
import { joinInflight } from "./inflightTimeout";

/** Fresh-TTL (ms) by HTTP status class. See {@link FetchCacheConfig}. */
export interface FreshTtlByStatus {
  /** 2xx — how long a success body stays fresh. */
  success: number;
  /** 404 — how long a not-found stays fresh (kept short on purpose). */
  notFound: number;
  /** 5xx — a server error is never treated as a good cache hit (use 0). */
  serverError: number;
}

export interface FetchCacheConfig {
  /**
   * Backend name — `vtex` / `magento` / `shopify` / ... Emitted as
   * `deco.cache.profile` on the `deco.cache.requests` metric so dashboards can
   * break down SWR hit ratio per provider. Also namespaces the instance's
   * in-memory Maps (each instance is already isolated, but this keeps the
   * telemetry label meaningful).
   */
  provider: string;
  /** Max distinct cache keys kept in memory; oldest `createdAt` evicted first. */
  maxEntries: number;
  /** Fresh-TTL (ms) by status class. */
  freshTtlMs: FreshTtlByStatus;
  /**
   * Stale-if-error window (ms): how long PAST the freshness TTL a last-good 2xx
   * entry may still be served while the origin is failing. Set to 0 to disable
   * stale serving.
   */
  staleIfErrorMs: number;
  /**
   * Stale-while-revalidate window (ms): how long PAST the freshness TTL a
   * last-good entry is served at once while a background refresh runs. Past it,
   * and up to the stale-if-error window, the entry is no longer served on a
   * healthy origin: the request fetches in the foreground and falls back to the
   * last-good entry only when that fetch fails.
   *
   * Kept apart from `staleIfErrorMs` on purpose. With one window for both, a
   * key nobody read for hours was answered from an entry up to
   * `staleIfErrorMs` old (24 h for VTEX) on its first read, and every layer
   * above stored that answer as new — a promotion that ended at midnight kept
   * its price on the storefront in the morning.
   *
   * Defaults to `freshTtlMs.success`; never longer than `staleIfErrorMs`.
   */
  staleWhileRevalidateMs?: number;
  /**
   * Inflight-slot backstop timeout (ms). Bounds how long a single hung
   * `fetch()` can hold a dedup entry alive. MUST stay ABOVE any per-call
   * timeout the underlying fetch owns — this is a last-resort leak backstop,
   * not the primary timeout.
   */
  inflightBackstopMs: number;
}

interface CacheEntry {
  body: unknown;
  status: number;
  createdAt: number;
  refreshing: boolean;
}

export interface FetchCacheOptions {
  /** Custom fresh TTL in ms. If provided, overrides status-based TTL. */
  ttl?: number;
  /**
   * Stale-if-error window in ms for this call. Defaults to the instance's
   * {@link FetchCacheConfig.staleIfErrorMs}. Set to 0 to disable stale serving.
   */
  sieMs?: number;
  /**
   * Stale-while-revalidate window in ms for this call. Defaults to the
   * instance's {@link FetchCacheConfig.staleWhileRevalidateMs}; never longer
   * than the call's stale-if-error window.
   */
  swrMs?: number;
}

export interface FetchCache {
  /**
   * Wrap a GET fetch call with SWR caching + in-flight dedup. Returns the
   * parsed JSON body, or `null` for cacheable non-2xx responses (e.g. 404).
   * 5xx responses throw so the caller can handle them explicitly.
   */
  fetchWithCache<T>(
    cacheKey: string,
    doFetch: () => Promise<Response>,
    opts?: FetchCacheOptions,
  ): Promise<T | null>;
  /** Drop all entries + inflight slots (mainly for tests). */
  clear(): void;
  /** Diagnostics: current entry / inflight counts. */
  getStats(): { entries: number; inflight: number };
}

/**
 * Race a Promise against a timeout so callers' `.finally()` always runs.
 * Critical for evicting the inflight Map entry when a `fetch()` hangs —
 * without this, a never-settling Promise leaks the Map slot forever and every
 * subsequent request for the same key joins the zombie Promise.
 */
function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
  });
  return Promise.race([work, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

/**
 * Create an isolated SWR fetch cache instance for one provider.
 *
 * @example
 * const cache = createFetchCache({ provider: "vtex", ...VTEX_KNOBS });
 * const body = await cache.fetchWithCache(url, () => fetch(url));
 */
export function createFetchCache(config: FetchCacheConfig): FetchCache {
  const { provider, maxEntries, freshTtlMs, staleIfErrorMs, inflightBackstopMs } = config;
  const staleWhileRevalidateMs = config.staleWhileRevalidateMs ?? freshTtlMs.success;

  const store = createCacheStore<CacheEntry>(
    `fetch:${provider}`,
    maxEntries,
    undefined,
    undefined,
    "data",
  );
  const inflight = new Map<string, Promise<CacheEntry>>();

  function freshTtlForStatus(status: number): number {
    if (status >= 200 && status < 300) return freshTtlMs.success;
    if (status === 404) return freshTtlMs.notFound;
    if (status >= 500) return freshTtlMs.serverError;
    return 0;
  }

  // Single attempt on purpose — the underlying fetch (resilience layer) owns
  // retries/backoff/breaker. Retrying here would multiply upstream calls and
  // re-enter the breaker too fast.
  async function executeFetch(url: string, doFetch: () => Promise<Response>): Promise<CacheEntry> {
    const response = await doFetch();
    if (response.status >= 500) {
      throw new Error(`fetchWithCache: ${response.status} ${response.statusText} — ${url}`);
    }
    const body = response.ok ? await response.json() : null;
    return { body, status: response.status, createdAt: Date.now(), refreshing: false };
  }

  function emit(decision: CacheDecision) {
    // `hit` is true for every branch that avoids a foreground upstream fetch
    // (fresh, dedup-join, stale-serve); MISS is the only non-hit. The backend
    // rides on the dedicated `provider` label (NOT `profile`, which the edge
    // layer reserves for page-type) so dashboards don't blend the two.
    recordCacheMetric(decision !== "MISS", undefined, decision, "swr", provider);
  }

  async function fetchWithCache<T>(
    cacheKey: string,
    doFetch: () => Promise<Response>,
    opts?: FetchCacheOptions,
  ): Promise<T | null> {
    const inputKey = cacheKey;
    cacheKey = store.key(cacheKey);
    const entry = getCacheStorageContext()?.storage
      ? await store.read(cacheKey)
      : store.get(cacheKey);
    const now = Date.now();
    let lastGood: CacheEntry | undefined;

    if (entry) {
      const maxAge = opts?.ttl ?? freshTtlForStatus(entry.status);
      const age = now - entry.createdAt;
      const isStale = age > maxAge;

      if (!isStale) {
        emit("HIT");
        return Promise.resolve(entry.body as T | null);
      }

      const sieMs = opts?.sieMs ?? staleIfErrorMs;
      const swrMs = Math.min(opts?.swrMs ?? staleWhileRevalidateMs, sieMs);

      if (age <= maxAge + swrMs) {
        if (!entry.refreshing && !inflight.has(cacheKey)) {
          entry.refreshing = true;
          // Background refresh: no retry — stale data is already being served.
          // Registered in `inflight` like a foreground fetch: a request that
          // crosses the SWR window while it runs joins it instead of starting
          // a second fetch, whose answer the slower background one could then
          // overwrite with older data stamped as fresh.
          const refresh: Promise<CacheEntry> = withTimeout(
            executeFetch(cacheKey, doFetch),
            inflightBackstopMs,
            `fetchCache stale-refresh ${cacheKey}`,
          )
            .then((fresh) => {
              const ttl = opts?.ttl ?? freshTtlForStatus(fresh.status);
              const existingWasSuccess = entry.status >= 200 && entry.status < 300;
              const freshIsError = fresh.status >= 400;
              const wouldDowngrade = existingWasSuccess && freshIsError;
              if (ttl > 0 && !wouldDowngrade) {
                store.set(
                  cacheKey,
                  fresh,
                  fresh.createdAt + ttl + (opts?.sieMs ?? staleIfErrorMs),
                );
              } else {
                entry.refreshing = false;
              }
              return fresh;
            })
            .finally(() => {
              if (inflight.get(cacheKey) === refresh) inflight.delete(cacheKey);
            });
          refresh.catch(() => {
            entry.refreshing = false;
          });
          cacheBackground(refresh);
          inflight.set(cacheKey, refresh);
        }
        // Serve last-good within the SWR window and refresh in the background.
        emit("STALE-HIT");
        return Promise.resolve(entry.body as T | null);
      }

      if (age <= maxAge + sieMs && entry.status >= 200 && entry.status < 300) {
        // Past the SWR window, inside the stale-if-error window: fetch in the
        // foreground, and answer with the last-good entry only if that fetch
        // fails (throws, times out, or answers 4xx). The entry stays stored so
        // the next request can fall back on it too.
        lastGood = entry;
      } else if (age > maxAge + sieMs) {
        // Too old to serve even during an outage: drop it and fall through to a
        // foreground refetch (cold path, counted as MISS there).
        store.delete(cacheKey);
      }
    }

    // A last-good entry answers a failed foreground fetch (stale-if-error).
    const fallBack = (e: CacheEntry): T | null => {
      if (lastGood && e.status >= 400) {
        emit("STALE-ERROR");
        return lastGood.body as T | null;
      }
      return e.body as T | null;
    };
    const onError = (error: unknown): T | null => {
      if (!lastGood) throw error;
      emit("STALE-ERROR");
      return lastGood.body as T | null;
    };

    const existing = inflight.get(cacheKey);
    if (existing) {
      // Joined an in-flight upstream fetch — no upstream call of our own.
      // Bounded by THIS caller's timer: if the owner request was cancelled its
      // fetch (and its backstop timer) died with it and `existing` never
      // settles — evict the dead slot and fetch again (see `joinInflight`).
      // The join counts as a HIT only when it is answered by the shared fetch:
      // after a stall the retry records its own decision.
      let stalled = false;
      return joinInflight(
        existing.then((e) => {
          if (stalled) return e.body as T | null;
          if (!(lastGood && e.status >= 400)) emit("HIT");
          return fallBack(e);
        }, onError),
        () => {
          stalled = true;
          if (inflight.get(cacheKey) === existing) inflight.delete(cacheKey);
          return fetchWithCache<T>(inputKey, doFetch, opts);
        },
        inflightBackstopMs,
        `fetchCache ${cacheKey}`,
      );
    }

    // Cold miss (or a revalidation past the SWR window): run the loader. Wrap
    // with a timeout so `.finally()` always evicts the inflight slot even if
    // `executeFetch` never settles. With a last-good entry the decision is
    // recorded once the fetch settles: MISS when it answers, STALE-ERROR when
    // the last-good entry does.
    if (!lastGood) emit("MISS");
    const keep = lastGood;
    const promise = withTimeout(
      executeFetch(cacheKey, doFetch),
      inflightBackstopMs,
      `fetchCache ${cacheKey}`,
    )
      .then((fresh) => {
        const ttl = opts?.ttl ?? freshTtlForStatus(fresh.status);
        // Never replace a last-good 2xx with an error answer.
        const wouldDowngrade = keep !== undefined && fresh.status >= 400;
        if (ttl > 0 && !wouldDowngrade) {
          store.set(cacheKey, fresh, fresh.createdAt + ttl + (opts?.sieMs ?? staleIfErrorMs));
        }
        return fresh;
      })
      .finally(() => {
        if (inflight.get(cacheKey) === promise) inflight.delete(cacheKey);
      });

    // Keep the shared fetch alive past its owner request (client disconnect)
    // so joiners still get the answer.
    cacheBackground(promise);
    inflight.set(cacheKey, promise);
    return promise.then((e) => {
      if (keep && e.status < 400) emit("MISS");
      return fallBack(e);
    }, onError);
  }

  return {
    fetchWithCache,
    clear() {
      store.clear();
      inflight.clear();
    },
    getStats() {
      return { entries: store.size, inflight: inflight.size };
    },
  };
}
