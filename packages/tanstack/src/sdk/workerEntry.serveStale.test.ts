// @vitest-environment node

import { setBlocks } from "@decocms/blocks/cms";
import { clearLoaderCache } from "@decocms/blocks/sdk/cachedLoader";
import { type CacheKVNamespace, createKVCacheStorage } from "@decocms/blocks/sdk/cacheStorage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDecoWorkerEntry, withoutStaleDirectives } from "./workerEntry";

// `serveStale`: a site can keep data whose age matters (prices and stock the
// browser reads) out of every stale window, the Worker's and the browser's,
// while it stays cacheable for `fresh`.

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

const base = {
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

/** `listing` is fresh=120s, swr=900s: +200s lands inside the SWR window. */
let clockOffsetMs = 0;
const INSIDE_SWR_MS = 200_000;

beforeEach(() => {
  clearLoaderCache();
  setBlocks({});
  clockOffsetMs = 0;
  const realNow = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + clockOffsetMs);
});
afterEach(() => vi.restoreAllMocks());

describe("serveStale", () => {
  it("answers a copy past fresh as a MISS, without stale directives", async () => {
    let status = 200;
    const origin = {
      fetch: vi.fn(
        async (req: Request) =>
          new Response(`<html>${req.url}</html>`, {
            status,
            headers: { "content-type": "text/html" },
          }),
      ),
    };
    const bindings = env();
    const worker = createDecoWorkerEntry(origin, {
      ...base,
      serveStale: (url) => !url.pathname.startsWith("/precos"),
    });

    const first = await worker.fetch(page("/precos"), bindings, ctx);
    await first.text();
    await flush();
    const cc = first.headers.get("Cache-Control") ?? "";
    expect(cc).toMatch(/max-age=/);
    expect(cc).not.toMatch(/stale-while-revalidate|stale-if-error/);

    const hit = await worker.fetch(page("/precos"), bindings, ctx);
    expect(hit.headers.get("X-Cache")).toBe("HIT");
    expect(hit.headers.get("Cache-Control") ?? "").not.toMatch(/stale-/);
    await hit.text();

    clockOffsetMs = INSIDE_SWR_MS;
    const past = await worker.fetch(page("/precos"), bindings, ctx);
    expect(past.headers.get("X-Cache")).toBe("MISS");
    await past.text();
    expect(origin.fetch).toHaveBeenCalledTimes(2);

    // Past fresh with the origin failing: the error, not the old copy.
    await flush();
    clockOffsetMs = INSIDE_SWR_MS * 2;
    status = 503;
    const failing = await worker.fetch(page("/precos"), bindings, ctx);
    expect(failing.headers.get("X-Cache")).not.toBe("STALE-ERROR");
    expect(failing.status).toBe(503);
  });

  it("leaves every other request as before", async () => {
    const origin = {
      fetch: vi.fn(
        async (req: Request) =>
          new Response(`<html>${req.url}</html>`, { headers: { "content-type": "text/html" } }),
      ),
    };
    const bindings = env();
    const worker = createDecoWorkerEntry(origin, {
      ...base,
      serveStale: (url) => !url.pathname.startsWith("/precos"),
    });
    const first = await worker.fetch(page("/produtos"), bindings, ctx);
    expect(first.headers.get("Cache-Control") ?? "").toMatch(/stale-while-revalidate/);
    await first.text();
    await flush();
    clockOffsetMs = INSIDE_SWR_MS;
    const stale = await worker.fetch(page("/produtos"), bindings, ctx);
    expect(stale.headers.get("X-Cache")).toBe("STALE-HIT");
    await stale.text();
  });

  it("strips only the stale directives", () => {
    expect(
      withoutStaleDirectives(
        "public, max-age=30, s-maxage=120, stale-while-revalidate=300, stale-if-error=1800",
      ),
    ).toBe("public, max-age=30, s-maxage=120");
    expect(withoutStaleDirectives("private, no-store")).toBe("private, no-store");
  });
});
