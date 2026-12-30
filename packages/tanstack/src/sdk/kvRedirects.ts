/**
 * Request-time lookup for KV-keyed exact redirects.
 *
 * A bulk-migration site can carry tens of thousands of rules. Inside the
 * decofile they are resident in every isolate twice — the parsed snapshot graph
 * and the `RedirectMap` built from it — for data consulted at most once per
 * request and usually matching nothing. `splitExactRedirects` moves them to one
 * `redirect:<deployment-id>:<path>` key each at sync time, so the list is never
 * loaded and this looks up only the path actually being requested.
 *
 * Globs stay in the decofile and in memory: they must be scanned in order
 * against the path, so they can never be a key lookup. There are tens of them.
 *
 * Inert unless fast-deploy is on — without a `DECO_KV` binding there is nowhere
 * to look, and the rules are still in the decofile where `matchRedirect` finds
 * them. Same on-or-off switch as the rest of fast-deploy, so a site can't end
 * up with redirects in neither place.
 */

import {
  getDeploymentId,
  redirectIndexKey,
  redirectKey,
  redirectPathHash,
  type StoredRedirect,
} from "@decocms/blocks/cms";
import { normalizePath, type Redirect, selectExactRedirect } from "@decocms/blocks/sdk/redirects";
import { readShared, SHARED_CACHE_TIMEOUT_MS } from "@decocms/blocks/sdk/sharedRead";
import { getFastDeployKV, POLL_CACHE_TTL_S, sharedName } from "./kvHydration";

/**
 * How long a lookup (hit OR miss) is trusted inside one isolate.
 *
 * Deliberately a TTL rather than the decofile revision: the rules now live in
 * their own keys, so a redirect-only content sync leaves the decofile byte
 * identical and the revision poller sees nothing to react to. The TTL is the
 * propagation delay for a redirect edit.
 *
 * Ceiling: if that delay ever needs to be near-zero, the upgrade is a
 * `index:redirects-revision:<id>` key polled next to `index:revision:<id>` —
 * not a shorter TTL, which just multiplies KV reads.
 */
const TTL_MS = 60_000;

/** How long an isolate keeps the index before looking at its data center's copy,
 *  which lives `TTL_MS`. With KV's `POLL_CACHE_TTL_S` on top, a redirect edit takes
 *  no longer than the 60 s memo plus KV's default 60 s did. */
const INDEX_MEMO_MS = 30_000;

/** Bounded so a crawler walking unique URLs cannot grow the isolate unbounded —
 *  the whole point of this module is to stop holding an unbounded list. */
const MAX_ENTRIES = 2_000;

type StoredValue = StoredRedirect | StoredRedirect[];

interface CacheEntry {
  value: StoredValue | null;
  expiresAt: number;
}

// globalThis-backed so every Vite server-function split-module copy shares one
// cache (same reason as `loader.ts` and `kvHydration.ts`).
const G = globalThis as unknown as {
  __decoRedirectCache?: Map<string, CacheEntry>;
  __decoRedirectIndex?: RedirectIndex;
};

/**
 * The deployment's `index:redirects:<id>`: which paths have a rule at all.
 * Nearly every request is for a path that has none, and each of those used to
 * be a billed KV read that found nothing.
 * One read per data center per `TTL_MS` replaces them. `hashes` is null when the
 * deployment has no index (synced before the key existed) or the read failed:
 * then every path is looked up as before.
 */
interface RedirectIndex {
  id: string;
  hashes: Uint32Array | null;
  expiresAt: number;
  pending?: Promise<Uint32Array | null>;
  /** When `pending` was opened, so a read nobody can finish is not joined. */
  startedAt: number;
  /** Last time this isolate itself read the index from KV. */
  kvReadAt: number;
}

/**
 * How long a request waits for the index read, its own or the one in flight.
 * Same budget as `cache:data-version` (`DATA_VERSION_TIMEOUT_MS`): the index
 * only saves reads, so past this the request goes on without it.
 *
 * The read in flight belongs to the request that opened it. If that request is
 * canceled (client gone), its `kv.get` never settles, and before this every
 * later navigation of the isolate awaited it forever — the runtime cancels
 * them as "code had hung and would never generate a response". Same failure
 * `ensureBlocksHydrated` (`HYDRATION_STALE_MS`) and `getDataCacheVersion`
 * already guard against.
 */
export const REDIRECT_INDEX_TIMEOUT_MS = SHARED_CACHE_TIMEOUT_MS + 1_000;

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

interface IndexKV {
  get(key: string, options?: { cacheTtl?: number }): Promise<string | null>;
}

async function redirectIndex(
  kv: IndexKV,
  id: string,
  env: Record<string, unknown>,
  ctx?: ExecutionContextLike,
): Promise<Uint32Array | null> {
  const current = G.__decoRedirectIndex;
  if (current?.id === id) {
    if (current.pending) {
      // Joined only while the owner could still deliver it; an older one is
      // dropped and read again below.
      if (Date.now() - current.startedAt < REDIRECT_INDEX_TIMEOUT_MS) {
        return awaitIndex(current, current.pending);
      }
    } else if (Date.now() < current.expiresAt) {
      return current.hashes;
    }
  }
  const previous = current?.id === id && !current.pending ? current : undefined;
  const now = Date.now();
  const entry: RedirectIndex = {
    id,
    hashes: null,
    expiresAt: 0,
    startedAt: now,
    kvReadAt: previous?.kvReadAt ?? 0,
  };
  const pending = readShared({
    ...sharedName(env, redirectIndexKey(id)),
    ttlMs: TTL_MS,
    allowLoad: now - entry.kvReadAt >= TTL_MS,
    load: () => {
      entry.kvReadAt = now;
      return kv.get(redirectIndexKey(id), { cacheTtl: POLL_CACHE_TTL_S });
    },
    waitUntil: ctx?.waitUntil ? (p) => ctx.waitUntil(p) : undefined,
  })
    .then((read) => {
      if (!read) return previous?.hashes ?? null;
      const raw = read.value;
      const parsed = raw === null ? null : (JSON.parse(raw) as unknown);
      return Array.isArray(parsed) ? Uint32Array.from(parsed as number[]).sort() : null;
    })
    .catch(() => null)
    .then((hashes) => {
      entry.hashes = hashes;
      entry.expiresAt = Date.now() + INDEX_MEMO_MS;
      entry.pending = undefined;
      return hashes;
    });
  entry.pending = pending;
  G.__decoRedirectIndex = entry;
  return awaitIndex(entry, pending);
}

/**
 * `pending`, or `null` (no index: the path is looked up by key, as before the
 * index existed) after `REDIRECT_INDEX_TIMEOUT_MS` on this request's own timer.
 * A read that missed the deadline is dropped from the isolate so the next
 * request opens a fresh one instead of joining it.
 */
function awaitIndex(
  entry: RedirectIndex,
  pending: Promise<Uint32Array | null>,
): Promise<Uint32Array | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), REDIRECT_INDEX_TIMEOUT_MS);
  });
  return Promise.race([pending, late])
    .finally(() => clearTimeout(timer))
    .then((r) => {
      if (r !== "late") return r;
      if (G.__decoRedirectIndex === entry && entry.pending === pending) {
        G.__decoRedirectIndex = undefined;
      }
      return null;
    });
}

function hasHash(sorted: Uint32Array, hash: number): boolean {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] === hash) return true;
    if (sorted[mid] < hash) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}
function cache(): Map<string, CacheEntry> {
  G.__decoRedirectCache ??= new Map();
  return G.__decoRedirectCache;
}

/** Insertion-ordered LRU touch + evict. */
function remember(key: string, value: StoredValue | null): void {
  const c = cache();
  c.delete(key);
  c.set(key, { value, expiresAt: Date.now() + TTL_MS });
  while (c.size > MAX_ENTRIES) c.delete(c.keys().next().value!);
}

/** Cached entry, or `undefined` when absent/expired. */
function peek(key: string): CacheEntry | undefined {
  const c = cache();
  const entry = c.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) {
    c.delete(key);
    return undefined;
  }
  c.delete(key);
  c.set(key, entry);
  return entry;
}

/** Test seam — the cache is process-global, so suites must be able to reset it. */
export function clearRedirectCache(): void {
  G.__decoRedirectCache = new Map();
  G.__decoRedirectIndex = undefined;
}

/**
 * Look up one exact redirect for the request's `pathname`. The key is
 * `normalizePath(pathname)` (the key contract, the same in both semantics);
 * which of the rules stored there answers — if any — is the semantics' call
 * (`selectExactRedirect`).
 *
 * Returns `null` for "no redirect", including every case where the lookup
 * cannot run (fast-deploy off, no deployment id, KV error). A KV failure must
 * not 5xx a page that would otherwise render: the worst outcome is the request
 * proceeds and the URL serves its normal response.
 *
 * Only navigations (GET/HEAD) read KV. A content redirect is a navigation
 * concept, and the rest of the traffic — the commerce proxy's cart/checkout
 * POSTs above all — has a fresh path per request (`/orderForm/<id>/…`), so the
 * isolate memo never hits and every one paid a serial KV miss (p75 ~160ms on
 * a production storefront) before reaching its handler. In-memory rules
 * (exact and glob) still apply to every method; only the KV read is gated.
 *
 * Trade-off: a temporary rule is served as 307, which browsers follow with the
 * original method, so a KV-only 307 on a form/webhook path used to forward the
 * POST and now lets it reach that path's handler. On a non-fast-deploy site
 * the same rule is in memory and still redirects POSTs — the behaviour differs
 * by deploy mode for that one case. Content redirects are navigation-only in
 * practice; a site that redirects POST endpoints should do it in code.
 */
export async function lookupExactRedirect(
  env: Record<string, unknown>,
  pathname: string,
  method = "GET",
  ctx?: ExecutionContextLike,
): Promise<Redirect | null> {
  if (method !== "GET" && method !== "HEAD") return null;
  const kv = getFastDeployKV(env);
  if (!kv) return null;

  const deploymentId = getDeploymentId(env);
  if (!deploymentId) return null;

  const path = normalizePath(pathname);
  const index = await redirectIndex(kv, deploymentId, env, ctx);
  if (index && !hasHash(index, redirectPathHash(path))) return null;

  const key = redirectKey(deploymentId, path);
  const cached = peek(key);
  const stored = cached !== undefined ? cached.value : await read(kv, key);
  if (cached === undefined) remember(key, stored);
  if (!stored) return null;

  return selectExactRedirect(stored, pathname);
}

async function read(
  kv: { get(key: string): Promise<string | null> },
  key: string,
): Promise<StoredValue | null> {
  try {
    const raw = await kv.get(key);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as unknown;
    // A malformed value is a miss, not a throw — never let bad data in one key
    // take down every request for that path.
    const rules = (Array.isArray(parsed) ? parsed : [parsed])
      .map(toStored)
      .filter((r): r is StoredRedirect => r !== null);
    if (rules.length === 0) return null;
    return rules.length === 1 ? rules[0] : rules;
  } catch {
    return null;
  }
}

function toStored(value: unknown): StoredRedirect | null {
  const parsed = value as Partial<StoredRedirect> | null;
  if (!parsed || typeof parsed !== "object" || typeof parsed.to !== "string") return null;
  const stored: StoredRedirect = { to: parsed.to, status: parsed.status === 301 ? 301 : 307 };
  if (typeof parsed.from === "string") stored.from = parsed.from;
  if (parsed.discardQueryParameters === true) stored.discardQueryParameters = true;
  return stored;
}
