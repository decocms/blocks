import {
  computeRevision,
  getRevision,
  type KVNamespace,
  loadBlocks,
  onChange,
  revisionKey,
  setBlocks,
  snapshotKey,
} from "@decocms/blocks/cms";
import { readShared, SHARED_CACHE_TIMEOUT_MS, sharedEntry } from "@decocms/blocks/sdk/sharedRead";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetKvHydrationStateForTests,
  ensureBlocksHydrated,
  getDataCacheVersion,
  getDeploymentId,
  getPollIntervalMs,
  HYDRATION_STALE_MS,
  isFastDeployEnabled,
  maybePollRevision,
  POLL_INTERVAL_MS,
  PROBE_INTERVAL_MS,
  SHARED_TTL_MS,
} from "./kvHydration";
import { COPY_TIMEOUT_MS } from "./sharedSnapshot";

const BUNDLED = { Site: { name: "bundled" } };

/** Deployment id used across the hydration tests. */
const ID = "sha-deadbeef";
const SNAP = snapshotKey(ID);
const REV = revisionKey(ID);

/** KV stub that counts get() calls so we can assert throttling / single-load. */
function makeKV(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  let getCalls = 0;
  const kv: KVNamespace = {
    get: (k) => {
      getCalls++;
      return Promise.resolve(store.get(k) ?? null);
    },
    put: (k, v) => {
      store.set(k, v);
      return Promise.resolve();
    },
    delete: (k) => {
      store.delete(k);
      return Promise.resolve();
    },
  };
  return { kv, store, getCalls: () => getCalls };
}

function snapshotEnv(blocks: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const { kv, ...rest } = makeKV({
    [SNAP]: JSON.stringify(blocks),
    [REV]: computeRevision(blocks),
  });
  // DECO_FAST_DEPLOY="1" is the explicit opt-in required alongside the binding;
  // DECO_DEPLOYMENT_ID scopes the read to this deployment's keyed snapshot.
  return {
    env: { DECO_KV: kv, DECO_FAST_DEPLOY: "1", DECO_DEPLOYMENT_ID: ID, ...extra },
    kv,
    ...rest,
  };
}

/** Collects ctx.waitUntil promises so tests can await background polls. */
function makeCtx() {
  const promises: Promise<unknown>[] = [];
  return {
    ctx: { waitUntil: (p: Promise<unknown>) => promises.push(p) },
    settle: () => Promise.allSettled(promises),
  };
}

beforeEach(() => {
  __resetKvHydrationStateForTests();
  setBlocks({ ...BUNDLED }); // reset in-memory decofile to a known bundled state
  vi.restoreAllMocks();
});

describe("isFastDeployEnabled", () => {
  it("is false without a KV binding even when the flag is set", () => {
    expect(isFastDeployEnabled({ DECO_FAST_DEPLOY: "1" })).toBe(false);
  });

  it("is false when a non-KV value is named DECO_KV", () => {
    expect(isFastDeployEnabled({ DECO_KV: "some-secret-string", DECO_FAST_DEPLOY: "1" })).toBe(
      false,
    );
  });

  it("is false when bound but DECO_FAST_DEPLOY is not set (explicit opt-in required)", () => {
    const { kv } = makeKV();
    expect(isFastDeployEnabled({ DECO_KV: kv })).toBe(false);
  });

  it("is true when bound AND DECO_FAST_DEPLOY=1", () => {
    const { kv } = makeKV();
    expect(isFastDeployEnabled({ DECO_KV: kv, DECO_FAST_DEPLOY: "1" })).toBe(true);
  });

  it("accepts DECO_FAST_DEPLOY=true as well", () => {
    const { kv } = makeKV();
    expect(isFastDeployEnabled({ DECO_KV: kv, DECO_FAST_DEPLOY: "true" })).toBe(true);
  });

  it("is false when DECO_FAST_DEPLOY=0 even if bound", () => {
    const { kv } = makeKV();
    expect(isFastDeployEnabled({ DECO_KV: kv, DECO_FAST_DEPLOY: "0" })).toBe(false);
  });
});

describe("ensureBlocksHydrated", () => {
  it("is a no-op when fast-deploy is disabled (keeps bundled blocks)", async () => {
    await ensureBlocksHydrated({});
    expect(loadBlocks()).toEqual(BUNDLED);
  });

  it("swaps the in-memory decofile with the KV snapshot", async () => {
    const kvBlocks = { Site: { name: "from-kv" }, "pages-home": { path: "/" } };
    const { env } = snapshotEnv(kvBlocks);
    await ensureBlocksHydrated(env);
    expect(loadBlocks()).toEqual(kvBlocks);
    expect(getRevision()).toBe(computeRevision(kvBlocks));
  });

  it("loads only once even across concurrent first requests", async () => {
    const kvBlocks = { Site: { name: "from-kv" } };
    const { env, getCalls } = snapshotEnv(kvBlocks);
    await Promise.all([
      ensureBlocksHydrated(env),
      ensureBlocksHydrated(env),
      ensureBlocksHydrated(env),
    ]);
    // SNAPSHOT + REVISION = 2 gets for a single load (not 6).
    expect(getCalls()).toBe(2);
  });

  it("keeps the bundled snapshot when this deployment's snapshot key is absent", async () => {
    const { kv } = makeKV({ [REV]: "r" }); // revision present, but no SNAPSHOT
    await ensureBlocksHydrated({ DECO_KV: kv, DECO_FAST_DEPLOY: "1", DECO_DEPLOYMENT_ID: ID });
    expect(loadBlocks()).toEqual(BUNDLED);
  });

  it("keeps bundled (never touches KV) when no deployment id resolves", async () => {
    const kvBlocks = { Site: { name: "from-kv" } };
    const { kv, getCalls } = makeKV({ [SNAP]: JSON.stringify(kvBlocks) });
    // Fast-deploy enabled + bound, but no DECO_DEPLOYMENT_ID / BUILD_HASH.
    await ensureBlocksHydrated({ DECO_KV: kv, DECO_FAST_DEPLOY: "1" });
    expect(loadBlocks()).toEqual(BUNDLED);
    expect(getCalls()).toBe(0);
  });

  it("falls back to bundled (and does not throw) when KV errors", async () => {
    const kv: KVNamespace = {
      get: () => Promise.reject(new Error("KV down")),
      put: () => Promise.resolve(),
      delete: () => Promise.resolve(),
    };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      ensureBlocksHydrated({ DECO_KV: kv, DECO_FAST_DEPLOY: "1", DECO_DEPLOYMENT_ID: ID }),
    ).resolves.toBeUndefined();
    expect(loadBlocks()).toEqual(BUNDLED);
  });
});

/**
 * KV whose reads hang until `release()`: a load whose creating request is gone
 * never settles on Workers, which is what a never-resolving get() models.
 */
function makeHangingKV(blocks: Record<string, unknown>) {
  const store = new Map<string, string>([
    [SNAP, JSON.stringify(blocks)],
    [REV, computeRevision(blocks)],
  ]);
  let hang = true;
  let getCalls = 0;
  const kv: KVNamespace = {
    get: (k) => {
      getCalls++;
      return hang ? new Promise(() => {}) : Promise.resolve(store.get(k) ?? null);
    },
    put: () => Promise.resolve(),
    delete: () => Promise.resolve(),
  };
  return {
    env: { DECO_KV: kv, DECO_FAST_DEPLOY: "1", DECO_DEPLOYMENT_ID: ID },
    release: () => {
      hang = false;
    },
    getCalls: () => getCalls,
  };
}

describe("ensureBlocksHydrated when the in-flight load never settles", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("hands the load to ctx.waitUntil so the creating request outlives it", async () => {
    const { env } = snapshotEnv({ Site: { name: "from-kv" } });
    const { ctx, settle } = makeCtx();
    const waitUntil = vi.spyOn(ctx, "waitUntil");
    await ensureBlocksHydrated(env, ctx);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await settle();
  });

  it("a waiting request gives up after HYDRATION_STALE_MS and loads on its own", async () => {
    vi.useFakeTimers();
    const kvBlocks = { Site: { name: "from-kv" } };
    const { env, release, getCalls } = makeHangingKV(kvBlocks);

    void ensureBlocksHydrated(env); // the creator, whose load never settles
    const waiter = ensureBlocksHydrated(env);
    const done = vi.fn();
    void waiter.then(done);

    await vi.advanceTimersByTimeAsync(HYDRATION_STALE_MS - 1);
    expect(done).not.toHaveBeenCalled();

    release(); // KV is fine again; only the dead load is stuck
    await vi.advanceTimersByTimeAsync(1);
    await waiter;
    expect(loadBlocks()).toEqual(kvBlocks);
    expect(getCalls()).toBeGreaterThan(1);
  });

  it("a request arriving after HYDRATION_STALE_MS does not join the dead load", async () => {
    vi.useFakeTimers();
    const kvBlocks = { Site: { name: "from-kv" } };
    const { env, release } = makeHangingKV(kvBlocks);

    void ensureBlocksHydrated(env);
    await vi.advanceTimersByTimeAsync(HYDRATION_STALE_MS);
    release();
    await ensureBlocksHydrated(env);
    expect(loadBlocks()).toEqual(kvBlocks);
  });

  it("a dropped load that settles late does not clobber the load that replaced it", async () => {
    vi.useFakeTimers();
    let resolveOld: ((v: string | null) => void) | undefined;
    const fresh = { Site: { name: "fresh" } };
    let calls = 0;
    const kv: KVNamespace = {
      get: (k) => {
        calls++;
        if (calls > 2) return new Promise(() => {}); // the replacement load is still in flight
        if (k !== SNAP) return Promise.resolve(null);
        return new Promise((r) => {
          resolveOld = r;
        });
      },
      put: () => Promise.resolve(),
      delete: () => Promise.resolve(),
    };
    const env = { DECO_KV: kv, DECO_FAST_DEPLOY: "1", DECO_DEPLOYMENT_ID: ID };

    void ensureBlocksHydrated(env);
    await vi.advanceTimersByTimeAsync(HYDRATION_STALE_MS);
    const replacement = ensureBlocksHydrated(env); // drops the old load, starts its own
    const done = vi.fn();
    void replacement.then(done);

    resolveOld?.(JSON.stringify(fresh)); // the old load finishes late
    await vi.advanceTimersByTimeAsync(0);

    // Its finally must not mark the isolate hydrated nor null the replacement:
    // a third request still joins the replacement instead of returning at once.
    const third = vi.fn();
    void ensureBlocksHydrated(env).then(third);
    await vi.advanceTimersByTimeAsync(0);
    expect(third).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
  });
});

describe("ensureBlocksHydrated when a dropped load settles late", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not swap its snapshot over the one the replacement loaded", async () => {
    vi.useFakeTimers();
    const old = { Site: { name: "old-revision" } };
    const fresh = { Site: { name: "new-revision" } };
    let resolveOld: ((v: string | null) => void) | undefined;
    let firstLoad = true;
    const kv: KVNamespace = {
      get: (k) => {
        if (firstLoad && k === SNAP) {
          return new Promise((r) => {
            resolveOld = r;
          });
        }
        return Promise.resolve(k === SNAP ? JSON.stringify(fresh) : computeRevision(fresh));
      },
      put: () => Promise.resolve(),
      delete: () => Promise.resolve(),
    };
    const env = { DECO_KV: kv, DECO_FAST_DEPLOY: "1", DECO_DEPLOYMENT_ID: ID };

    void ensureBlocksHydrated(env);
    await vi.advanceTimersByTimeAsync(HYDRATION_STALE_MS);
    firstLoad = false;
    await ensureBlocksHydrated(env); // drops the old load and hydrates with `fresh`
    expect(loadBlocks()).toEqual(fresh);

    resolveOld?.(JSON.stringify(old)); // the old load finishes after a CMS publish
    await vi.advanceTimersByTimeAsync(0);
    expect(loadBlocks()).toEqual(fresh);
  });
});

describe("getDeploymentId", () => {
  it("prefers DECO_DEPLOYMENT_ID", () => {
    expect(getDeploymentId({ DECO_DEPLOYMENT_ID: "a", BUILD_HASH: "b" })).toBe("a");
  });

  it("falls back to BUILD_HASH", () => {
    expect(getDeploymentId({ BUILD_HASH: "b" })).toBe("b");
  });

  it("is null when nothing resolves", () => {
    expect(getDeploymentId({})).toBeNull();
  });
});

describe("maybePollRevision", () => {
  it("is a no-op before cold-start hydration has run", async () => {
    const { env, getCalls } = snapshotEnv({ Site: { name: "x" } });
    const { ctx, settle } = makeCtx();
    maybePollRevision(env, ctx); // kvHydrated is false
    await settle();
    expect(getCalls()).toBe(0);
  });

  it("reloads the decofile when the KV revision changed", async () => {
    const initial = { Site: { name: "v1" } };
    const { env, store } = snapshotEnv(initial);
    await ensureBlocksHydrated(env);
    expect(loadBlocks()).toEqual(initial);

    // Simulate a publish from another isolate: KV now holds v2.
    const updated = { Site: { name: "v2" }, "pages-x": { path: "/x" } };
    store.set(SNAP, JSON.stringify(updated));
    store.set(REV, computeRevision(updated));

    const { ctx, settle } = makeCtx();
    maybePollRevision(env, ctx);
    await settle();
    expect(loadBlocks()).toEqual(updated);
  });

  it("throttles to one probe per interval", async () => {
    const { env, getCalls } = snapshotEnv({ Site: { name: "x" } });
    await ensureBlocksHydrated(env);
    const callsAfterHydrate = getCalls();

    const { ctx, settle } = makeCtx();
    maybePollRevision(env, ctx); // fires (revision unchanged → 1 get)
    maybePollRevision(env, ctx); // throttled → no get
    maybePollRevision(env, ctx); // throttled → no get
    await settle();

    // Exactly one extra getRevision() beyond the hydrate calls.
    expect(getCalls()).toBe(callsAfterHydrate + 1);
  });
});

describe("poll interval (KV reads per isolate)", () => {
  afterEach(() => vi.useRealTimers());

  it("defaults to 30 s and honors DECO_KV_POLL_INTERVAL_MS, with a 5 s floor", () => {
    expect(POLL_INTERVAL_MS).toBe(30_000);
    expect(getPollIntervalMs({})).toBe(30_000);
    expect(getPollIntervalMs({ DECO_KV_POLL_INTERVAL_MS: "60000" })).toBe(60_000);
    expect(getPollIntervalMs({ DECO_KV_POLL_INTERVAL_MS: 15_000 })).toBe(15_000);
    expect(getPollIntervalMs({ DECO_KV_POLL_INTERVAL_MS: "100" })).toBe(30_000);
    expect(getPollIntervalMs({ DECO_KV_POLL_INTERVAL_MS: "abc" })).toBe(30_000);
    expect(getPollIntervalMs({ DECO_KV_POLL_INTERVAL_MS: "300000" })).toBe(300_000);
    expect(getPollIntervalMs({ DECO_KV_POLL_INTERVAL_MS: "3000000" })).toBe(300_000);
    expect(getPollIntervalMs({ DECO_KV_POLL_INTERVAL_MS: "1e9" })).toBe(300_000);
  });

  it("probes the revision once per interval across many requests", async () => {
    vi.useFakeTimers();
    const { env, getCalls } = snapshotEnv({ Site: { name: "x" } });
    await ensureBlocksHydrated(env);
    const base = getCalls();
    for (let t = 0; t < 29; t++) {
      maybePollRevision(env);
      vi.advanceTimersByTime(1_000);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(getCalls()).toBe(base + 1); // 29 s of requests: a single probe
    vi.advanceTimersByTime(2_000);
    maybePollRevision(env);
    await vi.advanceTimersByTimeAsync(0);
    expect(getCalls()).toBe(base + 2);
  });

  it("refreshes cache:data-version once per interval, and the env override applies", async () => {
    vi.useFakeTimers();
    const { env, getCalls } = snapshotEnv(
      { Site: { name: "x" } },
      { DECO_KV_POLL_INTERVAL_MS: "60000" },
    );
    await getDataCacheVersion(env); // first read, awaited
    const base = getCalls();
    vi.advanceTimersByTime(45_000); // past the default, inside the override
    await getDataCacheVersion(env);
    await vi.advanceTimersByTimeAsync(0);
    expect(getCalls()).toBe(base);
    vi.advanceTimersByTime(20_000);
    await getDataCacheVersion(env);
    await vi.advanceTimersByTimeAsync(0);
    expect(getCalls()).toBe(base + 1);
  });
});

describe("sharing KV reads between the isolates of a data center", () => {
  /** The data center's copies. */
  let store: Map<string, Response>;
  beforeEach(async () => {
    store = new Map();
    vi.stubGlobal("caches", {
      default: {
        match: async (k: string) => store.get(k)?.clone(),
        put: async (k: string, r: Response) =>
          void store.set(k, new Response(await r.arrayBuffer(), { headers: r.headers })),
      },
    });
    // `crypto.subtle` runs on real time: have the addresses ready before the clock is fake.
    for (const k of [REV, "cache:data-version"]) await sharedEntry(["store", k], secret);
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const secret = "site-secret";
  const site = { DECO_SITE_NAME: "store", DECO_SITE_TOKEN: secret };
  /** A KV whose reads are listed by key. */
  function spyKV(env: { DECO_KV: KVNamespace }) {
    const reads: string[] = [];
    const get = env.DECO_KV.get;
    env.DECO_KV.get = (k, o) => {
      reads.push(k);
      return get(k, o);
    };
    return reads;
  }
  async function poll(env: Record<string, unknown>) {
    const { ctx, settle } = makeCtx();
    maybePollRevision(env, ctx);
    await settle();
  }
  /** Another isolate: same data center cache, no memory of its own. */
  async function newIsolate(env: Record<string, unknown>) {
    __resetKvHydrationStateForTests();
    await ensureBlocksHydrated(env);
  }

  it("a second isolate takes the revision and the data version from the first", async () => {
    const { env } = snapshotEnv({ Site: { name: "x" } }, site);
    await ensureBlocksHydrated(env);
    await poll(env);
    await getDataCacheVersion(env);
    await newIsolate(env);
    const reads = spyKV(env);
    await poll(env);
    expect(await getDataCacheVersion(env)).toBe("");
    expect(reads).toEqual([]);
  });

  it("a publish reaches an isolate through the copy another one refreshed", async () => {
    const { env, store } = snapshotEnv({ Site: { name: "v1" } }, site);
    await ensureBlocksHydrated(env);
    await poll(env);
    const updated = { Site: { name: "v2" } };
    store.set(SNAP, JSON.stringify(updated));
    store.set(REV, computeRevision(updated));

    vi.advanceTimersByTime(SHARED_TTL_MS);
    // The other isolate of the data center: reads KV, shares the new revision.
    await readShared({
      key: ["store", REV],
      secret,
      ttlMs: SHARED_TTL_MS,
      load: () => env.DECO_KV.get(REV),
    });
    const reads = spyKV(env);
    await poll(env);
    expect(loadBlocks()).toEqual(updated);
    expect(reads.filter((k) => k === SNAP)).toHaveLength(1);
  });

  it("never reads KV more than once per poll interval, even where the cache keeps nothing", async () => {
    vi.stubGlobal("caches", {
      default: { match: async () => undefined, put: async () => {} },
    });
    const { env } = snapshotEnv({ Site: { name: "x" } }, site);
    const reads = spyKV(env);
    await ensureBlocksHydrated(env); // reads the revision: the first of the 10
    for (let t = 0; t < 300; t++) {
      await poll(env);
      await getDataCacheVersion(env);
      vi.advanceTimersByTime(1_000);
    }
    expect(reads.filter((k) => k === REV)).toHaveLength(10);
    expect(reads.filter((k) => k === "cache:data-version")).toHaveLength(10);
  });

  it.each([
    ["DECO_SITE_NAME", { DECO_SITE_TOKEN: "s" }],
    ["DECO_SITE_TOKEN", { DECO_SITE_NAME: "store" }],
  ])("without %s nothing is shared", async (_, partial) => {
    const { env } = snapshotEnv({ Site: { name: "x" } }, partial);
    for (let isolate = 0; isolate < 2; isolate++) {
      await newIsolate(env);
      const reads = spyKV(env);
      await poll(env);
      await getDataCacheVersion(env);
      expect(reads).toEqual([REV, "cache:data-version"]);
    }
  });

  it("a request that arrives during the first data version read gets the version, not an empty one", async () => {
    const { env } = snapshotEnv({ Site: { name: "x" } }, site);
    const answers: ((v: string) => void)[] = [];
    env.DECO_KV.get = () => new Promise((resolve) => answers.push(resolve));
    const first = getDataCacheVersion(env);
    await vi.advanceTimersByTimeAsync(5);
    const second = getDataCacheVersion(env);
    await vi.advanceTimersByTimeAsync(5);
    for (const answer of answers) answer("7");
    expect(await Promise.all([first, second])).toEqual(["7", "7"]);
  });

  it("a cache that hangs takes nothing from the time KV has to answer", async () => {
    const hang = () => new Promise<never>(() => {});
    vi.stubGlobal("caches", { default: { match: hang, put: hang } });
    const { env } = snapshotEnv({ Site: { name: "x" } }, site);
    env.DECO_KV.get = () => new Promise((resolve) => setTimeout(() => resolve("7"), 900));
    const version = getDataCacheVersion(env);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await version).toBe("7");
  });

  it("a snapshot read that fails is retried once per poll interval, not on every probe", async () => {
    const { env, store } = snapshotEnv({ Site: { name: "v1" } }, site);
    await ensureBlocksHydrated(env);
    const updated = { Site: { name: "v2" } };
    store.set(SNAP, JSON.stringify(updated));
    store.set(REV, computeRevision(updated));
    const get = env.DECO_KV.get;
    let down = true;
    let snapshots = 0;
    env.DECO_KV.get = (k, o) => {
      if (k !== SNAP) return get(k, o);
      snapshots++;
      return down ? Promise.reject(new Error("kv down")) : get(k, o);
    };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.advanceTimersByTime(POLL_INTERVAL_MS); // the cold start read the revision just now
    for (let t = 0; t < POLL_INTERVAL_MS; t += PROBE_INTERVAL_MS) {
      await poll(env);
      vi.advanceTimersByTime(PROBE_INTERVAL_MS);
    }
    expect(snapshots).toBe(1);
    down = false;
    await poll(env);
    expect(loadBlocks()).toEqual(updated);
  });

  /** A cold start whose writes have finished, so the copies are there. */
  async function coldStart(env: Record<string, unknown>) {
    __resetKvHydrationStateForTests();
    setBlocks({ ...BUNDLED });
    const { ctx, settle } = makeCtx();
    await ensureBlocksHydrated(env, ctx);
    await settle();
  }

  it("a second cold isolate takes the whole content from the first, and reads no KV", async () => {
    // Longer than one chunk, with a surrogate pair at every possible cut.
    const blocks = { Site: { name: `x${"😀".repeat(200_000)}é` } };
    const { env } = snapshotEnv(blocks, site);
    const reads = spyKV(env);
    await coldStart(env);
    expect(reads).toEqual([REV, SNAP]);
    await coldStart(env);
    expect(reads).toEqual([REV, SNAP]);
    expect(loadBlocks()).toEqual(blocks);
    expect(getRevision()).toBe(computeRevision(blocks));
  });

  it("a cold isolate after a publish never takes the old content's copy", async () => {
    const { env, store: kv } = snapshotEnv({ Site: { name: "v1" } }, site);
    await coldStart(env);
    const updated = { Site: { name: "v2" } };
    kv.set(SNAP, JSON.stringify(updated));
    kv.set(REV, computeRevision(updated));
    vi.advanceTimersByTime(SHARED_TTL_MS);
    await coldStart(env);
    expect(loadBlocks()).toEqual(updated);
  });

  it("one warm isolate downloads a publish, the next takes its copy", async () => {
    const { env, store: kv } = snapshotEnv({ Site: { name: "v1" } }, site);
    await coldStart(env);
    const updated = { Site: { name: "v2" } };
    kv.set(SNAP, JSON.stringify(updated));
    kv.set(REV, computeRevision(updated));
    vi.advanceTimersByTime(POLL_INTERVAL_MS);
    const reads = spyKV(env);
    await poll(env);
    expect(loadBlocks()).toEqual(updated);
    // The other isolate: warm, still on v1.
    setBlocks({ Site: { name: "v1" } });
    vi.advanceTimersByTime(PROBE_INTERVAL_MS);
    await poll(env);
    expect(loadBlocks()).toEqual(updated);
    expect(reads).toEqual([REV, SNAP]);
  });

  it("a late copy of the revision never brings the old content back, a rollback does", async () => {
    const v1 = { Site: { name: "v1" } };
    const v2 = { Site: { name: "v2" } };
    const v3 = { Site: { name: "v3" } };
    const { env, store: kv } = snapshotEnv(v1, site);
    await coldStart(env);
    const publish = (blocks: Record<string, unknown>) => {
      kv.set(SNAP, JSON.stringify(blocks));
      kv.set(REV, computeRevision(blocks));
      vi.advanceTimersByTime(POLL_INTERVAL_MS);
    };
    for (const blocks of [v2, v3]) {
      publish(blocks);
      await poll(env);
      expect(loadBlocks()).toEqual(blocks);
    }
    // Another isolate, which had asked KV before both publishes, writes late.
    vi.advanceTimersByTime(SHARED_TTL_MS);
    await readShared({
      key: ["store", REV],
      secret,
      ttlMs: SHARED_TTL_MS,
      load: async () => computeRevision(v1),
    });
    await poll(env);
    expect(loadBlocks()).toEqual(v3);
    publish(v1);
    await poll(env);
    expect(loadBlocks()).toEqual(v1);
  });

  it("a truncated copy is a miss, not content", async () => {
    const blocks = { Site: { name: "x" } };
    const { env } = snapshotEnv(blocks, site);
    await coldStart(env);
    for (const [k, r] of store)
      if (r.headers.get("content-type") === "application/json") store.set(k, new Response("{}"));
    const reads = spyKV(env);
    await coldStart(env);
    expect(reads).toEqual([SNAP]);
    expect(loadBlocks()).toEqual(blocks);
  });

  it("content that is not the revision KV announces is served but not shared", async () => {
    const { env, store: kv } = snapshotEnv({ Site: { name: "x" } }, site);
    kv.set(REV, "newer");
    await coldStart(env);
    expect(loadBlocks()).toEqual({ Site: { name: "x" } });
    expect(store.size).toBe(1); // the revision only
  });

  it("a cache that hangs delays a cold start, never stops it", async () => {
    const hang = () => new Promise<never>(() => {});
    vi.stubGlobal("caches", { default: { match: hang, put: hang } });
    const blocks = { Site: { name: "x" } };
    const { env } = snapshotEnv(blocks, site);
    await sharedEntry(["store", SNAP, computeRevision(blocks)], secret);
    const { ctx } = makeCtx();
    const start = ensureBlocksHydrated(env, ctx);
    await vi.advanceTimersByTimeAsync(SHARED_CACHE_TIMEOUT_MS + COPY_TIMEOUT_MS);
    await start;
    expect(loadBlocks()).toEqual(blocks);
  });

  it("an older shared revision neither swaps the content nor downloads it on every probe", async () => {
    const { env } = snapshotEnv({ Site: { name: "v2" } }, site);
    await ensureBlocksHydrated(env);
    vi.advanceTimersByTime(SHARED_TTL_MS); // past the copy the cold start left
    const swapped = vi.fn();
    const off = onChange(swapped);
    const reads = spyKV(env);
    const stale = () =>
      readShared({
        key: ["store", REV],
        secret,
        ttlMs: SHARED_TTL_MS,
        load: async () => "older",
      });
    for (let t = 0; t < 2; t++) {
      await stale();
      await poll(env);
      vi.advanceTimersByTime(PROBE_INTERVAL_MS);
    }
    expect(reads.filter((k) => k === SNAP)).toHaveLength(1);
    expect(swapped).not.toHaveBeenCalled();
    if (typeof off === "function") off();
  });
});

// ---------------------------------------------------------------------------
// Bundles that ship no decofile (`decoVitePlugin({ fastDeploy: true })`)
//
// With the decofile stubbed out of the server bundle, KV is the ONLY source of
// content. The "warn and serve bundled" recovery would serve an EMPTY site —
// 200s with no pages, which get edge-cached and outlive the KV failure that
// caused them. These assert it fails loudly instead.
//
// The signal is the build-time `__DECO_BLOCKS_STUBBED__` define, NOT an empty
// in-memory map: draft overrides can make a stubbed bundle look populated, and
// a legitimately-empty decofile would look stubbed. Both are covered below.
// ---------------------------------------------------------------------------
declare global {
  // eslint-disable-next-line no-var
  var __DECO_BLOCKS_STUBBED__: boolean | undefined;
}

/** Simulates a build made with `fastDeploy: true`. */
function withStubbedBundle() {
  globalThis.__DECO_BLOCKS_STUBBED__ = true;
}

describe("ensureBlocksHydrated when the bundle ships no decofile", () => {
  beforeEach(() => {
    globalThis.__DECO_BLOCKS_STUBBED__ = undefined;
  });

  it("throws when the snapshot is missing instead of serving an empty site", async () => {
    withStubbedBundle();
    setBlocks({});
    const { kv } = makeKV(); // no decofile:<id> seeded
    const env = { DECO_KV: kv, DECO_FAST_DEPLOY: "1", DECO_DEPLOYMENT_ID: ID };

    await expect(ensureBlocksHydrated(env)).rejects.toThrow(/not found and this bundle ships no/);
  });

  it("throws when fast-deploy is off at runtime instead of serving {}", async () => {
    withStubbedBundle();
    setBlocks({});
    const { kv } = makeKV();

    await expect(ensureBlocksHydrated({})).rejects.toThrow(/fast-deploy is off/);
    await expect(ensureBlocksHydrated({ DECO_KV: kv })).rejects.toThrow(/fast-deploy is off/);
  });

  it("throws when the snapshot exists but is empty", async () => {
    // A seed that wrote `{}` would otherwise take the success branch, latch,
    // and serve the empty edge-cached site this guard exists to prevent.
    withStubbedBundle();
    setBlocks({});
    const { kv } = makeKV({ [SNAP]: "{}", [REV]: computeRevision({}) });

    await expect(
      ensureBlocksHydrated({ DECO_KV: kv, DECO_FAST_DEPLOY: "1", DECO_DEPLOYMENT_ID: ID }),
    ).rejects.toThrow(/is empty and this bundle ships no/);
  });

  it("throws when KV itself fails", async () => {
    withStubbedBundle();
    setBlocks({});
    const kv = {
      get: () => Promise.reject(new Error("KV unreachable")),
      put: () => Promise.resolve(),
      delete: () => Promise.resolve(),
    } as unknown as KVNamespace;

    await expect(
      ensureBlocksHydrated({ DECO_KV: kv, DECO_FAST_DEPLOY: "1", DECO_DEPLOYMENT_ID: ID }),
    ).rejects.toThrow(/KV unreachable/);
  });

  it("throws when no deployment id resolves", async () => {
    withStubbedBundle();
    setBlocks({});
    const { kv } = makeKV();

    await expect(ensureBlocksHydrated({ DECO_KV: kv, DECO_FAST_DEPLOY: "1" })).rejects.toThrow(
      /no deployment id/,
    );
  });

  it("is not rescued by a populated in-memory map (draft-preview overrides)", async () => {
    // `bindRequestDraft` composes overrides into loadBlocks() BEFORE hydration.
    // Inferring "has a fallback" from the map would latch here and then serve
    // the empty base decofile for the isolate's life.
    withStubbedBundle();
    setBlocks({ "pages-Draft": { name: "override" } });
    const { kv } = makeKV();

    await expect(
      ensureBlocksHydrated({ DECO_KV: kv, DECO_FAST_DEPLOY: "1", DECO_DEPLOYMENT_ID: ID }),
    ).rejects.toThrow(/not found and this bundle ships no/);
  });

  it("does not latch hydration on the fatal path, so the next request retries", async () => {
    withStubbedBundle();
    setBlocks({});
    const blocks = { Site: { name: "from-kv" } };
    const store = new Map<string, string>();
    const kv: KVNamespace = {
      get: (k) => Promise.resolve(store.get(k) ?? null),
      put: (k, v) => {
        store.set(k, v);
        return Promise.resolve();
      },
      delete: (k) => {
        store.delete(k);
        return Promise.resolve();
      },
    };
    const env = { DECO_KV: kv, DECO_FAST_DEPLOY: "1", DECO_DEPLOYMENT_ID: ID };

    // First request: snapshot absent → fatal.
    await expect(ensureBlocksHydrated(env)).rejects.toThrow();

    // Operator seeds it; the isolate must pick it up rather than stay empty.
    store.set(SNAP, JSON.stringify(blocks));
    store.set(REV, computeRevision(blocks));

    await expect(ensureBlocksHydrated(env)).resolves.toBeUndefined();
    expect(loadBlocks()).toEqual(blocks);
  });
});

describe("ensureBlocksHydrated when the bundle DOES ship a decofile (default)", () => {
  beforeEach(() => {
    globalThis.__DECO_BLOCKS_STUBBED__ = undefined;
  });

  it("warns and serves bundled when KV fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const kv = {
      get: () => Promise.reject(new Error("KV unreachable")),
      put: () => Promise.resolve(),
      delete: () => Promise.resolve(),
    } as unknown as KVNamespace;

    await expect(
      ensureBlocksHydrated({ DECO_KV: kv, DECO_FAST_DEPLOY: "1", DECO_DEPLOYMENT_ID: ID }),
    ).resolves.toBeUndefined();
    expect(loadBlocks()).toEqual(BUNDLED);
    expect(warn).toHaveBeenCalled();
  });

  it("does not 5xx a site whose bundled decofile is legitimately empty", async () => {
    // New site / missing blocks.gen.json. Before the build-time flag this
    // looked identical to a stubbed bundle and started failing requests.
    setBlocks({});
    const { kv } = makeKV(); // no snapshot seeded either

    await expect(
      ensureBlocksHydrated({ DECO_KV: kv, DECO_FAST_DEPLOY: "1", DECO_DEPLOYMENT_ID: ID }),
    ).resolves.toBeUndefined();
  });
});
