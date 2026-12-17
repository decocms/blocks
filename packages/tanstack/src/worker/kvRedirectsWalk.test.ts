// @vitest-environment node
/**
 * A cold isolate with the KV binding never downloads the Redirects block:
 * the worker drops it from the page's wave before the first client exists,
 * not after KV's first answer (the per-isolate 17.7 MB this whole path exists
 * to avoid, on Miess). A real CMS over a stubbed delivery CDN, end to end.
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

async function setup() {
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
  const worker = createDecoWorker({
    serverEntry: recordingEntry(),
    cms: createCMS({ blocks: {}, site: "acme" }),
    redirectsKv: { edgeCache: null },
  });
  const ctx = new TestContext();
  const get = async (path: string, env: Record<string, unknown>) => {
    const response = await worker.fetch(new Request(`https://store.example.com${path}`), env, ctx);
    await ctx.settle();
    await new Promise((resolve) => setTimeout(resolve, 20));
    return response;
  };
  return { api, get, kv, redirectsKey: `blocks/${version}.json` };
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

  it("without the binding, reads the block as before", async () => {
    const { api, get, redirectsKey } = await setup();
    expect((await get("/old", {})).status).toBe(301);
    expect(api.keys()).toContain(redirectsKey);
  });
});
