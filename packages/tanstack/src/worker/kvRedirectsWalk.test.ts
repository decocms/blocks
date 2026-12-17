// @vitest-environment node
/**
 * The worker never puts the Redirects block in a page's prefetch, with or
 * without KV: with KV a cold isolate never downloads it (17.7 MB on Miess);
 * without KV only `client.redirects()` reads it. A real CMS over a stubbed
 * delivery CDN, end to end.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCMS, resetForTests } from "../../../blocks/src/v8/cms";
import { fakeDelivery } from "../../../blocks/src/v8/testFixtures";
import {
  compileRedirects,
  indexOf,
  redirectIndexKey,
  redirectSetHash,
  redirectSetKey,
  redirectsIndexId,
} from "../redirectsKv/format.ts";
import { createDecoWorker } from "./index.ts";
import { recordingEntry, TestContext } from "./testing.ts";

const RULES = [{ from: "/old", to: "/", permanent: true }];

async function setup(whenMissing: "block" | "none" = "block") {
  resetForTests();
  const api = fakeDelivery();
  await api.publish({
    Home: { __resolveType: "page", path: "/", sections: [] },
    Redirects: { __resolveType: "redirects", redirects: RULES },
  });
  vi.stubGlobal("fetch", api.fetch);
  const version = api.hashOf("Redirects");
  const compiled = compileRedirects(RULES);
  const set = await redirectSetHash(compiled.exact);
  const store = new Map<string, string>();
  for (const [path, rule] of compiled.exact)
    store.set(redirectSetKey(set, path), JSON.stringify(rule));
  store.set(redirectIndexKey(redirectsIndexId(version)), JSON.stringify(indexOf(set, compiled)));
  const kv = { get: async (key: string) => store.get(key) ?? null };
  const cms = createCMS({ blocks: {}, site: "acme" });
  const worker = createDecoWorker({
    serverEntry: recordingEntry(),
    cms,
    redirectsKv: { edgeCache: null, whenMissing },
  });
  const ctx = new TestContext();
  const get = async (path: string, env: Record<string, unknown>) => {
    const response = await worker.fetch(new Request(`https://store.example.com${path}`), env, ctx);
    await ctx.settle();
    await new Promise((resolve) => setTimeout(resolve, 20));
    return response;
  };
  return { api, cms, get, kv, redirectsKey: `blocks/${version}.json` };
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetForTests();
});

describe("a cold isolate with KV on", () => {
  it("never downloads the Redirects block, on the first navigation or after", async () => {
    const { api, get, kv, redirectsKey } = await setup();
    expect((await get("/", { DECO_KV: kv })).status).toBe(200);
    const redirect = await get("/old", { DECO_KV: kv });
    expect(redirect.status).toBe(301);
    expect(redirect.headers.get("location")).toBe("/");
    expect(api.keys()).not.toContain(redirectsKey);
  });
});

describe("without KV", () => {
  it("a page's prefetch leaves the block out", async () => {
    // whenMissing "none": no redirects() read, so any download is the prefetch's.
    const { api, get, redirectsKey } = await setup("none");
    expect((await get("/", {})).status).toBe(200);
    expect(api.keys()).toContain(`blocks/${api.hashOf("Home")}.json`);
    expect(api.keys()).not.toContain(redirectsKey);
  });

  it("client.redirects() still reads the rules, and the worker redirects", async () => {
    const { api, cms, get, redirectsKey } = await setup();
    const [rules] = await cms.forRelease().redirects();
    expect(rules).toEqual(RULES);
    expect(api.keys()).toContain(redirectsKey);
    const redirect = await get("/old", {});
    expect(redirect.status).toBe(301);
    expect(redirect.headers.get("location")).toBe("/");
  });
});
