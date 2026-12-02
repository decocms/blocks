// @vitest-environment node

import { loadBlocks, registerGlobalBlocks, setBlocks } from "@decocms/blocks/cms";
import { clearLoaderCache, createCachedLoader } from "@decocms/blocks/sdk/cachedLoader";
import { type CacheKVNamespace, createKVCacheStorage } from "@decocms/blocks/sdk/cacheStorage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDecoWorkerEntry } from "./workerEntry";

// A CMS publish changes the decofile revision. The response cache keys each
// page on its own content, not on the revision: a publish re-renders the pages
// it changed, with the new content, and the others stay cached. Loaders are
// keyed on their props, so a publish doesn't run them again either.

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
    body: JSON.stringify({ data: { component: "Shelf", pageUrl: "https://shop.test/natal" } }),
  });

const PAGE = "website/pages/Page.tsx";

/** Two pages sharing a saved shelf, one landing with its own banner, and the site block. */
function decofile(edits: { banner?: string; shelf?: string; header?: string; app?: string } = {}) {
  return {
    site: { __resolveType: "site/apps/site.ts", global: [{ __resolveType: "Header" }] },
    Header: { __resolveType: "site/sections/Header.tsx", text: edits.header ?? "h1" },
    vtex: { __resolveType: "vtex/mod.ts", account: edits.app ?? "store" },
    Shelf: { __resolveType: "site/sections/Shelf.tsx", title: edits.shelf ?? "s1" },
    Banner: { __resolveType: "site/sections/Banner.tsx", title: edits.banner ?? "b1" },
    "pages-home": { __resolveType: PAGE, path: "/", sections: [{ __resolveType: "Shelf" }] },
    "pages-produtos": {
      __resolveType: PAGE,
      path: "/produtos",
      sections: [{ __resolveType: "Shelf" }],
    },
    "pages-natal": { __resolveType: PAGE, path: "/natal", sections: [{ __resolveType: "Banner" }] },
  };
}

let publishes = 0;
function publish(edits: Parameters<typeof decofile>[0] = {}) {
  publishes++;
  setBlocks(decofile(edits), `rev-${publishes}`);
}

/** An origin whose body says which publish rendered it. */
function origin(kind: "html" | "serverFn" = "html") {
  return {
    fetch: vi.fn(
      async (request: Request) =>
        new Response(`${kind} ${new URL(request.url).pathname} @ rev-${publishes}`, {
          headers:
            kind === "html"
              ? { "content-type": "text/html" }
              : { "content-type": "application/json", "X-Deco-Cacheable": "true" },
        }),
    ),
  };
}

type Worker = ReturnType<typeof createDecoWorkerEntry>;

async function warm(worker: Worker, bindings: Record<string, unknown>, paths: string[]) {
  for (const path of paths) await (await worker.fetch(page(path), bindings, ctx)).text();
  await flush();
}

async function status(worker: Worker, bindings: Record<string, unknown>, path: string) {
  const res = await worker.fetch(page(path), bindings, ctx);
  return `${res.headers.get("X-Cache")} ${await res.text()}`;
}

let clockOffsetMs = 0;

beforeEach(() => {
  clearLoaderCache();
  clockOffsetMs = 0;
  publishes = 0;
  const realNow = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + clockOffsetMs);
  publish();
});

afterEach(() => vi.restoreAllMocks());

describe("response cache across CMS publishes", () => {
  it("a publish re-renders only the pages it changed, with the new content", async () => {
    const worker = createDecoWorkerEntry(origin(), options);
    const bindings = env();
    await warm(worker, bindings, ["/", "/produtos", "/natal"]);

    publish({ banner: "b2" }); // only /natal uses Banner
    clockOffsetMs = 10_000; // inside every page's freshness
    expect(await status(worker, bindings, "/natal")).toBe("MISS html /natal @ rev-2");
    expect(await status(worker, bindings, "/")).toBe("HIT html / @ rev-1");
    expect(await status(worker, bindings, "/produtos")).toBe("HIT html /produtos @ rev-1");
  });

  it("a publish during the render drops the write: the old body never becomes fresh", async () => {
    let release = () => {};
    const rendering = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = () => {};
    const renderStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let calls = 0;
    const worker = createDecoWorkerEntry(
      {
        fetch: async (request: Request) => {
          calls++;
          const body = `html ${new URL(request.url).pathname} @ rev-${publishes}`;
          if (calls === 1) {
            started();
            await rendering; // the first render read the old content, then waits
          }
          return new Response(body, { headers: { "content-type": "text/html" } });
        },
      },
      options,
    );
    const bindings = env();

    const first = worker.fetch(page("/natal"), bindings, ctx);
    await renderStarted;
    publish({ banner: "b2" }); // lands while /natal renders
    release();
    expect(await (await first).text()).toBe("html /natal @ rev-1");
    await flush();

    expect(await status(worker, bindings, "/natal")).toBe("MISS html /natal @ rev-2");
  });

  it("a saved block shared by two pages re-renders both, and only them", async () => {
    const worker = createDecoWorkerEntry(origin(), options);
    const bindings = env();
    await warm(worker, bindings, ["/", "/produtos", "/natal"]);

    publish({ shelf: "s2" });
    expect(await status(worker, bindings, "/")).toBe("MISS html / @ rev-2");
    expect(await status(worker, bindings, "/produtos")).toBe("MISS html /produtos @ rev-2");
    expect(await status(worker, bindings, "/natal")).toBe("HIT html /natal @ rev-1");
  });

  it("a global block (the site's header, an app's config) re-renders every page", async () => {
    const worker = createDecoWorkerEntry(origin(), options);
    const bindings = env();
    await warm(worker, bindings, ["/", "/natal"]);

    publish({ header: "h2" });
    expect(await status(worker, bindings, "/")).toBe("MISS html / @ rev-2");
    expect(await status(worker, bindings, "/natal")).toBe("MISS html /natal @ rev-2");
    await flush();

    publish({ header: "h2", app: "other-store" }); // a block no page reaches
    expect(await status(worker, bindings, "/")).toBe("MISS html / @ rev-3");
    expect(await status(worker, bindings, "/natal")).toBe("MISS html /natal @ rev-3");
  });

  it("a path with no CMS page stays keyed on the whole revision", async () => {
    const worker = createDecoWorkerEntry(origin(), options);
    const bindings = env();
    await warm(worker, bindings, ["/busca"]);

    publish({ banner: "b2" });
    expect(await status(worker, bindings, "/busca")).toBe("MISS html /busca @ rev-2");
  });

  it("POST server-fn data (no page in its key) stays keyed on the whole revision", async () => {
    const worker = createDecoWorkerEntry(origin("serverFn"), options);
    const bindings = env();
    await (await worker.fetch(post(), bindings, ctx)).text();
    await flush();

    publish({ shelf: "s2" });
    const res = await worker.fetch(post(), bindings, ctx);
    expect(res.headers.get("X-Cache")).toBe("MISS");
    expect(await res.text()).toBe("serverFn /_serverFn/abc123 @ rev-2");
  });

  it("a cached loader survives a publish", async () => {
    const calls = vi.fn(async (props: { q: string }) => ({ q: props.q, at: publishes }));
    const loader = createCachedLoader("test/products", calls, {
      policy: "stale-while-revalidate",
      maxAge: 60_000,
    });
    const worker = createDecoWorkerEntry(
      {
        fetch: async () =>
          new Response(JSON.stringify(await loader({ q: "vestido" })), {
            headers: { "content-type": "text/html" },
          }),
      },
      options,
    );
    const bindings = env();
    await (await worker.fetch(page("/busca"), bindings, ctx)).text();
    await flush();
    clearLoaderCache(); // only the shared storage remains, as in a new isolate
    publish({ banner: "b2" });
    await (await worker.fetch(page("/busca"), bindings, ctx)).text();
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it("a GET server function (SPA navigation data) takes its page's key", async () => {
    const worker = createDecoWorkerEntry(origin(), options);
    const bindings = env();
    const nav = () =>
      worker.fetch(
        new Request(
          `https://shop.test/_serverFn/loadCmsPage?payload=${encodeURIComponent(
            JSON.stringify({ data: { path: "/natal" } }),
          )}`,
        ),
        bindings,
        ctx,
      );
    await (await nav()).text();
    await flush();

    publish({ shelf: "s2" }); // not on /natal
    expect((await nav()).headers.get("X-Cache")).toBe("HIT");
    await flush();

    publish({ shelf: "s2", banner: "b2" }); // on /natal
    const res = await nav();
    expect(res.headers.get("X-Cache")).toBe("MISS");
    expect(await res.text()).toBe("html /_serverFn/loadCmsPage @ rev-3");
  });

  it("a background revalidation a publish overtakes doesn't store the old body", async () => {
    let release = () => {};
    const rendering = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = () => {};
    const renderStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let calls = 0;
    const worker = createDecoWorkerEntry(
      {
        fetch: async (request: Request) => {
          calls++;
          const body = `html ${new URL(request.url).pathname} @ rev-${publishes}`;
          if (calls === 2) {
            started();
            await rendering; // the background refresh read the old content, then waits
          }
          return new Response(body, { headers: { "content-type": "text/html" } });
        },
      },
      options,
    );
    const bindings = env();
    await warm(worker, bindings, ["/natal"]);

    clockOffsetMs = 200_000; // past fresh, inside SWR: served stale, refreshed in background
    expect(await status(worker, bindings, "/natal")).toBe("STALE-HIT html /natal @ rev-1");
    await renderStarted;
    publish({ banner: "b2" });
    release();
    await flush();

    expect(await status(worker, bindings, "/natal")).toBe("MISS html /natal @ rev-2");
  });

  it("a cached loader runs again when an app's config changes, not on a page edit", async () => {
    const calls = vi.fn(async (props: { q: string }) => ({ q: props.q, at: publishes }));
    const loader = createCachedLoader("test/config-dependent", calls, {
      policy: "stale-while-revalidate",
      maxAge: 60_000,
    });
    const worker = createDecoWorkerEntry(
      {
        fetch: async () =>
          new Response(JSON.stringify(await loader({ q: "vestido" })), {
            headers: { "content-type": "text/html" },
          }),
      },
      options,
    );
    const bindings = env();
    const run = async () => {
      await (await worker.fetch(page("/busca"), bindings, ctx)).text();
      await flush();
      clearLoaderCache(); // only the shared storage remains, as in a new isolate
    };
    await run();
    publish({ banner: "b2" });
    await run();
    expect(calls).toHaveBeenCalledTimes(1);

    publish({ banner: "b2", app: "other-sales-channel" }); // the VTEX app block
    await run();
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it("kill switch: DECO_RESPONSE_CACHE_KEY=revision keys pages and loaders on the revision", async () => {
    const calls = vi.fn(async (props: { q: string }) => ({ q: props.q }));
    const loader = createCachedLoader("test/kill-switch", calls, {
      policy: "stale-while-revalidate",
      maxAge: 60_000,
    });
    const worker = createDecoWorkerEntry(
      {
        fetch: async (request: Request) => {
          await loader({ q: "x" });
          return new Response(`html ${new URL(request.url).pathname} @ rev-${publishes}`, {
            headers: { "content-type": "text/html" },
          });
        },
      },
      options,
    );
    const bindings = { ...env(), DECO_RESPONSE_CACHE_KEY: "revision" };
    await warm(worker, bindings, ["/", "/natal"]);
    clearLoaderCache();

    publish({ banner: "b2" }); // only /natal uses Banner, but the switch keys on the revision
    expect(await status(worker, bindings, "/")).toBe("MISS html / @ rev-2");
    expect(calls).toHaveBeenCalledTimes(2);
  });

  // Last: `registerGlobalBlocks` is process-wide.
  it("a block site code reads by name is global once registered", async () => {
    const worker = createDecoWorkerEntry(
      {
        fetch: async (request: Request) => {
          // /natal reads the Shelf by name; only / and /produtos reference it.
          const shelf = (loadBlocks().Shelf as { title: string }).title;
          return new Response(`html ${new URL(request.url).pathname} shelf=${shelf}`, {
            headers: { "content-type": "text/html" },
          });
        },
      },
      options,
    );
    const bindings = env();
    await warm(worker, bindings, ["/natal"]);
    publish({ shelf: "s2" });
    // Unregistered, the read is invisible to the key: /natal keeps the old shelf.
    expect(await status(worker, bindings, "/natal")).toBe("HIT html /natal shelf=s1");

    registerGlobalBlocks(["Shelf"]);
    expect(await status(worker, bindings, "/natal")).toBe("MISS html /natal shelf=s2");
    await flush();
    publish({ shelf: "s3" });
    expect(await status(worker, bindings, "/natal")).toBe("MISS html /natal shelf=s3");
  });
});

describe('response cache across CMS publishes, onContentChange: "stale"', () => {
  const stale = { ...options, onContentChange: "stale" as const };

  it("a page a publish didn't touch stays fresh; one it did is served stale, then fresh", async () => {
    const worker = createDecoWorkerEntry(origin(), stale);
    const bindings = env();
    await warm(worker, bindings, ["/", "/natal"]);

    publish({ banner: "b2" }); // only /natal uses Banner
    clockOffsetMs = 10_000; // inside every page's freshness
    expect(await status(worker, bindings, "/")).toBe("HIT html / @ rev-1");
    expect(await status(worker, bindings, "/natal")).toBe("STALE-HIT html /natal @ rev-1");
    await flush();
    expect(await status(worker, bindings, "/natal")).toBe("HIT html /natal @ rev-2");
  });

  it("a global block serves every page stale, never fresh, then each re-renders", async () => {
    const worker = createDecoWorkerEntry(origin(), stale);
    const bindings = env();
    await warm(worker, bindings, ["/", "/natal"]);

    publish({ header: "h2" });
    expect(await status(worker, bindings, "/")).toBe("STALE-HIT html / @ rev-1");
    expect(await status(worker, bindings, "/natal")).toBe("STALE-HIT html /natal @ rev-1");
    await flush();
    expect(await status(worker, bindings, "/")).toBe("HIT html / @ rev-2");
    expect(await status(worker, bindings, "/natal")).toBe("HIT html /natal @ rev-2");
  });

  it("an outdated copy past the SWR window is a MISS", async () => {
    const worker = createDecoWorkerEntry(origin(), stale);
    const bindings = env();
    await warm(worker, bindings, ["/natal"]);

    publish({ header: "h2" });
    clockOffsetMs = 365 * 24 * 3600 * 1000; // past every profile's SWR window
    expect(await status(worker, bindings, "/natal")).toBe("MISS html /natal @ rev-2");
  });

  it("is chosen by DECO_CACHE_ON_CONTENT_CHANGE when the option is unset", async () => {
    const worker = createDecoWorkerEntry(origin(), options);
    const bindings = { ...env(), DECO_CACHE_ON_CONTENT_CHANGE: "stale" };
    await warm(worker, bindings, ["/natal"]);

    publish({ banner: "b2" });
    expect(await status(worker, bindings, "/natal")).toBe("STALE-HIT html /natal @ rev-1");
  });

  it("the kill switch wins: keyed on the revision, a publish is a MISS", async () => {
    const worker = createDecoWorkerEntry(origin(), stale);
    const bindings = { ...env(), DECO_RESPONSE_CACHE_KEY: "revision" };
    await warm(worker, bindings, ["/natal"]);

    publish({ header: "h2" });
    expect(await status(worker, bindings, "/natal")).toBe("MISS html /natal @ rev-2");
  });

  it("a publish during the background refresh drops the write: the copy stays stale", async () => {
    let gate: Promise<void> | null = null;
    let release = () => {};
    let started = () => {};
    const renderStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const worker = createDecoWorkerEntry(
      {
        fetch: async (request: Request) => {
          const body = `html ${new URL(request.url).pathname} @ rev-${publishes}`;
          if (gate) {
            started();
            await gate;
          }
          return new Response(body, { headers: { "content-type": "text/html" } });
        },
      },
      stale,
    );
    const bindings = env();
    await warm(worker, bindings, ["/natal"]);

    publish({ header: "h2" });
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    expect(await status(worker, bindings, "/natal")).toBe("STALE-HIT html /natal @ rev-1");
    await renderStarted;
    publish({ header: "h3" }); // lands while the refresh renders rev-2
    gate = null;
    release();
    await flush();

    expect(await status(worker, bindings, "/natal")).toBe("STALE-HIT html /natal @ rev-1");
    await flush();
    expect(await status(worker, bindings, "/natal")).toBe("HIT html /natal @ rev-3");
  });
});
