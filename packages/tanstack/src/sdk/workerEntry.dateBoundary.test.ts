// @vitest-environment node

import { setBlocks } from "@decocms/blocks/cms";
import { clearLoaderCache } from "@decocms/blocks/sdk/cachedLoader";
import { type CacheKVNamespace, createKVCacheStorage } from "@decocms/blocks/sdk/cacheStorage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cacheHeadersUntilDateBoundary, clampCacheControl } from "./dateBoundaryCache";
import { createDecoWorkerEntry } from "./workerEntry";

// A campaign scheduled for 23:59 must flip at 23:59. Measured on a production
// store before this: a site-global tip bar flipped 16 min late on desktop, the
// home page's edge copy (900 s fresh) having been rendered just before the
// boundary. A copy rendered before a boundary that has since passed is neither
// fresh nor stale; the browser's copy does not outlive the boundary either.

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

const options = {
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

let clockOffsetMs = 0;
let T0 = 0;
/** One date matcher ending 60 s from T0: inside `listing`'s 120 s of freshness. */
const BOUNDARY_IN_MS = 60_000;

beforeEach(() => {
  clearLoaderCache();
  clockOffsetMs = 0;
  const realNow = Date.now.bind(Date);
  T0 = realNow();
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + clockOffsetMs);
  setBlocks({
    campaign: {
      __resolveType: "website/matchers/date.ts",
      end: new Date(T0 + BOUNDARY_IN_MS).toISOString(),
    },
  });
});

afterEach(() => vi.restoreAllMocks());

describe("HTML edge cache × date-matcher boundary", () => {
  const origin = () => ({
    fetch: vi.fn(
      async () => new Response("<html>page</html>", { headers: { "content-type": "text/html" } }),
    ),
  });

  it("a copy rendered before the boundary is a MISS right after it, though still fresh", async () => {
    const o = origin();
    const bindings = env();
    const worker = createDecoWorkerEntry(o, options);

    await worker.fetch(page("/produtos"), bindings, ctx);
    await flush();

    clockOffsetMs = 30_000;
    expect((await worker.fetch(page("/produtos"), bindings, ctx)).headers.get("X-Cache")).toBe(
      "HIT",
    );

    clockOffsetMs = BOUNDARY_IN_MS + 1_000; // past the boundary, inside fresh=120 s
    const after = await worker.fetch(page("/produtos"), bindings, ctx);
    expect(after.headers.get("X-Cache")).toBe("MISS");
    expect(after.headers.get("X-Cache-Reason")).toBe("date-boundary");
    await flush();
    expect(o.fetch).toHaveBeenCalledTimes(2);

    clockOffsetMs = BOUNDARY_IN_MS + 2_000;
    expect((await worker.fetch(page("/produtos"), bindings, ctx)).headers.get("X-Cache")).toBe(
      "HIT",
    );
  });

  it("not a STALE-HIT either: the old variant is not served once more", async () => {
    const o = origin();
    const bindings = env();
    const worker = createDecoWorkerEntry(o, options);

    await worker.fetch(page("/produtos"), bindings, ctx);
    await flush();

    clockOffsetMs = 200_000; // inside listing's SWR window, past the boundary
    const res = await worker.fetch(page("/produtos"), bindings, ctx);
    expect(res.headers.get("X-Cache")).toBe("MISS");
  });

  it("a render that straddles the boundary is aged from when it started", async () => {
    const bindings = env();
    const straddling = {
      fetch: vi.fn(async () => {
        clockOffsetMs = BOUNDARY_IN_MS + 500; // the render crosses the boundary
        return new Response("<html>old variant</html>", {
          headers: { "content-type": "text/html" },
        });
      }),
    };
    clockOffsetMs = BOUNDARY_IN_MS - 500;
    const worker = createDecoWorkerEntry(straddling, options);
    await worker.fetch(page("/produtos"), bindings, ctx);
    await flush();

    clockOffsetMs = BOUNDARY_IN_MS + 1_000;
    expect((await worker.fetch(page("/produtos"), bindings, ctx)).headers.get("X-Cache")).toBe(
      "MISS",
    );
  });

  it("cuts the browser's max-age / stale-while-revalidate at the boundary", async () => {
    const worker = createDecoWorkerEntry(origin(), options);
    const res = await worker.fetch(page("/produtos"), env(), ctx);
    // listing: browser max-age=30, stale-while-revalidate=300; boundary in 60 s.
    const cc = res.headers.get("Cache-Control") ?? "";
    expect(cc).toContain("max-age=30");
    // 60 s minus the few ms the request took, floored: 29 or 30.
    expect(cc).toMatch(/stale-while-revalidate=(29|30)\b/);
  });
});

describe("POST server fn edge cache × date-matcher boundary", () => {
  it("a copy rendered before the boundary is a MISS right after it", async () => {
    const o = {
      fetch: vi.fn(
        async () =>
          new Response("section", {
            headers: { "content-type": "application/json", "X-Deco-Cacheable": "true" },
          }),
      ),
    };
    const bindings = env();
    const worker = createDecoWorkerEntry(o, options);

    await worker.fetch(post(), bindings, ctx);
    await flush();
    clockOffsetMs = 30_000;
    expect((await worker.fetch(post(), bindings, ctx)).headers.get("X-Cache")).toBe("HIT");

    clockOffsetMs = BOUNDARY_IN_MS + 1_000;
    expect((await worker.fetch(post(), bindings, ctx)).headers.get("X-Cache")).toBe("MISS");
    await flush();
    expect(o.fetch).toHaveBeenCalledTimes(2);
  });
});

describe("clampCacheControl", () => {
  const HOME =
    "public, max-age=120, s-maxage=900, stale-while-revalidate=1800, stale-if-error=7200";

  it("leaves the header alone when the window fits before the boundary", () => {
    expect(clampCacheControl(HOME, 5_000)).toBeNull();
    expect(clampCacheControl(HOME, 1_920)).toBeNull();
  });

  it("shortens stale-while-revalidate, then max-age, to end at the boundary", () => {
    expect(clampCacheControl(HOME, 600)).toBe(
      "public, max-age=120, s-maxage=900, stale-while-revalidate=480, stale-if-error=7200",
    );
    expect(clampCacheControl(HOME, 60)).toBe(
      "public, max-age=60, s-maxage=900, stale-if-error=7200",
    );
    expect(clampCacheControl(HOME, -3)).toBe(
      "public, max-age=0, s-maxage=900, stale-if-error=7200",
    );
  });

  it("ignores private or max-age-less headers", () => {
    expect(clampCacheControl("private, no-cache, no-store, must-revalidate", 10)).toBeNull();
    expect(clampCacheControl("public, s-maxage=60", 10)).toBeNull();
  });

  it("cacheHeadersUntilDateBoundary: profile headers untouched without a boundary ahead", () => {
    const now = Date.parse("2026-12-01T00:00:00Z");
    expect(cacheHeadersUntilDateBoundary("static", now, [])["Cache-Control"]).toContain(
      "max-age=120",
    );
    expect(cacheHeadersUntilDateBoundary("static", now, [now + 60_000])["Cache-Control"]).toContain(
      "max-age=60",
    );
  });
});
