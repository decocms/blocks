/**
 * Fast-deploy KV hydration — the runtime read path.
 *
 * Bridges a Cloudflare KV namespace to the in-memory decofile so CMS content
 * edits propagate WITHOUT a `wrangler deploy`. Two entry points, both called
 * from `workerEntry.ts`:
 *
 * - `ensureBlocksHydrated(env, ctx)` — on the FIRST request per isolate, load
 *   the whole snapshot from KV and swap it in via `setBlocks()`. Awaited, so it
 *   adds one ~10-30ms cold-start hit per isolate but guarantees fresh content
 *   (the bundled `blocks.gen` snapshot is frozen at the last code deploy).
 *
 * - `maybePollRevision(env, ctx)` — on EVERY request, opportunistically (gated
 *   to once per `PROBE_INTERVAL_MS`) check the data center's shared copy of
 *   `index:revision` via `ctx.waitUntil`, so it never blocks the response; read KV
 *   only when that copy expired; reload + swap when the revision changed.
 *
 * Everything is a no-op unless fast-deploy is enabled (`isFastDeployEnabled`),
 * so non-migrated sites behave exactly as before.
 *
 * Why whole-snapshot swap (not per-block async): the resolver reads
 * `loadBlocks()` synchronously in dozens of places. Loading the entire decofile
 * once and swapping the map keeps that hot path synchronous — KV is touched
 * only on cold start and during the throttled poll. Mirrors the
 * `DecofileProvider` pattern from the deco-cx/deco Fresh runtime.
 */

import type { BlockSnapshot, KVNamespace } from "@decocms/blocks/cms";
import {
  DEPLOYMENT_ID_ENV,
  getDeploymentId,
  getRevision,
  revisionKey,
  setBlocks,
  snapshotKey,
} from "@decocms/blocks/cms";
import { setSpanAttribute } from "@decocms/blocks/sdk/observability";
import {
  readShared,
  SHARED_CACHE_TIMEOUT_MS,
  SHARED_SECRET_ENV,
  sharedEntry,
} from "@decocms/blocks/sdk/sharedRead";
import { KVBlockSource } from "../cms/kvBlockSource";
import { readSnapshotCopy, writeSnapshotCopy } from "./sharedSnapshot";

/**
 * Default for how often (ms) one isolate may read `index:revision:<id>` and
 * `cache:data-version` from KV. Both are billed (`cacheTtl` does not reduce
 * them). It is a ceiling: isolates take the value from their data center's shared
 * copy (`readShared`) and read KV only when that copy expired. Where the Cache
 * API does nothing (`*.workers.dev`), this is how often each isolate polls.
 */
export const POLL_INTERVAL_MS = 30_000;

/** How often (ms) an isolate looks at the shared copy. Not a KV read. */
export const PROBE_INTERVAL_MS = 10_000;

/** How long (ms) a data center uses one KV read of those keys. */
export const SHARED_TTL_MS = 20_000;

/**
 * `cacheTtl` (seconds) of the polling reads: 30 is KV's minimum, 60 its default.
 * A publish reaches every isolate within this plus the wait for the next KV read:
 * `SHARED_TTL_MS + PROBE_INTERVAL_MS`, or `POLL_INTERVAL_MS` for an isolate alone
 * in its data center. About 60 s, where 60 s + 30 s was possible before.
 */
export const POLL_CACHE_TTL_S = 30;

/** Env var overriding `POLL_INTERVAL_MS` (milliseconds, between 5000 and 300000). */
export const POLL_INTERVAL_ENV = "DECO_KV_POLL_INTERVAL_MS";
const MIN_POLL_INTERVAL_MS = 5_000;
/** Ceiling: a typo such as 3000000 would otherwise leave a warm isolate blind
 *  to publishes and data-version purges for the rest of its life, silently. */
export const MAX_POLL_INTERVAL_MS = 300_000;
let pollIntervalWarned = false;

/** Effective poll interval for this `env`: the override when it is a number
 *  at or above the floor (clamped to the ceiling, with a one-time warning),
 *  else the default. */
export function getPollIntervalMs(env: Record<string, unknown>): number {
  const raw = env[POLL_INTERVAL_ENV];
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
  if (!Number.isFinite(n) || n < MIN_POLL_INTERVAL_MS) return POLL_INTERVAL_MS;
  if (n > MAX_POLL_INTERVAL_MS) {
    if (!pollIntervalWarned) {
      pollIntervalWarned = true;
      console.warn(
        `[CMS/KV] ${POLL_INTERVAL_ENV}=${String(raw)} is above ${MAX_POLL_INTERVAL_MS}ms; using ${MAX_POLL_INTERVAL_MS}ms`,
      );
    }
    return MAX_POLL_INTERVAL_MS;
  }
  return n;
}

/**
 * Age (ms) past which a request stops waiting on an in-flight cold-start load
 * and starts its own. A Workers promise can only settle while the request that
 * created it is alive; if that request is gone, the load never settles (its
 * `finally` included) and every request awaiting it hangs. `waitUntil` keeps
 * the creator alive, but only for 30 s after its response, and a KV read has
 * no deadline. Calibration knob: a healthy ~7 MB read takes up to ~10 s.
 */
export const HYDRATION_STALE_MS = 25_000;

/** KV binding name expected on the Worker `env`. */
export const KV_BINDING = "DECO_KV";

/** Opt-in env var — set to "1" (or "true") to enable fast-deploy. The DECO_KV
 * binding must also be present. */
export const FAST_DEPLOY_ENV = "DECO_FAST_DEPLOY";

// Deployment-id resolution lives in `@decocms/blocks/cms` (next to the key
// builders it feeds) so the runtime read path and the admin write-through
// resolve it identically. Re-exported for the existing call sites/tests.
export { getDeploymentId };

// globalThis-backed state so all Vite server-function split-module copies share
// the same hydration flags (same pattern as `loader.ts`).
const G = globalThis as unknown as {
  __deco?: {
    kvHydrated?: boolean;
    kvHydration?: Promise<void> | null;
    kvHydrationStartedAt?: number;
    kvLastPolledAt?: number;
    /** Last time this isolate itself read the revision from KV. */
    kvRevisionReadAt?: number;
    /** A revision whose snapshot did not load (failed, or still the old one), and
     *  when it was last tried. */
    kvPendingRevision?: string;
    kvPendingAt?: number;
    /** Revisions this isolate has served and left, or that KV contradicted, newest
     *  last: a shared copy of these may be late. */
    kvLeftRevisions?: string[];
    dataVersion?: string | null;
    dataVersionAt?: number;
    dataVersionReadAt?: number;
  };
};
if (!G.__deco) G.__deco = {};

/** Minimal Cloudflare ExecutionContext shape (matches workerEntry.ts). */
interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

type Env = Record<string, unknown>;

function getKV(env: Env): KVNamespace | null {
  const binding = env[KV_BINDING];
  // Duck-type the binding: a real KVNamespace has get/put. Guards against a
  // string/secret accidentally named DECO_KV.
  if (binding && typeof (binding as KVNamespace).get === "function") {
    return binding as KVNamespace;
  }
  return null;
}

/**
 * Fast-deploy is active only when BOTH hold: `DECO_FAST_DEPLOY` is set to "1"
 * (or "true") — an explicit, per-site opt-in — AND the `DECO_KV` binding is
 * present. Either missing ⇒ bundled-snapshot behavior, identical to
 * pre-fast-deploy. Requiring the explicit flag means simply binding a KV
 * namespace can't silently flip a site onto the KV read/write path.
 */
export function isFastDeployEnabled(env: Env): boolean {
  const flag = env[FAST_DEPLOY_ENV];
  if (flag !== "1" && flag !== "true") return false;
  return getKV(env) !== null;
}

/**
 * Resolve the KV namespace for the write-through path, or `null` when
 * fast-deploy is disabled. Shared by `decofile.ts` so the enablement rule
 * lives in exactly one place.
 */
export function getFastDeployKV(env: Env): KVNamespace | null {
  if (!isFastDeployEnabled(env)) return null;
  return getKV(env);
}

// Build-time constant injected by `decoVitePlugin({ fastDeploy: true })`: true
// when `blocks.gen` was stubbed out of THIS server bundle. Declared with a
// `typeof` guard so it's inert wherever the define isn't applied (this
// package's own tsc output, the Next.js build, tests).
declare const __DECO_BLOCKS_STUBBED__: boolean | undefined;

/**
 * Does this bundle ship no decofile of its own?
 *
 * When true, KV is the ONLY source of content, so the "warn and serve bundled"
 * recovery below would serve an EMPTY site — 200s with no pages, which then get
 * edge-cached and outlive the KV failure that caused them. Those cases fail
 * loudly instead.
 *
 * This is deliberately a BUILD-time answer rather than "is the in-memory map
 * empty". The runtime check is not equivalent in three ways:
 *   - `loadBlocks()` composes request-scoped draft/preview overrides, and
 *     `bindRequestDraft` runs before hydration — a draft-preview first request
 *     would make a stubbed bundle look populated, latch, and then serve the
 *     empty base decofile for the isolate's life.
 *   - A legitimately-empty decofile (new site, missing `blocks.gen.json`) would
 *     look stubbed, turning a previously-warning default site into 5xx.
 *   - An empty snapshot in KV can't be distinguished from a healthy one.
 */
function bundleHasNoDecofile(): boolean {
  return typeof __DECO_BLOCKS_STUBBED__ !== "undefined" && __DECO_BLOCKS_STUBBED__ === true;
}

/**
 * Cold-start hydration. Awaits the KV snapshot once per isolate and swaps it
 * into the in-memory block map. Concurrent first requests share a single
 * in-flight load.
 *
 * On failure (KV outage, bad JSON, snapshot not seeded) the behavior depends on
 * whether a bundled snapshot exists:
 *
 * - Bundled present (default): warn, serve bundled, mark hydration done —
 *   `maybePollRevision` recovers once KV is reachable again.
 * - Bundled stubbed out (`fastDeploy`): throw. There is no content to serve, so
 *   a 5xx is the only honest answer; hydration is left unlatched so the next
 *   request retries instead of pinning the isolate to an empty decofile.
 */
export function ensureBlocksHydrated(env: Env, ctx?: ExecutionContextLike): Promise<void> {
  if (!isFastDeployEnabled(env)) {
    // A stubbed bundle with fast-deploy off would serve an empty 200 the edge caches.
    return bundleHasNoDecofile()
      ? Promise.reject(
          new Error(
            `[CMS/KV] this bundle ships no decofile but fast-deploy is off (set ${FAST_DEPLOY_ENV}=1 and bind DECO_KV)`,
          ),
        )
      : Promise.resolve();
  }
  if (G.__deco!.kvHydrated) return Promise.resolve();
  const inFlight = G.__deco!.kvHydration;
  if (inFlight) {
    // The load belongs to another request. Wait for it, but never past
    // HYDRATION_STALE_MS: this request's own timer still fires if the creator
    // is gone, and then it drops the dead load and starts one of its own.
    const left = (G.__deco!.kvHydrationStartedAt ?? 0) + HYDRATION_STALE_MS - Date.now();
    if (left > 0) return waitOrRestart(inFlight, left, env, ctx);
    G.__deco!.kvHydration = null;
  }

  const kv = getKV(env);
  if (!kv) return Promise.resolve();

  // No resolvable deployment id ⇒ keep the bundled snapshot (this build's own
  // content). Never read another deployment's key.
  const deploymentId = getDeploymentId(env);
  if (!deploymentId) {
    if (bundleHasNoDecofile()) {
      return Promise.reject(
        new Error(
          `[CMS/KV] no deployment id (set ${DEPLOYMENT_ID_ENV}) and this bundle ships no decofile`,
        ),
      );
    }
    setSpanAttribute("deco.block.source", "bundled");
    G.__deco!.kvHydrated = true;
    return Promise.resolve();
  }

  const startedAt = Date.now();
  G.__deco!.kvHydrationStartedAt = startedAt;
  const load = (async () => {
    // Held rather than rethrown inline so the `finally` below can decide
    // whether to latch — latching on a fatal path would serve an empty
    // decofile for the isolate's entire life.
    let fatal: Error | null = null;
    try {
      const snapshot = await loadColdSnapshot(kv, deploymentId, env, ctx);
      // Dropped as stale while reading: the load that replaced it owns the
      // decofile now, and this snapshot may be an older revision than its.
      if (G.__deco!.kvHydrationStartedAt !== startedAt) return;
      // An empty snapshot is treated as a failure, not a success: with no
      // bundled decofile it would otherwise latch and serve exactly the empty,
      // edge-cached site this guard exists to prevent. A site legitimately has
      // blocks; `{}` means the seed wrote nothing.
      const empty = !snapshot || Object.keys(snapshot.blocks).length === 0;
      if (!empty) {
        setBlocks(snapshot!.blocks, snapshot!.revision);
        setSpanAttribute("deco.block.source", "kv");
      } else if (!bundleHasNoDecofile()) {
        setSpanAttribute("deco.block.source", "bundled");
      } else {
        fatal = new Error(
          `[CMS/KV] decofile:${deploymentId} ${snapshot ? "is empty" : "not found"} and this ` +
            `bundle ships no decofile — seed it before activating this version`,
        );
      }
    } catch (e) {
      if (!bundleHasNoDecofile()) {
        // Non-fatal: serve the bundled snapshot. The poll loop recovers later.
        console.warn("[CMS/KV] cold-start hydration failed, using bundled snapshot:", e);
        setSpanAttribute("deco.block.source", "bundled");
      } else {
        fatal = e instanceof Error ? e : new Error(String(e));
      }
    } finally {
      // A load dropped as stale must not clobber the one that replaced it.
      if (G.__deco!.kvHydrationStartedAt === startedAt) {
        G.__deco!.kvHydrated = !fatal;
        G.__deco!.kvHydration = null;
      }
    }
    if (fatal) throw fatal;
  })();

  G.__deco!.kvHydration = load;
  // Keep this request alive until the load settles: the other requests of the
  // isolate await it, and it can only settle while its creator is alive.
  ctx?.waitUntil(load.catch(() => {}));
  return load;
}

function waitOrRestart(
  inFlight: Promise<void>,
  ms: number,
  env: Env,
  ctx?: ExecutionContextLike,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stale = new Promise<"stale">((resolve) => {
    timer = setTimeout(() => resolve("stale"), ms);
  });
  return Promise.race([inFlight, stale])
    .finally(() => clearTimeout(timer))
    .then((r) => {
      if (r !== "stale") return;
      if (G.__deco!.kvHydration === inFlight) G.__deco!.kvHydration = null;
      return ensureBlocksHydrated(env, ctx);
    });
}

/**
 * What names one of this site's shared values. Workers on one zone share the cache, so
 * a Worker without a site name (`DECO_SITE_NAME`) or the site's secret shares nothing.
 * Two Workers with the same name and secret must bind the same `DECO_KV`.
 */
export function sharedName(env: Env, key: string): { key: string[] | null; secret: unknown } {
  const site = env.DECO_SITE_NAME;
  return {
    key: typeof site === "string" && site !== "" ? [site, key] : null,
    secret: env[SHARED_SECRET_ENV],
  };
}

/** The shared copy of the snapshot of `revision`, or `null` when it can't be shared. */
function snapshotEntry(env: Env, deploymentId: string, revision: string) {
  const { key, secret } = sharedName(env, snapshotKey(deploymentId));
  return sharedEntry(key && [...key, revision], secret);
}

/** The snapshot of `revision`: the data center's copy, else KV, which leaves a copy. */
async function loadRevision(
  source: KVBlockSource,
  deploymentId: string,
  revision: string,
  env: Env,
  ctx?: ExecutionContextLike,
  options?: { cacheTtl?: number },
): Promise<BlockSnapshot | null> {
  const entry = await snapshotEntry(env, deploymentId, revision);
  const raw = entry && (await readSnapshotCopy(entry, revision));
  if (raw) return { blocks: source.parse(raw), revision };
  return source.loadSnapshot({
    ...options,
    expected: revision,
    // Only with `waitUntil`: no request waits for the write.
    onExpected: (text) => {
      if (entry && ctx?.waitUntil) ctx.waitUntil(writeSnapshotCopy(entry, text));
    },
  });
}

async function loadColdSnapshot(
  kv: KVNamespace,
  deploymentId: string,
  env: Env,
  ctx?: ExecutionContextLike,
): Promise<BlockSnapshot | null> {
  const source = new KVBlockSource(kv, deploymentId);
  const name = sharedName(env, revisionKey(deploymentId));
  if (!(await sharedEntry(name.key, name.secret))) return source.loadSnapshot();
  const now = Date.now();
  const read = await readShared({
    ...name,
    ttlMs: SHARED_TTL_MS,
    load: () => {
      G.__deco!.kvRevisionReadAt = now;
      return source.getRevision({ cacheTtl: POLL_CACHE_TTL_S });
    },
    waitUntil: ctx?.waitUntil ? (p) => ctx.waitUntil(p) : undefined,
  });
  return read?.value
    ? loadRevision(source, deploymentId, read.value, env, ctx)
    : source.loadSnapshot();
}

/**
 * Opportunistic revision poll. Throttled to once per `PROBE_INTERVAL_MS` and run
 * through `ctx.waitUntil` so it never adds latency to the response. Reloads the
 * snapshot and swaps it in when KV's revision differs from the in-memory one.
 */
export function maybePollRevision(env: Env, ctx?: ExecutionContextLike): void {
  if (!isFastDeployEnabled(env)) return;
  if (!G.__deco!.kvHydrated) return; // wait until cold-start hydration finished

  const now = Date.now();
  const pollMs = getPollIntervalMs(env);
  if (now - (G.__deco!.kvLastPolledAt ?? 0) < Math.min(PROBE_INTERVAL_MS, pollMs)) return;
  G.__deco!.kvLastPolledAt = now;

  const kv = getKV(env);
  if (!kv) return;

  const deploymentId = getDeploymentId(env);
  if (!deploymentId) return; // bundled-only; nothing to poll

  const poll = pollRevisionOnce(kv, deploymentId, env, pollMs, ctx);
  // Prefer waitUntil so the work outlives the response; fall back to a
  // fire-and-forget promise (dev / tests) with its rejection swallowed.
  if (ctx?.waitUntil) ctx.waitUntil(poll);
  else void poll.catch(() => {});
}

/** A late copy is at most about a minute old: more publishes than this don't fit in it. */
const MAX_LEFT_REVISIONS = 20;

function leaveRevision(revision: string | null | undefined): void {
  const left = G.__deco!.kvLeftRevisions ?? [];
  if (!revision || left.includes(revision)) return;
  G.__deco!.kvLeftRevisions = [...left, revision].slice(-MAX_LEFT_REVISIONS);
}

async function pollRevisionOnce(
  kv: KVNamespace,
  deploymentId: string,
  env: Env,
  pollMs: number,
  ctx?: ExecutionContextLike,
): Promise<void> {
  const d = G.__deco!;
  const now = Date.now();
  try {
    const source = new KVBlockSource(kv, deploymentId);
    const read = await readShared({
      ...sharedName(env, revisionKey(deploymentId)),
      ttlMs: SHARED_TTL_MS,
      allowLoad: now - (d.kvRevisionReadAt ?? 0) >= pollMs,
      load: () => {
        d.kvRevisionReadAt = now;
        return source.getRevision({ cacheTtl: POLL_CACHE_TTL_S });
      },
    });
    const remoteRevision = read?.value;
    if (!remoteRevision || remoteRevision === getRevision()) return;
    // The shared copy and the snapshot go stale separately, so they can disagree
    // for a while. Don't download the same megabytes again on every probe.
    if (remoteRevision === d.kvPendingRevision && now - (d.kvPendingAt ?? 0) < pollMs) return;

    // Before the read, so one that throws waits its turn too.
    d.kvPendingRevision = remoteRevision;
    d.kvPendingAt = now;

    // Back to a revision already left: a rollback, or a shared copy that is late. Only KV
    // can tell, so the content comes from there.
    const snapshot = d.kvLeftRevisions?.includes(remoteRevision)
      ? await source.loadSnapshot({ cacheTtl: POLL_CACHE_TTL_S })
      : await loadRevision(source, deploymentId, remoteRevision, env, ctx, {
          cacheTtl: POLL_CACHE_TTL_S,
        });
    if (!snapshot) return;
    if (snapshot.revision === remoteRevision) d.kvPendingRevision = undefined;
    // KV holds something else: it is the one to ask about this revision.
    else leaveRevision(remoteRevision);
    // Already what is in memory: swapping it would only drop derived caches.
    if (snapshot.revision === getRevision()) return;
    leaveRevision(getRevision());
    setBlocks(snapshot.blocks, snapshot.revision);
    console.info(`[CMS/KV] decofile refreshed → revision ${snapshot.revision}`);
  } catch (e) {
    // Swallow — a failed poll must never affect the request. Next tick retries.
    console.warn("[CMS/KV] revision poll failed:", e);
  }
}

/** KV key holding the preserved data-cache version. Writing a new value (the
 * control-plane does, via the CF API) purges preserved loader/fetch data for
 * every isolate within one poll — no deploy. */
export const DATA_CACHE_VERSION_KEY = "cache:data-version";

/** Deadline for one `cache:data-version` read: 1 s for KV, after the longest wait for
 *  the shared cache, so a cache that hangs takes nothing from KV's share. Calibration knob. */
export const DATA_VERSION_TIMEOUT_MS = SHARED_CACHE_TIMEOUT_MS + 1_000;

/**
 * Current `DATA_CACHE_VERSION_KEY` value, or "" without a `DECO_KV` binding.
 * The first call per isolate awaits the read (so a cold isolate never reads
 * purged keys); after that the cached value is returned and refreshed in the
 * background, on the same schedule as the revision. A failed or slow read (over
 * `DATA_VERSION_TIMEOUT_MS`) keeps the last value. Only resolved strings are
 * kept, never a pending read: a `DECO_KV.get` that never settles would otherwise
 * hold every later request of the isolate.
 */
export async function getDataCacheVersion(env: Env, ctx?: ExecutionContextLike): Promise<string> {
  const kv = getKV(env);
  if (!kv) return "";
  const d = G.__deco!;
  const pollMs = getPollIntervalMs(env);
  const read = (prev: string): Promise<string> => {
    const now = Date.now();
    d.dataVersionAt = now;
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      readShared({
        ...sharedName(env, DATA_CACHE_VERSION_KEY),
        ttlMs: SHARED_TTL_MS,
        // Until a first value exists there is none to keep: a request that arrives while
        // another's first read is pending does its own, or it would answer "" and
        // use data under the keys a purge retired.
        allowLoad: d.dataVersion == null || now - (d.dataVersionReadAt ?? 0) >= pollMs,
        load: () => {
          d.dataVersionReadAt = now;
          return kv.get(DATA_CACHE_VERSION_KEY, { cacheTtl: POLL_CACHE_TTL_S });
        },
        waitUntil: ctx?.waitUntil ? (p) => ctx.waitUntil(p) : undefined,
      }).then(
        (r) => (r ? (r.value ?? "") : prev),
        () => prev,
      ),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve(prev), DATA_VERSION_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
  };
  if (d.dataVersion == null) {
    d.dataVersion = await read("");
    return d.dataVersion;
  }
  const current = d.dataVersion;
  if (Date.now() - (d.dataVersionAt ?? 0) >= Math.min(PROBE_INTERVAL_MS, pollMs)) {
    // Background refresh: requests keep the current value meanwhile.
    const swap = read(current).then((v) => {
      d.dataVersion = v;
    });
    if (ctx?.waitUntil) ctx.waitUntil(swap);
    else void swap.catch(() => {});
  }
  return current;
}

/** Test-only: reset the isolate-level hydration flags. */
export function __resetKvHydrationStateForTests(): void {
  G.__deco!.kvHydrated = false;
  G.__deco!.kvHydration = null;
  G.__deco!.kvHydrationStartedAt = 0;
  G.__deco!.kvLastPolledAt = 0;
  G.__deco!.kvRevisionReadAt = 0;
  G.__deco!.kvPendingRevision = undefined;
  G.__deco!.kvPendingAt = 0;
  G.__deco!.kvLeftRevisions = undefined;
  G.__deco!.dataVersion = null;
  G.__deco!.dataVersionAt = 0;
  G.__deco!.dataVersionReadAt = 0;
}
