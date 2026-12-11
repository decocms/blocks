import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  computeRevision,
  DEPLOYMENTS_KEY,
  LIVE_KEY,
  revisionKey,
  snapshotKey,
  redirectPathHash,
  redirectSetKey,
  redirectSetMarkerKey,
} from "@decocms/blocks/cms";
import { splitExactRedirects } from "@decocms/blocks/sdk/redirects";
import { createKvRestClient, type KvRestClient, kvConfigFromEnv } from "./lib/cf-kv-rest";
import { readDecofileFromDir } from "./lib/read-decofile";
import { kvNamespaceIdFromToml, kvNamespaceIdFromWrangler } from "./lib/wrangler-config";
import {
  buildSnapshot,
  REDIRECT_SET_GC_GRACE_MS,
  recordAndGcDeployment,
  redirectSetHash,
  resolveRedirectSetKeys,
  setLiveDeployment,
  syncRedirectsToKv,
  verifySnapshotInKv,
  writeSnapshotToKv,
} from "./lib/kv-snapshot";
import {
  changedBlockFiles,
  changedBlockKeys,
  purgePathsForChangedKeys,
} from "./lib/sync-helpers";

const ID = "sha-abc123";

/** In-memory KvRestClient backed by a Map, recording put order. */
function makeClient(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  const putOrder: string[] = [];
  const client: KvRestClient = {
    get: (k) => Promise.resolve(store.get(k) ?? null),
    put: (k, v) => {
      putOrder.push(k);
      store.set(k, v);
      return Promise.resolve();
    },
    delete: (k) => {
      store.delete(k);
      return Promise.resolve();
    },
    list: (prefix) =>
      Promise.resolve(
        [...store.keys()].filter((k) => !prefix || k.startsWith(prefix)),
      ),
    putMany: (entries) => {
      for (const e of entries) store.set(e.key, e.value);
      return Promise.resolve();
    },
    deleteMany: (keys) => {
      for (const k of keys) store.delete(k);
      return Promise.resolve();
    },
  };
  return { client, store, putOrder };
}

describe("kvConfigFromEnv", () => {
  it("reads the three CF vars", () => {
    expect(
      kvConfigFromEnv({ CF_ACCOUNT_ID: "a", CF_KV_NAMESPACE_ID: "n", CF_API_TOKEN: "t" }),
    ).toEqual({ accountId: "a", namespaceId: "n", token: "t" });
  });

  it("falls back to the CLOUDFLARE_* names CF Workers Builds injects", () => {
    expect(
      kvConfigFromEnv({
        CLOUDFLARE_ACCOUNT_ID: "a",
        CLOUDFLARE_API_TOKEN: "t",
        CF_KV_NAMESPACE_ID: "n",
      }),
    ).toEqual({ accountId: "a", namespaceId: "n", token: "t" });
  });

  it("prefers explicit CF_* over CLOUDFLARE_*", () => {
    expect(
      kvConfigFromEnv({
        CF_ACCOUNT_ID: "cf",
        CLOUDFLARE_ACCOUNT_ID: "cloudflare",
        CF_API_TOKEN: "t",
        CF_KV_NAMESPACE_ID: "n",
      }).accountId,
    ).toBe("cf");
  });

  it("reads the namespace id from wrangler config when CF_KV_NAMESPACE_ID is unset", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wrangler-"));
    fs.writeFileSync(
      path.join(dir, "wrangler.jsonc"),
      JSON.stringify({ kv_namespaces: [{ binding: "DECO_KV", id: "ns-from-config" }] }),
    );
    expect(
      kvConfigFromEnv({ CF_ACCOUNT_ID: "a", CF_API_TOKEN: "t" }, { wranglerDir: dir }),
    ).toEqual({ accountId: "a", namespaceId: "ns-from-config", token: "t" });
  });

  it("throws listing all missing config", () => {
    expect(() => kvConfigFromEnv({ CF_ACCOUNT_ID: "a" })).toThrow(
      /CF_KV_NAMESPACE_ID.*CF_API_TOKEN/,
    );
  });
});

describe("kvNamespaceIdFromWrangler / kvNamespaceIdFromToml", () => {
  it("reads the DECO_KV id from wrangler.jsonc (with comments + trailing comma)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wrangler-"));
    fs.writeFileSync(
      path.join(dir, "wrangler.jsonc"),
      `{
        // deco fast-deploy
        "kv_namespaces": [
          { "binding": "OTHER", "id": "nope" },
          { "binding": "DECO_KV", "id": "abc123" },
        ],
      }`,
    );
    expect(kvNamespaceIdFromWrangler(dir)).toBe("abc123");
  });

  it("returns null when no wrangler config is present", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wrangler-"));
    expect(kvNamespaceIdFromWrangler(dir)).toBeNull();
  });

  it("parses [[kv_namespaces]] blocks from wrangler.toml", () => {
    const toml = `
name = "my-site"

[[kv_namespaces]]
binding = "OTHER"
id = "nope"

[[kv_namespaces]]
binding = "DECO_KV"
id = "toml-id"

[vars]
DECO_FAST_DEPLOY = "1"
`;
    expect(kvNamespaceIdFromToml(toml)).toBe("toml-id");
    expect(kvNamespaceIdFromToml(toml, "MISSING")).toBeNull();
  });
});

describe("createKvRestClient", () => {
  const config = { accountId: "acc", namespaceId: "ns", token: "tok" };

  it("PUTs to the values endpoint with auth + body", async () => {
    const fetchImpl = vi.fn(async () => new Response("", { status: 200 })) as unknown as typeof fetch;
    const client = createKvRestClient({ ...config, fetchImpl });
    const key = revisionKey(ID);
    await client.put(key, "rev1");

    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toContain("/accounts/acc/storage/kv/namespaces/ns/values/");
    expect(url).toContain(encodeURIComponent(key));
    expect(init.method).toBe("PUT");
    expect(init.headers.Authorization).toBe("Bearer tok");
    expect(init.body).toBe("rev1");
  });

  it("DELETE tolerates a 404 (idempotent)", async () => {
    const fetchImpl = vi.fn(async () => new Response("nope", { status: 404 })) as unknown as typeof fetch;
    const client = createKvRestClient({ ...config, fetchImpl });
    await expect(client.delete("gone")).resolves.toBeUndefined();
  });

  it("LIST follows the pagination cursor and filters by prefix", async () => {
    const pages = [
      { result: [{ name: "decofile:a" }], result_info: { cursor: "c1" } },
      { result: [{ name: "decofile:b" }], result_info: { cursor: "" } },
    ];
    let call = 0;
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify(pages[call++]), { status: 200 }),
    ) as unknown as typeof fetch;
    const client = createKvRestClient({ ...config, fetchImpl });
    await expect(client.list("decofile:")).resolves.toEqual(["decofile:a", "decofile:b"]);

    const [url0] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url0).toContain("/keys?");
    expect(url0).toContain("prefix=decofile");
    const [url1] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[1];
    expect(url1).toContain("cursor=c1");
  });

  it("GET returns null on 404", async () => {
    const fetchImpl = vi.fn(async () => new Response("nope", { status: 404 })) as unknown as typeof fetch;
    const client = createKvRestClient({ ...config, fetchImpl });
    await expect(client.get("missing")).resolves.toBeNull();
  });

  it("GET returns the body text on 200", async () => {
    const fetchImpl = vi.fn(async () => new Response("hello", { status: 200 })) as unknown as typeof fetch;
    const client = createKvRestClient({ ...config, fetchImpl });
    await expect(client.get("k")).resolves.toBe("hello");
  });

  it("throws on a non-404 error status", async () => {
    const fetchImpl = vi.fn(async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
    const client = createKvRestClient({ ...config, fetchImpl });
    await expect(client.get("k")).rejects.toThrow(/500/);
  });
});

describe("kv-snapshot helpers", () => {
  const blocks = { Site: { name: "x" }, "pages-home": { path: "/" } };

  it("buildSnapshot uses the runtime computeRevision", () => {
    const snap = buildSnapshot(blocks);
    expect(snap.revision).toBe(computeRevision(blocks));
    expect(snap.snapshot).toBe(JSON.stringify(blocks));
    expect(snap.count).toBe(2);
  });

  it("writes the keyed snapshot before revision, then verifies round-trip", async () => {
    const { client, putOrder } = makeClient();
    const snap = buildSnapshot(blocks);
    await writeSnapshotToKv(client, snap, ID);

    expect(putOrder).toEqual([snapshotKey(ID), revisionKey(ID)]);
    await expect(verifySnapshotInKv(client, snap.revision, ID)).resolves.toEqual({ ok: true });
  });

  it("verify fails when the revision never matches", async () => {
    const { client } = makeClient({
      [snapshotKey(ID)]: "{}",
      [revisionKey(ID)]: "other",
    });
    const slept: number[] = [];
    const res = await verifySnapshotInKv(client, "expected", ID, {
      attempts: 3,
      delayMs: 5,
      sleep: async (ms) => void slept.push(ms),
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("after 3 reads");
    expect(slept).toEqual([5, 5]);
  });

  it("verify waits out a stale (eventually consistent) read", async () => {
    const { client, store } = makeClient({
      [snapshotKey(ID)]: "{}",
      [revisionKey(ID)]: "old",
    });
    let reads = 0;
    const res = await verifySnapshotInKv(client, "new", ID, {
      sleep: async () => {
        // The edge catches up after the second stale read.
        if (++reads === 2) store.set(revisionKey(ID), "new");
      },
    });
    expect(res).toEqual({ ok: true });
    expect(reads).toBe(2);
  });

  it("setLiveDeployment writes index:live", async () => {
    const { client, store } = makeClient();
    await setLiveDeployment(client, ID);
    expect(store.get(LIVE_KEY)).toBe(ID);
  });
});

describe("recordAndGcDeployment", () => {
  it("appends to index:deployments (newest last, deduped)", async () => {
    const { client, store } = makeClient({
      [DEPLOYMENTS_KEY]: JSON.stringify([{ id: "old", ts: 1 }]),
    });
    await recordAndGcDeployment(client, "new", 2, 10);
    expect(JSON.parse(store.get(DEPLOYMENTS_KEY)!)).toEqual([
      { id: "old", ts: 1 },
      { id: "new", ts: 2 },
    ]);
  });

  it("re-recording an existing id moves it to newest without duplicating", async () => {
    const { client, store } = makeClient({
      [DEPLOYMENTS_KEY]: JSON.stringify([
        { id: "a", ts: 1 },
        { id: "b", ts: 2 },
      ]),
    });
    await recordAndGcDeployment(client, "a", 3, 10);
    expect(JSON.parse(store.get(DEPLOYMENTS_KEY)!)).toEqual([
      { id: "b", ts: 2 },
      { id: "a", ts: 3 },
    ]);
  });

  it("prunes snapshots beyond the retain window", async () => {
    const entries = [
      { id: "d1", ts: 1 },
      { id: "d2", ts: 2 },
    ];
    const initial: Record<string, string> = { [DEPLOYMENTS_KEY]: JSON.stringify(entries) };
    for (const e of entries) {
      initial[snapshotKey(e.id)] = "{}";
      initial[revisionKey(e.id)] = "r";
    }
    const { client, store } = makeClient(initial);

    // retain=2 → adding d3 evicts the oldest (d1).
    const { pruned } = await recordAndGcDeployment(client, "d3", 3, 2);
    expect(pruned).toEqual(["d1"]);
    expect(store.has(snapshotKey("d1"))).toBe(false);
    expect(store.has(revisionKey("d1"))).toBe(false);
    expect(store.has(snapshotKey("d2"))).toBe(true);
    expect(JSON.parse(store.get(DEPLOYMENTS_KEY)!).map((e: { id: string }) => e.id)).toEqual([
      "d2",
      "d3",
    ]);
  });

  it("never prunes the currently-live deployment even if it is old", async () => {
    const entries = [
      { id: "d1", ts: 1 },
      { id: "d2", ts: 2 },
    ];
    const initial: Record<string, string> = {
      [DEPLOYMENTS_KEY]: JSON.stringify(entries),
      [LIVE_KEY]: "d1", // live points at the oldest
    };
    for (const e of entries) {
      initial[snapshotKey(e.id)] = "{}";
      initial[revisionKey(e.id)] = "r";
    }
    const { client, store } = makeClient(initial);

    const { pruned } = await recordAndGcDeployment(client, "d3", 3, 2);
    expect(pruned).toEqual([]); // d1 would be evicted but it's live → kept
    expect(store.has(snapshotKey("d1"))).toBe(true);
    expect(JSON.parse(store.get(DEPLOYMENTS_KEY)!).map((e: { id: string }) => e.id)).toEqual([
      "d1",
      "d2",
      "d3",
    ]);
  });
});

describe("sync-helpers", () => {
  it("changedBlockFiles filters to the blocks dir and .json", () => {
    const out = [
      ".deco/blocks/pages-home.json",
      ".deco/blocks/Site.json",
      "src/components/Foo.tsx",
      "README.md",
      ".deco/blocks/notjson.txt",
    ].join("\n");
    expect(changedBlockFiles(out, ".deco/blocks")).toEqual([
      ".deco/blocks/pages-home.json",
      ".deco/blocks/Site.json",
    ]);
  });

  it("changedBlockKeys decodes URL-encoded filenames", () => {
    expect(changedBlockKeys([".deco/blocks/pages-Home%20-%20LB-1.json"])).toEqual([
      "pages-Home - LB-1",
    ]);
  });

  it("purgePathsForChangedKeys collects page paths + always '/'", () => {
    const blocks = {
      "pages-home": { path: "/" },
      "pages-pdp": { path: "/produto/:slug/p" },
      Site: { name: "x" }, // no path
    };
    const paths = purgePathsForChangedKeys(blocks, ["pages-pdp", "Site"]);
    expect(paths).toContain("/");
    expect(paths).toContain("/produto/:slug/p");
    expect(paths).not.toContain(undefined);
  });
});

describe("readDecofileFromDir — CSV redirects", () => {
  /** A site tree: `.deco/blocks/*.json` + `public/*.csv`. Returns the blocks dir. */
  function makeSite(blocks: Record<string, unknown>, csv: Record<string, string>): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "decofile-csv-"));
    const blocksDir = path.join(root, ".deco", "blocks");
    fs.mkdirSync(blocksDir, { recursive: true });
    fs.mkdirSync(path.join(root, "public"), { recursive: true });
    for (const [name, value] of Object.entries(blocks)) {
      fs.writeFileSync(path.join(blocksDir, name), JSON.stringify(value));
    }
    for (const [name, value] of Object.entries(csv)) {
      fs.writeFileSync(path.join(root, "public", name), value);
    }
    return blocksDir;
  }

  it("materializes a CSV loader nested under site.routes[] into a top-level block", () => {
    // The shape that broke production: the CSV loader is nested inside
    // `site.json -> routes[]`, where `loadRedirects` (top-level only) can't see
    // it, and the CSV itself was only ever read by the unported Fresh loader.
    const blocksDir = makeSite(
      {
        "site.json": {
          __resolveType: "site/apps/site.ts",
          routes: [{ __resolveType: "website/loaders/redirectsFromCsv.ts", from: "static/r.csv" }],
        },
      },
      { "r.csv": "from,to,type\n/old,/new,permanent\n/tmp,/other\n" },
    );

    const { blocks } = readDecofileFromDir(blocksDir, { silent: true });

    expect(blocks["__csv_redirects__r.csv"]).toEqual({
      __resolveType: "website/loaders/redirects.ts",
      redirects: [
        { from: "/old", to: "/new", type: "permanent" },
        { from: "/tmp", to: "/other", type: "temporary" },
      ],
    });
    // The real blocks are untouched.
    expect(blocks.site).toBeDefined();
  });

  it("splits CSV-derived exact redirects out of the snapshot", () => {
    const blocksDir = makeSite(
      {
        "site.json": {
          __resolveType: "site/apps/site.ts",
          routes: [{ __resolveType: "website/loaders/redirectsFromCsv.ts", from: "static/r.csv" }],
        },
      },
      { "r.csv": "from,to,type\n/old,/new,permanent\n/g/*,/h/*\n" },
    );
    const { blocks } = readDecofileFromDir(blocksDir, { silent: true });
    const split = splitExactRedirects(blocks);

    expect(split.exact).toEqual([{ path: "/old", from: "/old", to: "/new", status: 301 }]);
    expect(JSON.stringify(split.blocks)).not.toContain('"/old"');
    expect(split.blocks["__csv_redirects__r.csv"]).toMatchObject({ redirects: [{ from: "/g/*" }] });
  });

  it("lets a real block win over the synthetic one on a key collision", () => {
    const blocksDir = makeSite(
      {
        "site.json": {
          routes: [{ __resolveType: "website/loaders/redirectsFromCsv.ts", from: "r.csv" }],
        },
        // Decodes to exactly the synthetic key the CSV materializer produces.
        "__csv_redirects__r.csv.json": { curated: true },
      },
      { "r.csv": "/old,/new\n" },
    );

    const { blocks } = readDecofileFromDir(blocksDir, { silent: true });

    // `{ ...csv, ...blocks }` — the curated block wins, never the synthetic one.
    expect(blocks["__csv_redirects__r.csv"]).toEqual({ curated: true });
  });

  it("is a no-op when no CSV loader is referenced", () => {
    const blocksDir = makeSite({ "site.json": { __resolveType: "site/apps/site.ts" } }, {});
    const { blocks } = readDecofileFromDir(blocksDir, { silent: true });
    expect(Object.keys(blocks)).toEqual(["site"]);
  });
});

describe("syncRedirectsToKv", () => {
  /** In-memory client with the bulk ops the redirect sync uses. */
  function makeBulkClient(initial: Record<string, string> = {}) {
    const store = new Map(Object.entries(initial));
    const client = {
      get: (k: string) => Promise.resolve(store.get(k) ?? null),
      put: (k: string, v: string) => {
        store.set(k, v);
        return Promise.resolve();
      },
      delete: (k: string) => {
        store.delete(k);
        return Promise.resolve();
      },
      list: (prefix?: string) =>
        Promise.resolve([...store.keys()].filter((k) => !prefix || k.startsWith(prefix))),
      putMany: (entries: Array<{ key: string; value: string }>) => {
        for (const e of entries) store.set(e.key, e.value);
        return Promise.resolve();
      },
      deleteMany: (keys: string[]) => {
        for (const k of keys) store.delete(k);
        return Promise.resolve();
      },
    };
    return { client: client as unknown as KvRestClient, store };
  }

  const rule = (path: string, to: string, status: 301 | 307 = 301) => ({ path, to, status });

  it("adds new rules under redirect:<id>:<path>", async () => {
    const { client, store } = makeBulkClient();
    const out = await syncRedirectsToKv(client, [rule("/old", "/new")], ID);

    expect(out).toEqual({ written: 1, deleted: 0 });
    expect(store.get(`redirect:${ID}:/old`)).toBe('{"to":"/new","status":301}');
  });

  it("writes index:redirects:<id>, the sorted hashes of the paths, even when there are none", async () => {
    const { client, store } = makeBulkClient();
    await syncRedirectsToKv(client, [rule("/b", "/x"), rule("/a", "/y")], ID);
    const hashes = [redirectPathHash("/a"), redirectPathHash("/b")].sort((a, b) => a - b);
    expect(JSON.parse(store.get(`index:redirects:${ID}`)!)).toEqual(hashes);

    await syncRedirectsToKv(client, [], ID);
    expect(store.get(`index:redirects:${ID}`)).toBe("[]");
  });

  it("updates a changed target in place", async () => {
    const { client, store } = makeBulkClient({
      [`redirect:${ID}:/old`]: '{"to":"/stale","status":302}',
    });
    await syncRedirectsToKv(client, [rule("/old", "/fresh")], ID);
    expect(store.get(`redirect:${ID}:/old`)).toBe('{"to":"/fresh","status":301}');
  });

  it("removes rules that no longer exist", async () => {
    // The reason this diffs against a prefix LIST: KV has no "replace
    // everything under this prefix", so a deleted rule would redirect forever.
    const { client, store } = makeBulkClient({
      [`redirect:${ID}:/keep`]: '{"to":"/a","status":301}',
      [`redirect:${ID}:/gone`]: '{"to":"/b","status":301}',
    });
    const out = await syncRedirectsToKv(client, [rule("/keep", "/a")], ID);

    expect(out).toEqual({ written: 1, deleted: 1 });
    expect(store.has(`redirect:${ID}:/gone`)).toBe(false);
    expect(store.has(`redirect:${ID}:/keep`)).toBe(true);
  });

  it("never touches another deployment's keys", async () => {
    const { client, store } = makeBulkClient({
      "redirect:other-sha:/gone": '{"to":"/x","status":301}',
    });
    await syncRedirectsToKv(client, [], ID);
    expect(store.has("redirect:other-sha:/gone")).toBe(true);
  });

  it("does not disturb the decofile keys", async () => {
    const { client, store } = makeBulkClient({ [snapshotKey(ID)]: "{}" });
    await syncRedirectsToKv(client, [rule("/a", "/b")], ID);
    expect(store.has(snapshotKey(ID))).toBe(true);
  });
});

describe("syncRedirectsToKv — set mode", () => {
  function makeBulkClient(initial: Record<string, string> = {}) {
    const store = new Map(Object.entries(initial));
    const calls = { putMany: 0, putManyKeys: 0, put: 0 };
    const client = {
      get: (k: string) => Promise.resolve(store.get(k) ?? null),
      put: (k: string, v: string) => {
        calls.put++;
        store.set(k, v);
        return Promise.resolve();
      },
      delete: (k: string) => {
        store.delete(k);
        return Promise.resolve();
      },
      list: (prefix?: string) =>
        Promise.resolve([...store.keys()].filter((k) => !prefix || k.startsWith(prefix))),
      putMany: (entries: Array<{ key: string; value: string }>) => {
        calls.putMany++;
        calls.putManyKeys += entries.length;
        for (const e of entries) store.set(e.key, e.value);
        return Promise.resolve();
      },
      deleteMany: (keys: string[]) => {
        for (const k of keys) store.delete(k);
        return Promise.resolve();
      },
    };
    return { client: client as unknown as KvRestClient, store, calls };
  }
  const rule = (path: string, to: string, status: 301 | 307 = 301) => ({ path, to, status });
  const rules = [rule("/a", "/x"), rule("/b", "/y")];

  it("first sync writes rules, marker and the v2 index", async () => {
    const { client, store } = makeBulkClient();
    const out = await syncRedirectsToKv(client, rules, ID, { setKeys: true });
    const set = redirectSetHash(rules);
    expect(out).toEqual({ written: 2, deleted: 0, set });
    expect(store.get(redirectSetKey(set, "/a"))).toBe('{"to":"/x","status":301}');
    expect(JSON.parse(store.get(redirectSetMarkerKey(set))!)).toMatchObject({ count: 2 });
    const hashes = [redirectPathHash("/a"), redirectPathHash("/b")].sort((a, b) => a - b);
    expect(JSON.parse(store.get(`index:redirects:${ID}`)!)).toEqual({ set, hashes });
  });

  it("a second sync of the same set writes no rules, only marker touch + index", async () => {
    const { client, store, calls } = makeBulkClient();
    await syncRedirectsToKv(client, rules, ID, { setKeys: true });
    const set = redirectSetHash(rules);
    store.set(redirectSetMarkerKey(set), JSON.stringify({ ts: 1, count: 2 }));
    const before = { ...calls };
    const out = await syncRedirectsToKv(client, rules, "other-id", { setKeys: true });
    expect(out.written).toBe(0);
    expect(calls.putMany).toBe(before.putMany);
    expect(calls.put - before.put).toBe(2); // marker + index
    expect(JSON.parse(store.get(redirectSetMarkerKey(set))!).ts).toBeGreaterThan(1);
    expect(store.has(`index:redirects:other-id`)).toBe(true);
  });

  it("changed rules produce a new set", async () => {
    const { client, store } = makeBulkClient();
    const a = await syncRedirectsToKv(client, rules, ID, { setKeys: true });
    const next = [...rules, rule("/c", "/z")];
    const b = await syncRedirectsToKv(client, next, ID, { setKeys: true });
    expect(b.set).not.toBe(a.set);
    expect(b.written).toBe(3);
    expect(store.has(redirectSetKey(b.set!, "/c"))).toBe(true);
    expect(JSON.parse(store.get(`index:redirects:${ID}`)!).set).toBe(b.set);
  });

  it("the set hash is order-independent", () => {
    expect(redirectSetHash(rules)).toBe(redirectSetHash([...rules].reverse()));
    expect(redirectSetHash(rules)).toMatch(/^[0-9a-f]{16}$/);
  });

  it("deletes this deployment's legacy per-id keys, not others'", async () => {
    const { client, store } = makeBulkClient({
      [`redirect:${ID}:/a`]: '{"to":"/x","status":301}',
      "redirect:other:/a": '{"to":"/x","status":301}',
    });
    const out = await syncRedirectsToKv(client, rules, ID, { setKeys: true });
    expect(out.deleted).toBe(1);
    expect(store.has(`redirect:${ID}:/a`)).toBe(false);
    expect(store.has("redirect:other:/a")).toBe(true);
  });

  it("writes the v2 index before deleting the legacy keys", async () => {
    const { client, store } = makeBulkClient({ [`redirect:${ID}:/a`]: '{"to":"/x","status":301}' });
    const ops: string[] = [];
    const c = client as unknown as {
      put: (k: string, v: string) => Promise<void>;
      deleteMany: (keys: string[]) => Promise<void>;
    };
    const put = c.put.bind(c);
    const deleteMany = c.deleteMany.bind(c);
    c.put = (k, v) => {
      ops.push(`put:${k}`);
      return put(k, v);
    };
    c.deleteMany = (keys) => {
      ops.push(...keys.map((k) => `del:${k}`));
      return deleteMany(keys);
    };
    await syncRedirectsToKv(client, rules, ID, { setKeys: true });
    expect(ops.indexOf(`put:index:redirects:${ID}`)).toBeGreaterThanOrEqual(0);
    expect(ops.indexOf(`put:index:redirects:${ID}`)).toBeLessThan(ops.indexOf(`del:redirect:${ID}:/a`));
    expect(store.has(`redirect:${ID}:/a`)).toBe(false);
  });

  it("empty list still writes a v2 index with no hashes", async () => {
    const { client, store } = makeBulkClient();
    const out = await syncRedirectsToKv(client, [], ID, { setKeys: true });
    expect(JSON.parse(store.get(`index:redirects:${ID}`)!)).toEqual({ set: out.set, hashes: [] });
  });
});

describe("resolveRedirectSetKeys", () => {
  const tmp = (pkg?: unknown) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rsk-"));
    if (pkg !== undefined) {
      const d = path.join(dir, "node_modules", "@decocms", "tanstack");
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "package.json"), JSON.stringify(pkg));
    }
    return dir;
  };
  const withEnv = (v: string | undefined, fn: () => void) => {
    const prev = process.env.DECO_REDIRECT_SET_KEYS;
    if (v === undefined) delete process.env.DECO_REDIRECT_SET_KEYS;
    else process.env.DECO_REDIRECT_SET_KEYS = v;
    try {
      fn();
    } finally {
      if (prev === undefined) delete process.env.DECO_REDIRECT_SET_KEYS;
      else process.env.DECO_REDIRECT_SET_KEYS = prev;
    }
  };

  it("env forces on/off regardless of the package", () => {
    const dir = tmp({ deco: { redirectSetKeys: 1 } });
    withEnv("0", () => expect(resolveRedirectSetKeys(dir)).toBe(false));
    withEnv("false", () => expect(resolveRedirectSetKeys(dir)).toBe(false));
    withEnv("1", () => expect(resolveRedirectSetKeys(tmp())).toBe(true));
    withEnv("true", () => expect(resolveRedirectSetKeys(tmp())).toBe(true));
  });

  it("reads the capability from the installed @decocms/tanstack", () => {
    withEnv(undefined, () => {
      expect(resolveRedirectSetKeys(tmp({ deco: { redirectSetKeys: 1 } }))).toBe(true);
      expect(resolveRedirectSetKeys(tmp({ name: "x" }))).toBe(false);
      expect(resolveRedirectSetKeys(tmp({ deco: { redirectSetKeys: 0 } }))).toBe(false);
    });
  });

  it("is legacy when the package is missing", () => {
    withEnv(undefined, () => expect(resolveRedirectSetKeys(tmp())).toBe(false));
  });
});

describe("recordAndGcDeployment — redirect set GC", () => {
  function makeGcClient(initial: Record<string, string>) {
    const store = new Map(Object.entries(initial));
    const client = {
      get: (k: string) => Promise.resolve(store.get(k) ?? null),
      put: (k: string, v: string) => (store.set(k, v), Promise.resolve()),
      delete: (k: string) => (store.delete(k), Promise.resolve()),
      list: (p?: string) => Promise.resolve([...store.keys()].filter((k) => !p || k.startsWith(p))),
      putMany: () => Promise.resolve(),
      deleteMany: (keys: string[]) => (keys.forEach((k) => store.delete(k)), Promise.resolve()),
    };
    return { client: client as unknown as KvRestClient, store };
  }
  const now = Date.now();
  const old = now - REDIRECT_SET_GC_GRACE_MS - 1000;
  const marker = (ts: number) => JSON.stringify({ ts, count: 1 });
  const base = (extra: Record<string, string>) => ({
    [DEPLOYMENTS_KEY]: JSON.stringify([{ id: "d1", ts: 1 }, { id: "d2", ts: 2 }]),
    "index:redirects:d2": JSON.stringify({ set: "keepme", hashes: [] }),
    ...extra,
  });

  it("deletes an unreferenced old set, keeps referenced and recently used ones", async () => {
    const { client, store } = makeGcClient(
      base({
        "index:redirects:d1": JSON.stringify({ set: "gone", hashes: [] }),
        [redirectSetMarkerKey("gone")]: marker(old),
        [redirectSetKey("gone", "/a")]: "{}",
        [redirectSetMarkerKey("keepme")]: marker(old),
        [redirectSetKey("keepme", "/a")]: "{}",
        [redirectSetMarkerKey("fresh")]: marker(now),
        [redirectSetKey("fresh", "/a")]: "{}",
        [redirectSetMarkerKey("broken")]: "not json",
        [redirectSetKey("broken", "/a")]: "{}",
      }),
    );
    const { pruned } = await recordAndGcDeployment(client, "d3", now, 2);
    expect(pruned).toEqual(["d1"]);
    expect(store.has(redirectSetMarkerKey("gone"))).toBe(false);
    expect(store.has(redirectSetKey("gone", "/a"))).toBe(false);
    for (const s of ["keepme", "fresh", "broken"]) {
      expect(store.has(redirectSetMarkerKey(s))).toBe(true);
      expect(store.has(redirectSetKey(s, "/a"))).toBe(true);
    }
  });

  it("deletes the marker before the rule keys", async () => {
    const { client } = makeGcClient(
      base({
        "index:redirects:d1": JSON.stringify({ set: "gone", hashes: [] }),
        [redirectSetMarkerKey("gone")]: marker(old),
        [redirectSetKey("gone", "/a")]: "{}",
      }),
    );
    const ops: string[] = [];
    const c = client as unknown as {
      delete: (k: string) => Promise<void>;
      deleteMany: (keys: string[]) => Promise<void>;
    };
    const del = c.delete.bind(c);
    const delMany = c.deleteMany.bind(c);
    c.delete = (k) => {
      ops.push(`del:${k}`);
      return del(k);
    };
    c.deleteMany = (keys) => {
      ops.push(...keys.map((k) => `del:${k}`));
      return delMany(keys);
    };
    await recordAndGcDeployment(client, "d3", now, 2);
    const m = ops.indexOf(`del:${redirectSetMarkerKey("gone")}`);
    const r = ops.indexOf(`del:${redirectSetKey("gone", "/a")}`);
    expect(m).toBeGreaterThanOrEqual(0);
    expect(m).toBeLessThan(r);
  });

  it("skips deletion when the marker was refreshed between the first read and the delete", async () => {
    const { client, store } = makeGcClient(
      base({
        "index:redirects:d1": JSON.stringify({ set: "raced", hashes: [] }),
        [redirectSetMarkerKey("raced")]: marker(old),
        [redirectSetKey("raced", "/a")]: "{}",
      }),
    );
    const mk = redirectSetMarkerKey("raced");
    const c = client as unknown as { get: (k: string) => Promise<string | null> };
    const get = c.get.bind(c);
    let markerReads = 0;
    c.get = async (k) => {
      const v = await get(k);
      // A concurrent deploy reuses the set right after GC's first read.
      if (k === mk && ++markerReads === 1) store.set(mk, marker(Date.now()));
      return v;
    };
    await recordAndGcDeployment(client, "d3", now, 2);
    expect(markerReads).toBe(2);
    expect(store.has(mk)).toBe(true);
    expect(store.has(redirectSetKey("raced", "/a"))).toBe(true);
  });

  it("does not touch sets when nothing was pruned", async () => {
    const { client, store } = makeGcClient(
      base({ [redirectSetMarkerKey("old")]: marker(old), [redirectSetKey("old", "/a")]: "{}" }),
    );
    await recordAndGcDeployment(client, "d3", now, 10);
    expect(store.has(redirectSetMarkerKey("old"))).toBe(true);
  });
});
