// @vitest-environment node

import { setBlocks } from "@decocms/blocks/cms";
import { clearLoaderCache } from "@decocms/blocks/sdk/cachedLoader";
import { type CacheKVNamespace, createKVCacheStorage } from "@decocms/blocks/sdk/cacheStorage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDecoWorkerEntry } from "./workerEntry";

// A CMS publish changes the decofile revision. By default the response cache
// is keyed by it, so every page starts cold after any publish. With
// `responseCacheAcrossRevisions`, an entry from the previous revision is served
// once as STALE while the page re-renders, then the new content is fresh.

function makeKV(): CacheKVNamespace {
  const values = new Map<string, string>();
  return {
    get: async (key) => values.get(key) ?? null,
    put: async (key, value) => {
      values.set(key, value);
    },
    delete: async (key) => {
      values.delete(key);
    },
  };
}

const jobs: Promise<unknown>[] = [];
const ctx = { waitUntil: (w: Promise<unknown>) => jobs.push(w), passThroughOnException() {} };
async function flush() {
  while (jobs.length) await Promise.all(jobs.splice(0));
}

const baseOptions = {
  observability: false as const,
  outboundUserAgent: false as const,
  geoCacheKey: "off" as const,
  buildSegment: () => ({ device: "desktop" as const }),
  cacheStorage: (bindings: Record<string, unknown>) =>
    createKVCacheStorage(bindings.CACHE as CacheKVNamespace),
};
const env = () => ({ CACHE: makeKV(), BUILD_HASH: "build-A" });

const page = (path: string) =>
  new Request(`https://shop.test${path}`, { headers: { accept: "text/html" } });
const post = () =>
  new Request("https://shop.test/_serverFn/abc123", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ data: { component: "Shelf", pageUrl: "https://shop.test/produtos" } }),
  });

/** An origin whose body says which revision rendered it. */
function origin(kind: "html" | "serverFn" = "html") {
  let revision = "rev-1";
  const fetch = vi.fn(
    async () =>
      new Response(`${kind} rendered at ${revision}`, {
        headers:
          kind === "html"
            ? { "content-type": "text/html" }
            : { "content-type": "application/json", "X-Deco-Cacheable": "true" },
      }),
  );
  return {
    fetch,
    publish(next: string) {
      revision = next;
      setBlocks({ home: { revision: next } }, next);
    },
  };
}

let clockOffsetMs = 0;

beforeEach(() => {
  clearLoaderCache();
  clockOffsetMs = 0;
  const realNow = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + clockOffsetMs);
  setBlocks({ home: { revision: "rev-1" } }, "rev-1");
});

afterEach(() => vi.restoreAllMocks());

describe("response cache across CMS revisions", () => {
  it("off (default): a publish empties the cache — the next request is a MISS", async () => {
    const o = origin();
    const bindings = env();
    const worker = createDecoWorkerEntry(o, baseOptions);

    await worker.fetch(page("/produtos"), bindings, ctx);
    await flush();
    o.publish("rev-2");

    const res = await worker.fetch(page("/produtos"), bindings, ctx);
    expect(res.headers.get("X-Cache")).toBe("MISS");
    expect(await res.text()).toBe("html rendered at rev-2");
  });

  it("on: the previous revision is served once as STALE, then the new one is fresh", async () => {
    const o = origin();
    const bindings = env();
    const worker = createDecoWorkerEntry(o, { ...baseOptions, responseCacheAcrossRevisions: true });

    await worker.fetch(page("/produtos"), bindings, ctx);
    await flush();
    clockOffsetMs = 10_000;
    const same = await worker.fetch(page("/produtos"), bindings, ctx);
    expect(same.headers.get("X-Cache")).toBe("HIT");
    expect(same.headers.get("X-Cache-Revision")).toBeNull();

    o.publish("rev-2");
    clockOffsetMs = 20_000; // still inside listing's freshness: a revision change is never fresh
    const stale = await worker.fetch(page("/produtos"), bindings, ctx);
    expect(stale.headers.get("X-Cache")).toBe("STALE-HIT");
    expect(stale.headers.get("X-Cache-Revision")).toBe("stale");
    expect(await stale.text()).toBe("html rendered at rev-1");
    await flush();
    expect(o.fetch).toHaveBeenCalledTimes(2);

    clockOffsetMs = 30_000;
    const fresh = await worker.fetch(page("/produtos"), bindings, ctx);
    expect(fresh.headers.get("X-Cache")).toBe("HIT");
    expect(await fresh.text()).toBe("html rendered at rev-2");
  });

  it("the env var turns it on for one site; the option wins over it", async () => {
    const o = origin();
    const onByEnv = { ...env(), DECO_RESPONSE_CACHE_ACROSS_REVISIONS: "1" };
    const worker = createDecoWorkerEntry(o, baseOptions);
    await worker.fetch(page("/produtos"), onByEnv, ctx);
    await flush();
    o.publish("rev-2");
    const stale = await worker.fetch(page("/produtos"), onByEnv, ctx);
    expect(stale.headers.get("X-Cache")).toBe("STALE-HIT");
    await stale.text(); // the background re-render starts once the body went out
    await flush();

    const forcedOff = createDecoWorkerEntry(o, {
      ...baseOptions,
      responseCacheAcrossRevisions: false,
    });
    const bindings = { ...env(), DECO_RESPONSE_CACHE_ACROSS_REVISIONS: "1" };
    await forcedOff.fetch(page("/produtos"), bindings, ctx);
    await flush();
    o.publish("rev-3");
    expect((await forcedOff.fetch(page("/produtos"), bindings, ctx)).headers.get("X-Cache")).toBe(
      "MISS",
    );
  });

  it("on: an entry past the SWR window is a MISS after a publish, as before", async () => {
    const o = origin();
    const bindings = env();
    const worker = createDecoWorkerEntry(o, { ...baseOptions, responseCacheAcrossRevisions: true });

    await worker.fetch(page("/produtos"), bindings, ctx);
    await flush();
    o.publish("rev-2");
    clockOffsetMs = 3 * 60 * 60 * 1000; // past fresh + SWR of every profile

    const res = await worker.fetch(page("/produtos"), bindings, ctx);
    expect(res.headers.get("X-Cache")).toBe("MISS");
    expect(await res.text()).toBe("html rendered at rev-2");
  });

  it("on: POST server-fn data from the previous revision is STALE, not a HIT", async () => {
    const o = origin("serverFn");
    const bindings = env();
    const worker = createDecoWorkerEntry(o, { ...baseOptions, responseCacheAcrossRevisions: true });

    await worker.fetch(post(), bindings, ctx);
    await flush();
    o.publish("rev-2");
    clockOffsetMs = 10_000;

    const stale = await worker.fetch(post(), bindings, ctx);
    expect(stale.headers.get("X-Cache")).toBe("STALE-HIT");
    expect(await stale.text()).toBe("serverFn rendered at rev-1");
    await flush();

    clockOffsetMs = 20_000;
    const fresh = await worker.fetch(post(), bindings, ctx);
    expect(fresh.headers.get("X-Cache")).toBe("HIT");
    expect(await fresh.text()).toBe("serverFn rendered at rev-2");
  });
});
