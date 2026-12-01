/**
 * Coverage for the shared SWR fetch cache — both the caching semantics
 * (fresh HIT / dedup / SWR stale-serve / cold MISS) AND the telemetry it now
 * emits (`deco.cache.requests` with `layer: "swr"` + `profile: <provider>`).
 * The whole point of this module is that instrumentation is automatic, so the
 * metric assertions are as load-bearing as the behavioral ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureMeter, type MeterAdapter } from "../middleware/observability";
import { bindCacheStorage, createMemoryCacheStorage } from "./cacheStorage";
import { createFetchCache } from "./fetchCache";
import { RequestContext } from "./requestContext";

interface Counter {
  name: string;
  value: number;
  labels?: Record<string, unknown>;
}

function captureMeter(): { adapter: MeterAdapter; counters: Counter[] } {
  const counters: Counter[] = [];
  const adapter: MeterAdapter = {
    counterInc(name, value, labels) {
      counters.push({ name, value: value ?? 1, labels });
    },
    histogramRecord() {},
  };
  return { adapter, counters };
}

const KNOBS = {
  maxEntries: 100,
  freshTtlMs: { success: 1000, notFound: 500, serverError: 0 },
  staleIfErrorMs: 10_000,
  inflightBackstopMs: 15_000,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

let counters: Counter[];

beforeEach(() => {
  const cap = captureMeter();
  counters = cap.counters;
  configureMeter(cap.adapter);
});

afterEach(() => {
  configureMeter({ counterInc: () => {} });
  vi.useRealTimers();
});

const statuses = () =>
  counters.filter((c) => c.name === "deco.cache.requests").map((c) => c.labels?.["status"]);

describe("createFetchCache — behavior", () => {
  it("cold call is a MISS, second call is a HIT with the cached body", async () => {
    const cache = createFetchCache({ provider: "vtex", ...KNOBS });
    let calls = 0;
    const doFetch = () => {
      calls++;
      return Promise.resolve(jsonResponse({ ok: true }));
    };

    const a = await cache.fetchWithCache("k", doFetch);
    const b = await cache.fetchWithCache("k", doFetch);

    expect(a).toEqual({ ok: true });
    expect(b).toEqual({ ok: true });
    expect(calls).toBe(1); // second served from cache
    expect(statuses()).toEqual(["MISS", "HIT"]);
  });

  it("dedups concurrent calls for the same key (one upstream, join = HIT)", async () => {
    const cache = createFetchCache({ provider: "vtex", ...KNOBS });
    let resolve!: (r: Response) => void;
    let calls = 0;
    const doFetch = () => {
      calls++;
      return new Promise<Response>((r) => {
        resolve = r;
      });
    };

    const p1 = cache.fetchWithCache("k", doFetch);
    const p2 = cache.fetchWithCache("k", doFetch);
    resolve(jsonResponse({ n: 1 }));
    const [a, b] = await Promise.all([p1, p2]);

    expect(a).toEqual({ n: 1 });
    expect(b).toEqual({ n: 1 });
    expect(calls).toBe(1); // only one upstream call
    expect(statuses()).toEqual(["MISS", "HIT"]);
  });

  it("serves stale within the SIE window (STALE-HIT) and revalidates in background", async () => {
    vi.useFakeTimers();
    const cache = createFetchCache({ provider: "vtex", ...KNOBS });
    let calls = 0;
    const doFetch = () => {
      calls++;
      return Promise.resolve(jsonResponse({ v: calls }));
    };

    await cache.fetchWithCache("k", doFetch); // MISS, caches { v: 1 }
    vi.setSystemTime(Date.now() + 1500); // past 1000ms fresh TTL, within SIE

    const stale = await cache.fetchWithCache("k", doFetch); // serves last-good
    expect(stale).toEqual({ v: 1 }); // stale body returned synchronously
    await vi.runAllTimersAsync(); // let background refresh settle

    expect(statuses()).toEqual(["MISS", "STALE-HIT"]);
    expect(calls).toBe(2); // background refresh ran
  });

  it("past the SIE window the entry is dropped and refetched (MISS again)", async () => {
    vi.useFakeTimers();
    const cache = createFetchCache({ provider: "vtex", ...KNOBS });
    const doFetch = () => Promise.resolve(jsonResponse({ ok: 1 }));

    await cache.fetchWithCache("k", doFetch); // MISS
    vi.setSystemTime(Date.now() + 1000 + 10_000 + 1); // past fresh + SIE
    await cache.fetchWithCache("k", doFetch); // too stale -> cold MISS

    expect(statuses()).toEqual(["MISS", "MISS"]);
  });
});

// The SWR window is not the stale-if-error window. With one window for both,
// the first read of a key nobody touched for hours got an answer up to the SIE
// window old (24 h for VTEX) on a healthy origin: a promotion that ended at
// midnight kept its price on the storefront in the morning.
describe("createFetchCache — past the SWR window", () => {
  const SWR = { ...KNOBS, staleWhileRevalidateMs: 2000 }; // fresh 1 s, SWR 2 s, SIE 10 s

  function upstream(...answers: Array<() => Promise<Response>>) {
    let calls = 0;
    const doFetch = () => {
      const answer = answers[Math.min(calls, answers.length - 1)]!;
      calls++;
      return answer();
    };
    return { doFetch, calls: () => calls };
  }

  it("a healthy origin answers in the foreground, not the old entry", async () => {
    vi.useFakeTimers();
    const cache = createFetchCache({ provider: "vtex", ...SWR });
    const vtex = upstream(
      () => Promise.resolve(jsonResponse({ price: 405 })),
      () => Promise.resolve(jsonResponse({ price: 899 })),
    );

    await cache.fetchWithCache("k", vtex.doFetch);
    vi.setSystemTime(Date.now() + 1000 + 2000 + 1); // past fresh + SWR, inside SIE

    expect(await cache.fetchWithCache("k", vtex.doFetch)).toEqual({ price: 899 });
    expect(await cache.fetchWithCache("k", vtex.doFetch)).toEqual({ price: 899 }); // stored
    expect(vtex.calls()).toBe(2);
    expect(statuses()).toEqual(["MISS", "MISS", "HIT"]);
  });

  it("inside the SWR window the old entry is still served at once", async () => {
    vi.useFakeTimers();
    const cache = createFetchCache({ provider: "vtex", ...SWR });
    const vtex = upstream(
      () => Promise.resolve(jsonResponse({ price: 405 })),
      () => Promise.resolve(jsonResponse({ price: 899 })),
    );

    await cache.fetchWithCache("k", vtex.doFetch);
    vi.setSystemTime(Date.now() + 1000 + 2000 - 1);

    expect(await cache.fetchWithCache("k", vtex.doFetch)).toEqual({ price: 405 });
    await vi.runAllTimersAsync();
    expect(statuses()).toEqual(["MISS", "STALE-HIT"]);
  });

  it.each([
    ["throws", () => Promise.reject(new Error("network"))],
    ["answers 5xx", () => Promise.resolve(jsonResponse({}, 503))],
    ["answers 429", () => Promise.resolve(jsonResponse({}, 429))],
  ])("falls back to the last-good entry when the origin %s", async (_, failing) => {
    vi.useFakeTimers();
    const cache = createFetchCache({ provider: "vtex", ...SWR });
    const vtex = upstream(() => Promise.resolve(jsonResponse({ price: 405 })), failing);

    await cache.fetchWithCache("k", vtex.doFetch);
    vi.setSystemTime(Date.now() + 1000 + 2000 + 1);

    expect(await cache.fetchWithCache("k", vtex.doFetch)).toEqual({ price: 405 });
    // The last-good entry is kept, not replaced by the error.
    expect(await cache.fetchWithCache("k", vtex.doFetch)).toEqual({ price: 405 });
    expect(statuses()).toEqual(["MISS", "STALE-ERROR", "STALE-ERROR"]);
  });

  it("joiners of a revalidation fall back too", async () => {
    vi.useFakeTimers();
    const cache = createFetchCache({ provider: "vtex", ...SWR });
    let fail!: (e: Error) => void;
    const vtex = upstream(
      () => Promise.resolve(jsonResponse({ price: 405 })),
      () => new Promise<Response>((_, reject) => (fail = reject)),
    );

    await cache.fetchWithCache("k", vtex.doFetch);
    vi.setSystemTime(Date.now() + 1000 + 2000 + 1);

    const owner = cache.fetchWithCache("k", vtex.doFetch);
    await vi.advanceTimersByTimeAsync(0);
    const joiner = cache.fetchWithCache("k", vtex.doFetch);
    await vi.advanceTimersByTimeAsync(0);
    fail(new Error("network"));

    expect(await owner).toEqual({ price: 405 });
    expect(await joiner).toEqual({ price: 405 });
    expect(vtex.calls()).toBe(2);
  });

  it("a request past the SWR window joins a background refresh still running", async () => {
    // A refresh started inside the SWR window is slow; a request then crosses
    // the window. It must join that refresh, not start a second fetch whose
    // answer the slower refresh could overwrite with older data stamped fresh.
    vi.useFakeTimers();
    const cache = createFetchCache({ provider: "vtex", ...SWR });
    let finishRefresh!: (r: Response) => void;
    const vtex = upstream(
      () => Promise.resolve(jsonResponse({ price: 405 })),
      () => new Promise<Response>((resolve) => (finishRefresh = resolve)),
      () => Promise.resolve(jsonResponse({ price: 999 })),
    );

    await cache.fetchWithCache("k", vtex.doFetch);
    vi.setSystemTime(Date.now() + 1000 + 2000 - 1); // inside the SWR window
    expect(await cache.fetchWithCache("k", vtex.doFetch)).toEqual({ price: 405 });

    vi.setSystemTime(Date.now() + 2); // past it, the refresh still running
    const crossing = cache.fetchWithCache("k", vtex.doFetch);
    await vi.advanceTimersByTimeAsync(0);
    finishRefresh(jsonResponse({ price: 899 }));

    expect(await crossing).toEqual({ price: 899 });
    expect(vtex.calls()).toBe(2); // the crossing request made no fetch of its own
    expect(await cache.fetchWithCache("k", vtex.doFetch)).toEqual({ price: 899 });
  });

  it("defaults the SWR window to the success TTL and never exceeds the SIE window", async () => {
    vi.useFakeTimers();
    const vtex = upstream(() => Promise.resolve(jsonResponse({ v: 1 })));

    const byDefault = createFetchCache({ provider: "default", ...KNOBS }); // SWR = 1 s
    await byDefault.fetchWithCache("k", vtex.doFetch);
    vi.setSystemTime(Date.now() + 1000 + 1000 + 1);
    await byDefault.fetchWithCache("k", vtex.doFetch);

    const clamped = createFetchCache({
      provider: "clamped",
      ...KNOBS,
      staleWhileRevalidateMs: 60_000, // above SIE: clamped to 10 s
    });
    await clamped.fetchWithCache("k", vtex.doFetch);
    vi.setSystemTime(Date.now() + 1000 + 10_000 + 1);
    await clamped.fetchWithCache("k", vtex.doFetch);

    expect(statuses()).toEqual(["MISS", "MISS", "MISS", "MISS"]);
  });

  it("a per-call swrMs overrides the instance window", async () => {
    vi.useFakeTimers();
    const cache = createFetchCache({ provider: "vtex", ...SWR });
    const vtex = upstream(() => Promise.resolve(jsonResponse({ v: 1 })));

    await cache.fetchWithCache("k", vtex.doFetch, { swrMs: 5000 });
    vi.setSystemTime(Date.now() + 1000 + 4000);
    await cache.fetchWithCache("k", vtex.doFetch, { swrMs: 5000 });
    await vi.runAllTimersAsync();

    expect(statuses()).toEqual(["MISS", "STALE-HIT"]);
  });
});

describe("createFetchCache — providers", () => {
  it("isolates providers — distinct instances never share entries", async () => {
    const vtex = createFetchCache({ provider: "vtex", ...KNOBS });
    const magento = createFetchCache({ provider: "magento", ...KNOBS });
    await vtex.fetchWithCache("k", () => Promise.resolve(jsonResponse({ p: "vtex" })));
    const fromMagento = await magento.fetchWithCache("k", () =>
      Promise.resolve(jsonResponse({ p: "magento" })),
    );
    expect(fromMagento).toEqual({ p: "magento" }); // magento MISS, not vtex's entry
  });
});

describe("createFetchCache — telemetry labels", () => {
  it("stamps layer=swr and provider=<provider> on every emit (profile stays unset)", async () => {
    const cache = createFetchCache({ provider: "magento", ...KNOBS });
    await cache.fetchWithCache("k", () => Promise.resolve(jsonResponse({})));
    const emitted = counters.filter((c) => c.name === "deco.cache.requests");
    expect(emitted.length).toBe(1);
    expect(emitted[0]?.labels?.["layer"]).toBe("swr");
    expect(emitted[0]?.labels?.["provider"]).toBe("magento");
    // profile is reserved for the edge layer's page-type — must NOT be set here.
    expect(emitted[0]?.labels?.["profile"]).toBeUndefined();
    expect(emitted[0]?.labels?.["status"]).toBe("MISS");
  });

  it("is a no-op with no meter configured (never throws)", async () => {
    configureMeter({ counterInc: () => {} });
    const cache = createFetchCache({ provider: "vtex", ...KNOBS });
    await expect(
      cache.fetchWithCache("k", () => Promise.resolve(jsonResponse({}))),
    ).resolves.toEqual({});
  });
});

describe("createFetchCache — shared storage scope", () => {
  const pending: Promise<unknown>[] = [];
  const bind = <T>(
    storage: ReturnType<typeof createMemoryCacheStorage>,
    scope: string,
    dataScope: string | undefined,
    fn: () => Promise<T>,
  ) =>
    RequestContext.run(new Request("https://site.test/"), () => {
      bindCacheStorage({ storage, scope, dataScope, waitUntil: (w) => pending.push(w) });
      return fn();
    });
  const flush = () => Promise.all(pending.splice(0));

  // A fresh cache instance per "deploy" so the local tier can't answer.
  async function acrossDeploy(dataScope: string | undefined) {
    const storage = createMemoryCacheStorage();
    let calls = 0;
    const doFetch = () => {
      calls++;
      return Promise.resolve(jsonResponse({ ok: true }));
    };
    const before = createFetchCache({ provider: "vtex", ...KNOBS });
    await bind(storage, "site:build-A", dataScope, () => before.fetchWithCache("k", doFetch));
    await flush();
    const after = createFetchCache({ provider: "vtex", ...KNOBS });
    const body = await bind(storage, "site:build-B", dataScope, () =>
      after.fetchWithCache("k", doFetch),
    );
    await flush();
    return { body, calls };
  }

  it("survives a build change when dataScope is bound", async () => {
    expect(await acrossDeploy("site:data:")).toEqual({ body: { ok: true }, calls: 1 });
  });

  it("misses after a build change without dataScope", async () => {
    expect(await acrossDeploy(undefined)).toEqual({ body: { ok: true }, calls: 2 });
  });
});

// Workers cancels a request's I/O AND timers when its client disconnects. A
// flight whose owner was cancelled never settles, so its own backstop timer
// never fires either — every caller that joined it used to hang for the life
// of the isolate (CPU ~0, wall 100s → 524). Simulated here: the owner's fetch
// never resolves and its timers are swallowed while it arms them.
describe("fetchCache — cancelled owner", () => {
  it("a joiner recovers on its own timer instead of hanging on the dead slot", async () => {
    const fc = createFetchCache({
      provider: "cancelled-owner",
      maxEntries: 10,
      freshTtlMs: { success: 60_000, notFound: 0, serverError: 0 },
      staleIfErrorMs: 0,
      inflightBackstopMs: 100,
    });
    let calls = 0;
    const doFetch = () =>
      ++calls === 1
        ? new Promise<Response>(() => {})
        : Promise.resolve(Response.json({ ok: true }));

    const realSetTimeout = globalThis.setTimeout;
    (globalThis as { setTimeout: unknown }).setTimeout = () => 0;
    try {
      void fc.fetchWithCache("k", doFetch);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }

    const res = await Promise.race([
      fc.fetchWithCache("k", doFetch),
      new Promise((r) => setTimeout(() => r("HUNG"), 2_000)),
    ]);
    expect(res).toEqual({ ok: true });
    expect(calls).toBe(2);
  });

  it("a joiner that stalls is counted once, by its retry, not as a HIT too", async () => {
    const { adapter, counters } = captureMeter();
    configureMeter(adapter);
    try {
      const fc = createFetchCache({
        provider: "stalled-joiner",
        maxEntries: 10,
        freshTtlMs: { success: 60_000, notFound: 0, serverError: 0 },
        staleIfErrorMs: 0,
        inflightBackstopMs: 100,
      });
      let calls = 0;
      const doFetch = () =>
        ++calls === 1
          ? new Promise<Response>(() => {})
          : Promise.resolve(Response.json({ ok: true }));

      const realSetTimeout = globalThis.setTimeout;
      (globalThis as { setTimeout: unknown }).setTimeout = () => 0;
      try {
        void fc.fetchWithCache("k", doFetch);
      } finally {
        globalThis.setTimeout = realSetTimeout;
      }
      counters.length = 0;

      await fc.fetchWithCache("k", doFetch);
      const decisions = counters
        .filter(
          (c) => c.name === "deco.cache.requests" && c.labels?.["provider"] === "stalled-joiner",
        )
        .map((c) => c.labels?.["status"]);
      expect(decisions).toEqual(["MISS"]);
    } finally {
      configureMeter({ counterInc: () => {} });
    }
  });
});
