import type { Client } from "@decocms/blocks";
import { matchRoute } from "@decocms/blocks";
import { describe, expect, it, vi } from "vitest";
import {
  compileRedirects,
  indexOf,
  pathKey,
  redirectIndexKey,
  redirectSetHash,
  redirectSetKey,
  redirectsIndexId,
} from "../redirectsKv/format.ts";
import { createKvRedirects, type EdgeCache, edgeCacheUrl } from "./kvRedirects.ts";

const VERSION = "abc123";

const RULES = [
  { from: "/old", to: "/new", permanent: true },
  { from: "/old?map=ft", to: "/scoped", permanent: true },
  { from: "/blog/:slug", to: "/news/:slug" },
  { from: "/blog/featured", to: "/featured", status: 308 },
  { redirect: { from: "/legacy", to: "/modern", type: "permanent" } },
  { from: "/keep-query", to: "/kept", discardQueryParameters: true },
  { from: "/old", to: "/second-wins-never" },
  { from: "/files/*", to: "/archive/*" },
  { from: "/caf%C3%A9", to: "/coffee" },
  { from: "/p/:id?cc=1", to: "/q/:id" },
  { from: "/p/7?cc=1", to: "/seven" },
];

/** A KV holding what the sync writes for `rules`, and the reads it served. */
async function kvFor(rules: unknown[]) {
  const compiled = compileRedirects(rules);
  const set = await redirectSetHash(compiled.exact);
  const store = new Map<string, string>();
  for (const [path, rule] of compiled.exact)
    store.set(redirectSetKey(set, path), JSON.stringify(rule));
  store.set(redirectIndexKey(redirectsIndexId(VERSION)), JSON.stringify(indexOf(set, compiled)));
  const reads: string[] = [];
  const kv = {
    get: vi.fn(async (key: string) => {
      reads.push(key);
      return store.get(key) ?? null;
    }),
  };
  return { kv, reads, set };
}

function fakeClient(version: string | null, rules: unknown[] = RULES) {
  const redirects = vi.fn(async () => [rules, null] as const);
  const client = {
    [Symbol.for("decocms.blocks.client.redirectsVersion")]: async () => [version, null] as const,
    redirects,
  } as unknown as Client;
  return { client, redirects };
}

/** What `matchRoute` answers over the whole block: the reference. */
function reference(url: string) {
  const m = matchRoute(new URL(url), { routes: [], redirects: RULES as never });
  return m.kind === "redirect" ? m : null;
}

const URLS = [
  "https://s.com/old",
  "https://s.com/old/",
  "https://s.com/old?map=ft",
  "https://s.com/old?map=c",
  "https://s.com/blog/hello",
  "https://s.com/blog/featured",
  "https://s.com/legacy?utm=1",
  "https://s.com/keep-query?x=1",
  "https://s.com/files/a/b",
  "https://s.com/caf%C3%A9",
  "https://s.com/nothing",
  "https://s.com/OLD",
  "https://s.com/old?map=ft&x=1",
  "https://s.com/blog/hello?x=1",
  "https://s.com/p/3?cc=1",
  "https://s.com/p/7?cc=1",
  "https://s.com/p/7?cc=2",
];

describe("KV redirects", () => {
  it("answer every URL as matchRoute over the whole block does", async () => {
    const { kv } = await kvFor(RULES);
    const { client, redirects } = fakeClient(VERSION);
    const kvRedirects = createKvRedirects();
    for (const url of URLS) {
      const result = await kvRedirects.find(new URL(url), client, { DECO_KV: kv });
      expect(result.kind, url).toBe("kv");
      expect(result.kind === "kv" ? result.match : undefined, url).toEqual(reference(url));
    }
    expect(redirects).not.toHaveBeenCalled();
    expect(kvRedirects.active).toBe(true);
  });

  it("read the index once per isolate and a rule key only for a path in it", async () => {
    const { kv, reads, set } = await kvFor(RULES);
    const { client } = fakeClient(VERSION);
    const kvRedirects = createKvRedirects();
    await kvRedirects.find(new URL("https://s.com/nothing"), client, { DECO_KV: kv });
    await kvRedirects.find(new URL("https://s.com/also-nothing"), client, { DECO_KV: kv });
    await kvRedirects.find(new URL("https://s.com/old"), client, { DECO_KV: kv });
    await kvRedirects.find(new URL("https://s.com/old"), client, { DECO_KV: kv });
    expect(reads).toEqual([
      redirectIndexKey(redirectsIndexId(VERSION)),
      redirectSetKey(set, "/old"),
    ]);
  });

  it("fall back to the block, warning once, when the version isn't synced", async () => {
    const { kv } = await kvFor(RULES);
    const { client } = fakeClient("not-synced");
    const warn = vi.fn();
    const kvRedirects = createKvRedirects({}, { warn });
    const url = new URL("https://s.com/old");
    expect(await kvRedirects.find(url, client, { DECO_KV: kv })).toEqual({ kind: "fallback" });
    expect(await kvRedirects.find(url, client, { DECO_KV: kv })).toEqual({ kind: "fallback" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(kvRedirects.active).toBe(false);
  });

  it("serve no redirect when whenMissing is none", async () => {
    const { client } = fakeClient(VERSION);
    const kvRedirects = createKvRedirects({ whenMissing: "none" }, { warn: () => {} });
    expect(await kvRedirects.find(new URL("https://s.com/old"), client, {})).toEqual({
      kind: "kv",
      match: null,
    });
  });

  it("fall back without a warning for content with no stored version (local, draft)", async () => {
    const { client } = fakeClient(null);
    const warn = vi.fn();
    const kvRedirects = createKvRedirects({}, { warn });
    expect(await kvRedirects.find(new URL("https://s.com/old"), client, {})).toEqual({
      kind: "fallback",
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("read another binding when told to", async () => {
    const { kv } = await kvFor(RULES);
    const { client } = fakeClient(VERSION);
    const kvRedirects = createKvRedirects({ binding: "REDIRECTS" });
    const result = await kvRedirects.find(new URL("https://s.com/old"), client, { REDIRECTS: kv });
    expect(result).toMatchObject({ kind: "kv", match: { location: "/new", status: 301 } });
  });

  it("serve no redirect, without the block, when a read fails or times out", async () => {
    vi.useFakeTimers();
    try {
      const { client, redirects } = fakeClient(VERSION);
      const kvRedirects = createKvRedirects();
      const hung = { get: () => new Promise<string | null>(() => {}) };
      const pending = kvRedirects.find(new URL("https://s.com/old"), client, { DECO_KV: hung });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await pending).toEqual({ kind: "kv", match: null });
      const failing = { get: () => Promise.reject(new Error("kv down")) };
      expect(
        await kvRedirects.find(new URL("https://s.com/old"), client, { DECO_KV: failing }),
      ).toEqual({ kind: "kv", match: null });
      expect(redirects).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

/** A data center's cache: `caches.default` keyed by URL. */
function fakeEdge() {
  const store = new Map<string, Response>();
  const cache: EdgeCache = {
    match: vi.fn(async (request: Request) => store.get(request.url)?.clone()),
    put: vi.fn(async (request: Request, response: Response) => {
      store.set(request.url, response);
    }),
  };
  return { cache, store };
}

describe("KV redirects behind the data center's cache", () => {
  it("serve a cold isolate from the cache without reading KV", async () => {
    const { kv, reads } = await kvFor(RULES);
    const { cache, store } = fakeEdge();
    const { client } = fakeClient(VERSION);
    const first = createKvRedirects({ edgeCache: cache });
    const hit = await first.find(new URL("https://x.test/old"), client, { DECO_KV: kv });
    expect(hit).toMatchObject({ kind: "kv", match: { location: "/new" } });
    expect(reads.length).toBe(2);
    expect(store.has(edgeCacheUrl(redirectIndexKey(redirectsIndexId(VERSION))))).toBe(true);
    expect(
      store
        .get(edgeCacheUrl(redirectIndexKey(redirectsIndexId(VERSION))))
        ?.headers.get("cache-control"),
    ).toBe("public, max-age=60");

    const cold = createKvRedirects({ edgeCache: cache });
    const again = await cold.find(new URL("https://x.test/old"), client, { DECO_KV: kv });
    expect(again).toEqual(hit);
    expect(reads.length).toBe(2);
  });

  it("cache a miss, so the next isolate doesn't read KV for it", async () => {
    const { kv, reads } = await kvFor(RULES);
    const { cache } = fakeEdge();
    const { client } = fakeClient("not-synced");
    const warn = () => {};
    await createKvRedirects({ edgeCache: cache }, { warn }).find(
      new URL("https://x.test/old"),
      client,
      { DECO_KV: kv },
    );
    expect(reads.length).toBe(1);
    const second = await createKvRedirects({ edgeCache: cache }, { warn }).find(
      new URL("https://x.test/old"),
      client,
      { DECO_KV: kv },
    );
    expect(second).toEqual({ kind: "fallback" });
    expect(reads.length).toBe(1);
  });

  it("write the cache through waitUntil when it has one, and keep the TTL configurable", async () => {
    const { kv } = await kvFor(RULES);
    const { cache, store } = fakeEdge();
    const { client } = fakeClient(VERSION);
    const waited: Promise<unknown>[] = [];
    await createKvRedirects({ edgeCache: cache, edgeCacheTtlSeconds: 5 }).find(
      new URL("https://x.test/legacy"),
      client,
      { DECO_KV: kv },
      { waitUntil: (p) => waited.push(p) },
    );
    await Promise.all(waited);
    expect(waited.length).toBe(2);
    for (const response of store.values())
      expect(response.headers.get("cache-control")).toBe("public, max-age=5");
  });

  it("skip the cache when the TTL is 0", async () => {
    const { kv } = await kvFor(RULES);
    const { cache } = fakeEdge();
    const { client } = fakeClient(VERSION);
    await createKvRedirects({ edgeCache: cache, edgeCacheTtlSeconds: 0 }).find(
      new URL("https://x.test/old"),
      client,
      { DECO_KV: kv },
    );
    expect(cache.match).not.toHaveBeenCalled();
    expect(cache.put).not.toHaveBeenCalled();
  });
});

describe("compileRedirects", () => {
  it("keeps exact rules (path-only or scoped to a query) as keys and the rest as ordered patterns", () => {
    const { exact, patterns } = compileRedirects(RULES);
    expect([...exact.keys()].sort()).toEqual(
      [
        "/blog/featured",
        "/café",
        "/keep-query",
        "/legacy",
        "/old",
        "/old?map=ft",
        "/p/7?cc=1",
      ].sort(),
    );
    expect(exact.get("/old")).toEqual({ from: "/old", to: "/new", status: 301 });
    expect(exact.get("/old?map=ft")).toEqual({ from: "/old?map=ft", to: "/scoped", status: 301 });
    expect(exact.get("/legacy")).toEqual({ from: "/legacy", to: "/modern", status: 301 });
    expect(patterns).toEqual([RULES[2], RULES[7], RULES[9]]);
  });

  it("keeps a pattern scoped to a query as a pattern", () => {
    const { exact, patterns } = compileRedirects([{ from: "/p/:id?cc=1", to: "/q/:id" }]);
    expect(exact.size).toBe(0);
    expect(patterns).toHaveLength(1);
  });

  it("leaves out a rule that redirects to itself, so a later one for the path wins", () => {
    const { exact } = compileRedirects([
      { from: "/a", to: "/a" },
      { from: "/a/", to: "/b" },
    ]);
    expect(exact.get("/a")?.to).toBe("/b");
  });

  it("has an order-independent set hash", async () => {
    const one = compileRedirects([RULES[0], RULES[4]]).exact;
    const two = compileRedirects([RULES[4], RULES[0]]).exact;
    expect(await redirectSetHash(one)).toBe(await redirectSetHash(two));
    expect(await redirectSetHash(one)).toMatch(/^[0-9a-f]{16}$/);
  });

  it("keys a path by its decoded segments", () => {
    expect(pathKey("/a//b/")).toBe("/a/b");
    expect(pathKey("/caf%C3%A9")).toBe("/café");
    expect(pathKey("/")).toBe("/");
  });
});
