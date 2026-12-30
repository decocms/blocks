// @vitest-environment jsdom
/**
 * `@decocms/blocks/analytics/client`: a v8 site running the Deco Analytics client
 * without the external tag. It must collect what the tag collects, by itself, and
 * send it to the collector in the same wire format, because both run the same files.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WIRE } from "./shared/contract.ts";

type Event = Record<string, unknown>;
type Api = Record<string, (...args: any[]) => unknown>;
type Post = { url: string; body: { site: string; key?: string; events: Event[] } };

const here = dirname(fileURLToPath(import.meta.url));
const w = window as unknown as Record<string, any>;
let posts: Post[] = [];

const events = () => posts.flatMap((p) => p.body.events);
const names = () => events().map((e) => e[WIRE.name]);

/** A fresh page: the client's globals gone and a fresh copy of every module. */
beforeEach(() => {
  vi.resetModules();
  for (const k of ["__dq", "__dqBooted", "__dqRegister", "__dqCid"]) delete w[k];
  posts = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      posts.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return new Response(null, { status: 204 });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const start = async (options: Record<string, unknown> = {}) => {
  const { startAnalytics } = await import("./client.ts");
  // `dev`: jsdom's page is on localhost, which the client rightly skips otherwise.
  return (await startAnalytics({ dev: true, ...options })) as Api | null;
};

describe("startAnalytics", () => {
  it("collects a page view by itself and sends it to /_dq/e on the page's own host", async () => {
    const api = await start();
    expect(typeof api?.track).toBe("function");
    expect(posts).toHaveLength(1);
    // Relative, so the collector resolves the site from this page's Host (rule 1).
    expect(posts[0].url).toBe("/_dq/e");
    expect(posts[0].body.events[0]).toMatchObject({
      [WIRE.name]: "$pageview",
      [WIRE.path]: location.pathname,
    });
  });

  it("counts a client-side navigation as a page view, with no track() call", async () => {
    const api = await start();
    history.pushState({}, "", "/category/shoes");
    api!.flush();
    expect(
      events()
        .filter((e) => e[WIRE.name] === "$pageview")
        .map((e) => e[WIRE.path]),
    ).toEqual(["/", "/category/shoes"]);
    history.pushState({}, "", "/");
  });

  it("loads the modules it is given, after core, and they collect by themselves", async () => {
    const api = await start({ modules: ["click", "commerce"] });
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    api!.addToCart({ value: 10, currency: "BRL", itemIds: ["sku-1"] });
    api!.flush();
    expect(names()).toEqual(["$pageview", "experiment_click", "add_to_cart"]);
    expect(events()[2]).toMatchObject({ [WIRE.value]: 10, [WIRE.currency]: "BRL" });
  });

  it("delivers a helper the page queued before it started, once that helper's module is in", async () => {
    w.__dq = { q: [{ m: "addToCart", a: [{ value: 5 }] }] };
    const api = await start({ modules: ["commerce"] });
    api!.flush();
    expect(names()).toEqual(["$pageview", "add_to_cart"]);
  });

  it("passes the site's settings to core the way the collector's bundle does", async () => {
    await start({ key: "dq_SiteKey000000000000000", endpoint: "https://collector.example/_dq/e" });
    expect(posts[0].url).toBe("https://collector.example/_dq/e");
    expect(posts[0].body.key).toBe("dq_SiteKey000000000000000");
  });

  it("puts the tests the page rendered on every event, the first page view included", async () => {
    const api = await start({
      experiments: { "hero-copy": true, "buy-button": false },
      modules: ["click"],
    });
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    api!.flush();
    expect(names()).toEqual(["$pageview", "experiment_click"]);
    for (const event of events()) {
      expect(event[WIRE.exp]).toEqual({ "hero-copy": "on", "buy-button": "off" });
    }
    // Only the decision travels: the beacon has no other new field.
    for (const post of posts) expect(Object.keys(post.body)).toEqual(["site", "events"]);
  });

  it.each([
    [{ plp: false, "plp/b": false }, { plp: "off" }],
    [
      { plp: true, "plp/b": false },
      { plp: "on", "plp/b": "off" },
    ],
    [
      { plp: true, "plp/b": true },
      { plp: "on", "plp/b": "on" },
    ],
  ])("sends a test within a test only while its parent is on: %o → %o", async (experiments, exp) => {
    await start({ experiments });
    expect(events()[0][WIRE.exp]).toEqual(exp);
  });

  it("keeps another script's tests on the page, and the rendered arm wins a shared name", async () => {
    w.__dq = { x: { "ab-sdk-test": "verde", "hero-copy": "off" } };
    await start({ experiments: { "hero-copy": true } });
    expect(events()[0][WIRE.exp]).toEqual({ "ab-sdk-test": "verde", "hero-copy": "on" });
  });

  it("keeps the rendered arm over a stale deco_segment the deco module reads", async () => {
    // A migrated visitor's v7 cookie: `hero-copy` on, `buy-button` off, never rewritten by v8.
    const v7 = btoa(
      encodeURIComponent(JSON.stringify({ active: ["hero-copy"], inactiveDrawn: ["buy-button"] })),
    );
    // biome-ignore lint/suspicious/noDocumentCookie: the deco module reads the raw cookie
    document.cookie = `deco_segment=${v7}; path=/`;
    try {
      const api = await start({
        experiments: { "hero-copy": false, "buy-button": true },
        modules: ["deco", "click"],
      });
      document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      api!.flush();
      expect(names()).toEqual(["$pageview", "experiment_click"]);
      for (const event of events()) {
        expect(event[WIRE.exp]).toEqual({ "hero-copy": "off", "buy-button": "on" });
      }
    } finally {
      // biome-ignore lint/suspicious/noDocumentCookie: clears the cookie the test wrote
      document.cookie = "deco_segment=; path=/; max-age=0";
    }
  });

  it("sends no exp without experiments, so other sites' events are unchanged", async () => {
    await start({ experiments: {} });
    expect(events()[0][WIRE.exp]).toBeUndefined();
  });

  it("leaves the external tag alone when it booted first: one client per page", async () => {
    const track = vi.fn();
    w.__dqBooted = true;
    w.__dq = { track };
    const api = await start({ modules: ["click"] });
    expect(api?.track).toBe(track);
    expect(posts).toEqual([]);
  });

  it("hands the tests to the tag when the tag booted first", async () => {
    const setExperiment = vi.fn();
    w.__dqBooted = true;
    w.__dq = { track: vi.fn(), setExperiment };
    await start({ experiments: { "hero-copy": true, "buy-button": false } });
    expect(setExperiment.mock.calls).toEqual([
      ["hero-copy", "on"],
      ["buy-button", "off"],
    ]);
  });

  it("hands the tag no test within a test whose parent is off", async () => {
    const setExperiment = vi.fn();
    w.__dqBooted = true;
    w.__dq = { track: vi.fn(), setExperiment };
    await start({ experiments: { plp: false, "plp/b": false } });
    expect(setExperiment.mock.calls).toEqual([["plp", "off"]]);
  });

  it("collects nothing, and loads no module, when collection is off for this visitor", async () => {
    const { startAnalytics } = await import("./client.ts");
    // A development host without `dev`: the same skip the tag applies.
    expect(await startAnalytics({ modules: ["click"] })).toBeNull();
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(posts).toEqual([]);
    expect(w.__dq.track).toBeUndefined();
  });
});

const jwt = (claims: unknown) => {
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${part({ alg: "EdDSA", typ: "JWT" })}.${part(claims)}.${"A".repeat(86)}`;
};
const PUBLIC_KEY = jwt({
  use: "analytics",
  site_id: "s123",
  site_slug: "my-store",
  kid: "k1",
  iat: 1767000000,
});
const PRIVATE_KEY = jwt({ site: "my-store", kid: "k1", iat: 1767000000 });

describe("createAnalytics", () => {
  const create = async (options: Record<string, unknown>) => {
    const { createAnalytics } = await import("./client.ts");
    return createAnalytics({ dev: true, ...options } as never);
  };

  it("returns at once, and delivers the events tracked before the client loaded, in order", async () => {
    const analytics = await create({ publicKey: PUBLIC_KEY });
    analytics.track("banner_click", { banner: "natal" });
    expect(posts).toEqual([]);
    const api = (await analytics.ready) as Api;
    analytics.track("after_load");
    api.flush();
    expect(names()).toEqual(["$pageview", "banner_click", "after_load"]);
    expect(events()[1][WIRE.props]).toEqual({ banner: "natal" });
  });

  it("sends a signed public key to analytics.decocms.com, as `key` beside the events", async () => {
    await (await create({ publicKey: PUBLIC_KEY })).ready;
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe("https://analytics.decocms.com/_dq/e");
    expect(posts[0].body.key).toBe(PUBLIC_KEY);
  });

  it("keeps a signed key with its collector whatever an older snippet left on the page", async () => {
    w.__dq = { q: [], k: "dq_SiteKey000000000000000", e: "/_dq/e" };
    await (await create({ publicKey: PUBLIC_KEY })).ready;
    expect(posts[0].url).toBe("https://analytics.decocms.com/_dq/e");
    expect(posts[0].body.key).toBe(PUBLIC_KEY);
  });

  it("an explicit endpoint wins, and the modules and tests work as in startAnalytics", async () => {
    const analytics = await create({
      publicKey: PUBLIC_KEY,
      endpoint: "https://collector.example/_dq/e",
      modules: ["commerce"],
      experiments: { hero: true },
    });
    const api = (await analytics.ready) as Api;
    api.addToCart({ value: 5 });
    api.flush();
    expect(new Set(posts.map((p) => p.url))).toEqual(new Set(["https://collector.example/_dq/e"]));
    expect(names()).toEqual(["$pageview", "add_to_cart"]);
    expect(events()[0][WIRE.exp]).toEqual({ hero: "on" });
  });

  it("keeps a dq_ key's address: the page's own host", async () => {
    await (await create({ publicKey: "dq_SiteKey000000000000000" })).ready;
    expect(posts[0].url).toBe("/_dq/e");
    expect(posts[0].body.key).toBe("dq_SiteKey000000000000000");
  });

  it("called twice before it loads (StrictMode, two imports), counts one page view", async () => {
    const [a, b] = [
      await create({ publicKey: PUBLIC_KEY }),
      await create({ publicKey: PUBLIC_KEY }),
    ];
    a.track("from_a");
    b.track("from_b");
    const api = (await a.ready) as Api;
    await b.ready;
    api.flush();
    expect(names().sort()).toEqual(["$pageview", "from_a", "from_b"]);
  });

  it.each([
    ["the private key", PRIVATE_KEY],
    [
      "a public key that also works as a server key",
      jwt({ use: "analytics", site: "x", site_id: "x" }),
    ],
    ["a token that can't be read", "secret-part.!!!.secret-part"],
    ["another secret", "sk_live_secret-part"],
    ["nothing", undefined],
  ])("refuses %s: starts nothing, sends nothing, warns without printing it", async (_, key) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const beacon = vi.fn();
    vi.stubGlobal("navigator", { ...navigator, sendBeacon: beacon });
    const analytics = await create({ publicKey: key, modules: ["click"] });
    analytics.track("banner_click");
    expect(await analytics.ready).toBeNull();
    analytics.track("banner_click");
    // Core never ran: no global, no listener, no timer.
    expect(posts).toEqual([]);
    expect(beacon).not.toHaveBeenCalled();
    expect(w.__dq).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    const text = String(warn.mock.calls[0]);
    expect(text).toContain("analytics did not start");
    if (key) for (const part of key.split(".")) expect(text).not.toContain(part);
    warn.mockRestore();
  });

  it("startAnalytics refuses the private key too, and sends a signed one to the same address", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await start({ key: PRIVATE_KEY })).toBeNull();
    expect(posts).toEqual([]);
    expect(String(warn.mock.calls)).not.toContain(PRIVATE_KEY.split(".")[1]);
    warn.mockRestore();
    await start({ key: PUBLIC_KEY });
    expect(posts[0].url).toBe("https://analytics.decocms.com/_dq/e");
  });
});

describe("path: an app whose addresses hold ids", () => {
  const SECRET = "s3cr3t-id";
  const toTemplate = (p: string) => p.replace(/^\/orders\/[^/]+/, "/orders/:id");
  const url = "https://collector.example/_dq/e?path";
  const mine = () => posts.filter((p) => p.url === url);
  const from = (referrer: string) =>
    Object.defineProperty(document, "referrer", { value: referrer, configurable: true });
  beforeEach(() => {
    vi.stubGlobal("PerformanceObserver", undefined);
    vi.spyOn(performance, "getEntriesByName").mockReturnValue([{ startTime: 5 }] as never);
    history.replaceState({}, "", `/orders/${SECRET}?utm_source=${SECRET}&q=${SECRET}#${SECRET}`);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete (document as unknown as Record<string, unknown>).referrer;
    history.replaceState({}, "", "/");
  });

  it("sends only the mapped path, on every event and from every page, up to the last batch", async () => {
    from(`${location.origin}/orders/${SECRET}/items?q=${SECRET}`);
    const api = await start({
      endpoint: url,
      path: toTemplate,
      modules: ["vitals", "heatmap"],
    });
    api!.track("order_paid", { items: 2 });
    history.pushState({}, "", `/orders/${SECRET}-2`);
    window.dispatchEvent(new Event("pagehide"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const sent = mine().flatMap((p) => p.body.events);
    expect(sent.map((e) => e[WIRE.name])).toEqual(
      expect.arrayContaining(["$pageview", "order_paid", "$vitals"]),
    );
    for (const e of sent) {
      expect(e[WIRE.path]).toBe("/orders/:id");
      expect(e[WIRE.referrer]).toBe(`${location.origin}/orders/:id/items`);
      expect(e[WIRE.utm]).toBeUndefined();
    }
    expect(JSON.stringify(mine())).not.toContain(SECRET);
  });

  it("without it, the address goes out as always", async () => {
    from("https://news.example/story?id=1");
    await start({ endpoint: url });
    expect(mine()[0].body.events[0]).toMatchObject({
      [WIRE.path]: `/orders/${SECRET}`,
      [WIRE.referrer]: "https://news.example/story?id=1",
      [WIRE.utm]: { source: SECRET },
    });
  });

  it.each([
    [`https://news.example/${SECRET}?q=${SECRET}`, "https://news.example/"],
    [`android-app://${SECRET}/`, undefined],
    [SECRET, undefined],
  ])("of another site's referrer keeps only the origin: %s", async (referrer, expected) => {
    from(referrer);
    await start({ endpoint: url, path: toTemplate });
    expect(mine()[0].body.events[0][WIRE.referrer]).toBe(expected);
  });

  it.each([
    [
      "throws",
      () => {
        throw new Error("no");
      },
    ],
    ["returns nothing", () => undefined],
    ["returns an empty path", () => ""],
    ["returns an object", () => ({ toString: () => SECRET })],
  ])("says / when the function %s, never the real path", async (_, path) => {
    await start({ endpoint: url, path });
    expect(mine()[0].body.events[0][WIRE.path]).toBe("/");
    expect(JSON.stringify(mine())).not.toContain(SECRET);
  });

  it("does not open heatmap view mode, which shows Studio the page's address and text", async () => {
    history.replaceState({}, "", `/orders/${SECRET}?dq_view=1`);
    vi.stubGlobal("opener", {});
    await start({ endpoint: url, path: toTemplate });
    expect(document.querySelector('script[src*="_dq/v.js"]')).toBeNull();
    expect(mine()[0].body.events[0][WIRE.path]).toBe("/orders/:id");
  });

  it("reaches a tag that booted first, and warns that it already sent the address", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    w.__dqBooted = true;
    w.__dq = { track: vi.fn() };
    await start({ path: toTemplate });
    expect(w.__dq.path).toBe(toTemplate);
    expect(String(warn.mock.calls)).toContain("remove that tag");
    // Our own client started twice (StrictMode) is no such tag.
    await start({ path: toTemplate });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("sends no search term with it, and the term as always without it", async () => {
    const terms = () =>
      mine().flatMap((p) => p.body.events.filter((e) => e[WIRE.name] === "$search"));
    const api = await start({ endpoint: url, path: toTemplate, modules: ["engagement"] });
    api!.flush();
    expect(mine().length).toBeGreaterThan(0);
    expect(terms()).toEqual([]);
    expect(JSON.stringify(mine())).not.toContain(SECRET);
    for (const k of ["__dq", "__dqBooted", "__dqRegister"]) delete w[k];
    vi.resetModules();
    (await start({ endpoint: url, modules: ["engagement"] }))!.flush();
    expect(terms()).toHaveLength(1);
  });

  it.each([
    ["another origin", "https://collector.example/_dq/e?ref"],
    ["the page's own origin", "/_dq/e?ref"],
  ])("keeps the address out of Referer in every request, to %s", async (_, endpoint) => {
    const beacon = vi.fn((_url: string) => true);
    vi.stubGlobal("navigator", { sendBeacon: beacon });
    const policies = () =>
      vi
        .mocked(fetch)
        .mock.calls.filter(([u]) => u === endpoint)
        .map(([, init]) => init?.referrerPolicy);
    const api = await start({ endpoint, path: toTemplate });
    api!.track("a");
    api!.flush();
    api!.track("b");
    window.dispatchEvent(new Event("pagehide"));
    expect(policies()).toEqual(["strict-origin", "strict-origin", "strict-origin"]);
    // The beacon can't set a policy, so it is not used.
    expect(beacon.mock.calls.filter(([u]) => u === endpoint)).toEqual([]);
  });

  it("without it, leaves the referrer policy to the page", async () => {
    await start({ endpoint: url });
    expect(vi.mocked(fetch).mock.calls.at(-1)?.[1]?.referrerPolicy).toBeUndefined();
  });
});

describe("the last batch, when the page is hidden", () => {
  const CROSS = "https://collector.example/_dq/e";
  /** The names `sendBeacon` carried, per call; `ok` is what it answers. */
  const beacons = (ok = true) => {
    const sent: { url: string; blob: Blob }[] = [];
    const sendBeacon = (url: string, blob: Blob) => ok && sent.push({ url, blob }) > 0;
    vi.stubGlobal("navigator", { sendBeacon });
    return sent;
  };
  /** Earlier tests' clients still listen on this window: only this one's endpoint counts. */
  const hide = async (options: Record<string, unknown>) => {
    const api = await start(options);
    posts = [];
    api!.track("last_event");
    window.dispatchEvent(new Event("pagehide"));
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const lastPosts = (url: string) =>
    posts.filter((p) => p.url === url && p.body.events.some((e) => e[WIRE.name] === "last_event"));

  it("same origin: the beacon, as always, and no fetch", async () => {
    const sent = beacons();
    await hide({ endpoint: "/_dq/e?same" });
    expect(sent.filter((b) => b.url === "/_dq/e?same")).toHaveLength(1);
    expect(posts.filter((p) => p.url === "/_dq/e?same")).toEqual([]);
  });

  it("the page's own origin written in full is still same origin", async () => {
    const sent = beacons();
    const own = `${location.origin}/_dq/e?full`;
    await hide({ endpoint: own });
    expect(sent.filter((b) => b.url === own)).toHaveLength(1);
    expect(posts.filter((p) => p.url === own)).toEqual([]);
  });

  it("cross origin: a CORS keepalive fetch that needs no preflight, and no beacon", async () => {
    const sent = beacons();
    const url = `${CROSS}?cors`;
    await hide({ endpoint: url });
    expect(lastPosts(url)).toHaveLength(1);
    expect(sent.filter((b) => b.url === url)).toEqual([]);
    const init = vi
      .mocked(fetch)
      .mock.calls.filter(([u]) => u === url)
      .at(-1)?.[1];
    expect(init).toMatchObject({ keepalive: true, headers: { "Content-Type": "text/plain" } });
    expect(init?.mode).toBeUndefined();
  });

  it("cross origin: a refused fetch falls back to the beacon", async () => {
    const sent = beacons();
    const url = `${CROSS}?refused`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Promise.reject(new TypeError("quota"))),
    );
    await hide({ endpoint: url });
    expect(sent.filter((b) => b.url === url)).toHaveLength(1);
  });

  it("cross origin without keepalive support: the beacon", async () => {
    const sent = beacons();
    const url = `${CROSS}?old`;
    vi.stubGlobal("Request", class {});
    await hide({ endpoint: url });
    expect(sent.filter((b) => b.url === url)).toHaveLength(1);
    expect(lastPosts(url)).toEqual([]);
  });
});

describe("the same events as the standalone tag", () => {
  const out = mkdtempSync(join(tmpdir(), "dq-client-"));
  afterAll(() => rmSync(out, { recursive: true, force: true }));
  const esbuildBin = join(here, "../../../../../node_modules/.bin/esbuild");

  /** The bundle decocms/analytics serves as `/_dq/a.js` for a site with `click`: core, then the module. */
  function standalone(): string {
    return ["runtime/src/index.ts", "runtime/modules/click.ts"]
      .map((entry) => {
        const file = join(out, entry.replaceAll("/", "_"));
        execFileSync(esbuildBin, [
          join(here, entry),
          "--bundle",
          "--format=iife",
          "--minify",
          "--target=es2020",
          `--outfile=${file}.js`,
          "--log-level=warning",
        ]);
        return readFileSync(`${file}.js`, "utf-8");
      })
      .join("\n");
  }

  /** The keys of each event, the values that don't vary by run (`event_id`, `ts`) left out. */
  const shape = (es: Event[]) =>
    es.map((e) => {
      const { [WIRE.event_id]: _id, [WIRE.ts]: _ts, ...rest } = e;
      return rest;
    });

  it("a page view and a click reach the collector identically from either", async () => {
    const api = await start({ modules: ["click"] });
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    api!.flush();
    const native = posts.map((p) => ({ ...p.body, events: shape(p.body.events) }));

    const dom = new JSDOM("<!doctype html><body></body>", {
      url: location.href,
      runScripts: "outside-only",
      pretendToBeVisual: true,
    });
    const tagPosts: Post["body"][] = [];
    dom.window.fetch = (async (_url: string, init: RequestInit) => {
      tagPosts.push(JSON.parse(String(init.body)));
      return new Response(null, { status: 204 });
    }) as never;
    dom.window.eval(`window.__dq={s:"unknown",e:"/_dq/e",r:1,tier:0,dev:true};${standalone()}`);
    dom.window.document.body.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    dom.window.__dq.flush();
    dom.window.close();

    expect(native).toEqual(tagPosts.map((b) => ({ ...b, events: shape(b.events) })));
    expect(native.flatMap((b) => b.events).map((e) => e[WIRE.name])).toEqual([
      "$pageview",
      "experiment_click",
    ]);
  });
});
