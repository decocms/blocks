import type { Client } from "@decocms/blocks";
import { describe, expect, it } from "vitest";
import { createKvRedirects } from "../worker/kvRedirects.ts";
import {
  redirectIndexKey,
  redirectSetMarkerKey,
  redirectSetPrefix,
  redirectsIndexId,
} from "./format.ts";
import {
  kvRestClient,
  REDIRECT_SET_GC_GRACE_MS,
  type RedirectsKvWriter,
  redirectsEntryOf,
  syncRedirectsToKv,
} from "./sync.ts";

/** An in-memory KV that counts writes and deletes. */
function memoryKv() {
  const store = new Map<string, string>();
  const ops = { puts: 0, deletes: 0 };
  const kv: RedirectsKvWriter = {
    get: async (key) => store.get(key) ?? null,
    put: async (key, value) => {
      ops.puts++;
      store.set(key, value);
    },
    putMany: async (entries) => {
      for (const { key, value } of entries) {
        ops.puts++;
        store.set(key, value);
      }
    },
    delete: async (key) => {
      ops.deletes++;
      store.delete(key);
    },
    deleteMany: async (keys) => {
      for (const key of keys) {
        ops.deletes++;
        store.delete(key);
      }
    },
    list: async (prefix) => [...store.keys()].filter((k) => k.startsWith(prefix)),
  };
  return { kv, store, ops };
}

/** A delivery CDN publishing one `Redirects` block per call to `publish`. */
function delivery() {
  const objects = new Map<string, unknown>();
  let n = 0;
  return {
    publish(rules: unknown[]) {
      const version = `v${++n}`;
      objects.set(`blocks/${version}.json`, { __resolveType: "redirects", redirects: rules });
      objects.set("latest.json", {
        blocks: {
          Home: { version: "home", meta: { type: "page", path: "/" } },
          Redirects: { version, meta: { type: "redirects" } },
        },
      });
      return version;
    },
    fetch: (async (input: string | URL | Request) => {
      const key = String(input).replace("https://delivery.decocms.com/sites/acme/", "");
      return objects.has(key)
        ? Response.json(objects.get(key))
        : new Response("not found", { status: 404 });
    }) as typeof fetch,
  };
}

const RULES = [
  { from: "/old", to: "/new", permanent: true },
  { from: "/a", to: "/b" },
  { from: "/blog/:slug", to: "/news/:slug" },
];

describe("syncRedirectsToKv", () => {
  it("writes the rules, then the marker, then the index; a second run writes nothing", async () => {
    const { kv, store, ops } = memoryKv();
    const cdn = delivery();
    const version = cdn.publish(RULES);
    const first = await syncRedirectsToKv({ site: "acme", kv, fetch: cdn.fetch });
    expect(first).toMatchObject({ status: "written", version, exact: 2, patterns: 1, written: 2 });
    expect(store.has(redirectSetMarkerKey(first.set as string))).toBe(true);
    expect(JSON.parse(store.get(redirectIndexKey(redirectsIndexId(version))) as string)).toEqual({
      set: first.set,
      hashes: expect.any(Array),
      patterns: [RULES[2]],
    });
    const puts = ops.puts;
    const again = await syncRedirectsToKv({ site: "acme", kv, fetch: cdn.fetch });
    expect(again.status).toBe("up-to-date");
    expect(ops.puts).toBe(puts);
  });

  it("reuses an unchanged set: a new publish with the same exact rules writes ~2 keys", async () => {
    const { kv, ops } = memoryKv();
    const cdn = delivery();
    cdn.publish(RULES);
    const first = await syncRedirectsToKv({ site: "acme", kv, fetch: cdn.fetch });
    // Only a pattern changed: same exact set.
    cdn.publish([...RULES.slice(0, 2), { from: "/blog/:slug", to: "/stories/:slug" }]);
    const puts = ops.puts;
    const second = await syncRedirectsToKv({ site: "acme", kv, fetch: cdn.fetch });
    expect(second).toMatchObject({ status: "reused", set: first.set, written: 0 });
    // Marker, index and the bookkeeping list.
    expect(ops.puts - puts).toBe(3);
  });

  it("plans without writing on a dry run", async () => {
    const { kv, store } = memoryKv();
    const cdn = delivery();
    cdn.publish(RULES);
    const result = await syncRedirectsToKv({ site: "acme", kv, fetch: cdn.fetch, dryRun: true });
    expect(result).toMatchObject({ status: "dry-run", exact: 2, written: 0 });
    expect(store.size).toBe(0);
  });

  it("writes nothing when no redirects block is published", async () => {
    const { kv, store } = memoryKv();
    const cdn = delivery();
    cdn.publish(RULES);
    const none = (async () =>
      Response.json({
        blocks: { Home: { version: "h", meta: { type: "page" } } },
      })) as typeof fetch;
    expect(await syncRedirectsToKv({ site: "acme", kv, fetch: none })).toMatchObject({
      status: "none",
    });
    expect(store.size).toBe(0);
  });

  it("keeps the last `retain` versions and deletes a set only they used, after the grace", async () => {
    const run = async (gap: number) => {
      const { kv, store } = memoryKv();
      const cdn = delivery();
      let clock = 1_000_000;
      const now = () => clock;
      const v1 = cdn.publish([{ from: "/one", to: "/x" }]);
      const first = await syncRedirectsToKv({ site: "acme", kv, fetch: cdn.fetch, retain: 1, now });
      clock += gap;
      cdn.publish([{ from: "/two", to: "/x" }]);
      await syncRedirectsToKv({ site: "acme", kv, fetch: cdn.fetch, retain: 1, now });
      const set = first.set as string;
      return {
        index: store.has(redirectIndexKey(redirectsIndexId(v1))),
        marker: store.has(redirectSetMarkerKey(set)),
        rules: [...store.keys()].some((k) => k.startsWith(redirectSetPrefix(set))),
      };
    };
    // Inside the grace window the old set stays; its index goes at once.
    expect(await run(1_000)).toEqual({ index: false, marker: true, rules: true });
    expect(await run(REDIRECT_SET_GC_GRACE_MS)).toEqual({
      index: false,
      marker: false,
      rules: false,
    });
  });

  it("never deletes a set no v8 index named (v7 sets in the same namespace)", async () => {
    const { kv, store } = memoryKv();
    store.set(redirectSetMarkerKey("v7set"), JSON.stringify({ ts: 0, count: 1 }));
    store.set(`${redirectSetPrefix("v7set")}/x`, "{}");
    const cdn = delivery();
    for (let i = 0; i < 4; i++) {
      cdn.publish([{ from: `/p${i}`, to: "/x" }]);
      await syncRedirectsToKv({
        site: "acme",
        kv,
        fetch: cdn.fetch,
        retain: 1,
        now: () => 10 * REDIRECT_SET_GC_GRACE_MS * (i + 1),
      });
    }
    expect(store.has(redirectSetMarkerKey("v7set"))).toBe(true);
    expect(store.has(`${redirectSetPrefix("v7set")}/x`)).toBe(true);
  });

  it("keeps a set a v7 deployment's index still names, even past the grace", async () => {
    const { kv, store } = memoryKv();
    const cdn = delivery();
    let clock = 1_000_000;
    const now = () => clock;
    const v1 = cdn.publish([{ from: "/one", to: "/x" }]);
    const first = await syncRedirectsToKv({ site: "acme", kv, fetch: cdn.fetch, retain: 1, now });
    const set = first.set as string;
    // A v7 deploy (#889's set mode) reuses the same content-addressed set.
    store.set(redirectIndexKey("deploy-sha"), JSON.stringify({ set, hashes: [1] }));
    clock += 2 * REDIRECT_SET_GC_GRACE_MS;
    cdn.publish([{ from: "/two", to: "/x" }]);
    await syncRedirectsToKv({ site: "acme", kv, fetch: cdn.fetch, retain: 1, now });
    expect(store.has(redirectIndexKey(redirectsIndexId(v1)))).toBe(false);
    expect(store.has(redirectSetMarkerKey(set))).toBe(true);
    expect([...store.keys()].some((k) => k.startsWith(redirectSetPrefix(set)))).toBe(true);
  });

  it("is what the worker reads: every rule answers from KV", async () => {
    const { kv, store } = memoryKv();
    const cdn = delivery();
    const version = cdn.publish(RULES);
    await syncRedirectsToKv({ site: "acme", kv, fetch: cdn.fetch });
    const client = {
      [Symbol.for("decocms.blocks.client.redirectsVersion")]: async () => [version, null],
    } as unknown as Client;
    const reader = { get: async (key: string) => store.get(key) ?? null };
    const kvRedirects = createKvRedirects();
    const find = (path: string) =>
      kvRedirects.find(new URL(`https://s.com${path}`), client, { DECO_KV: reader });
    expect(await find("/old")).toMatchObject({
      kind: "kv",
      match: { location: "/new", status: 301 },
    });
    expect(await find("/blog/hi")).toMatchObject({ kind: "kv", match: { location: "/news/hi" } });
    expect(await find("/none")).toEqual({ kind: "kv", match: null });
  });
});

describe("redirectsEntryOf", () => {
  it("picks the first redirects entry in code-unit order, as the runtime routes", () => {
    expect(
      redirectsEntryOf({
        blocks: {
          b: { version: "2", meta: { type: "redirects" } },
          a: { version: "1", meta: { type: "redirects" } },
          A: { version: "0", meta: { type: "page" } },
        },
      }),
    ).toEqual({ name: "a", version: "1" });
  });
});

describe("kvRestClient", () => {
  it("bulk-writes in chunks of 10,000 and pages the key list", async () => {
    const calls: { url: string; method: string; size?: number }[] = [];
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, size: Array.isArray(body) ? body.length : undefined });
      if (url.includes("/keys?")) {
        const second = url.includes("cursor=c2");
        return Response.json({
          result: [{ name: second ? "k2" : "k1" }],
          result_info: { cursor: second ? "" : "c2" },
        });
      }
      return Response.json({ success: true });
    }) as typeof fetch;
    const kv = kvRestClient({ accountId: "acc", namespaceId: "ns", apiToken: "t", fetch: fetcher });
    await kv.putMany(Array.from({ length: 25_000 }, (_, i) => ({ key: `k${i}`, value: "v" })));
    expect(calls.map((c) => c.size)).toEqual([10_000, 10_000, 5_000]);
    expect(await kv.list("redirect:set:")).toEqual(["k1", "k2"]);
  });

  it("reads a 404 as no key on get, and fails every write on 404 (a wrong namespace)", async () => {
    const fetcher = (async () =>
      new Response('{"success":false,"errors":[{"code":10013}]}', { status: 404 })) as typeof fetch;
    const kv = kvRestClient({
      accountId: "acc",
      namespaceId: "wrong",
      apiToken: "secret",
      fetch: fetcher,
    });
    expect(await kv.get("index:redirects:cms:v1")).toBeNull();
    await expect(kv.put("k", "v")).rejects.toThrow(/KV PUT .* 404/);
    await expect(kv.putMany([{ key: "k", value: "v" }])).rejects.toThrow(/KV PUT \/bulk: 404/);
    await expect(kv.delete("k")).rejects.toThrow(/KV DELETE .* 404/);
    await expect(kv.deleteMany(["k"])).rejects.toThrow(/KV POST \/bulk\/delete: 404/);
    await expect(kv.list("redirect:set:")).rejects.toThrow(/404/);
    const error = await kv.put("k", "v").catch((e: Error) => e);
    expect(String(error)).not.toContain("secret");
  });
});
