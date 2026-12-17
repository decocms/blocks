// @vitest-environment node
/**
 * A binding that answers redirects from elsewhere (the TanStack worker reads
 * them from KV) reads the redirects block's version from the index alone and
 * takes the block out of the page's wave, so its body is never fetched
 * unless `redirects()` asks for it. By default nothing changes.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { REDIRECTS_VERSION } from "./client";
import { createCMS, REDIRECTS_IN_WALK, resetForTests } from "./cms";
import { fakeDelivery } from "./testFixtures";

const SITE = "acme";

type Versioned = Record<symbol, () => Promise<[string | null, unknown]>>;
type Walk = Record<symbol, (value: boolean) => void>;

function site() {
  return {
    Home: { __resolveType: "page", path: "/", sections: [] },
    Redirects: {
      __resolveType: "redirects",
      redirects: [{ from: "/old", to: "/", permanent: true }],
    },
  };
}

async function setup() {
  resetForTests();
  const api = fakeDelivery();
  await api.publish(site());
  vi.stubGlobal("fetch", api.fetch);
  const cms = createCMS({ blocks: {}, site: SITE });
  const redirectsKey = `blocks/${api.hashOf("Redirects")}.json`;
  return { api, cms, redirectsKey };
}

/** Lets the prefetch's wave run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

afterEach(() => {
  vi.unstubAllGlobals();
  resetForTests();
});

describe("client[REDIRECTS_VERSION]()", () => {
  it("is the redirects block's stored hash, read from the index without fetching the body", async () => {
    const { api, cms, redirectsKey } = await setup();
    const [version, error] = await (cms.forRelease() as unknown as Versioned)[REDIRECTS_VERSION]();
    expect(error).toBeNull();
    expect(version).toBe(api.hashOf("Redirects"));
    expect(api.keys()).not.toContain(redirectsKey);
  });

  it("is null for local content", async () => {
    resetForTests();
    const cms = createCMS({ blocks: {}, content: { revision: "r", blocks: site() } });
    expect(await (cms.forRelease() as unknown as Versioned)[REDIRECTS_VERSION]()).toEqual([
      null,
      null,
    ]);
  });
});

describe("cms[REDIRECTS_IN_WALK]", () => {
  it("by default the page's prefetch fetches the redirects block too", async () => {
    const { api, cms, redirectsKey } = await setup();
    cms.forRelease().prefetch("Home");
    await settle();
    expect(api.keys()).toContain(redirectsKey);
  });

  it("off: the prefetch leaves it out, and redirects() still reads it on demand", async () => {
    const { api, cms, redirectsKey } = await setup();
    (cms as unknown as Walk)[REDIRECTS_IN_WALK](false);
    const client = cms.forRelease();
    client.prefetch("Home");
    await settle();
    expect(api.keys()).not.toContain(redirectsKey);
    const [rules] = await client.redirects();
    expect(rules).toEqual([{ from: "/old", to: "/", permanent: true }]);
    expect(api.keys()).toContain(redirectsKey);
  });
});
