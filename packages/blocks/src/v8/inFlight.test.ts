// @vitest-environment node
/**
 * Requests on a runtime that stops a request's I/O with its response
 * (Cloudflare Workers): block fetches are never shared across requests, so a
 * fetch whose request went away is never awaited by another one; the next
 * request that needs the body fetches it itself. (Draft reads under one
 * release check are shared, and kept alive.)
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCMS, resetForTests } from "./cms";
import { matchRoute } from "./matchRoute";
import { docsBlocks, fakeDelivery, fakeStudio } from "./testFixtures";
import type { Blocks } from "./types";

const SITE = "acme";
const BACKGROUND_HOOK = Symbol.for("decocms.blocks.background");

/**
 * A request's I/O context, as workerd keeps one: alive while its handler
 * runs and while a promise it gave `waitUntil` is pending. A response that
 * arrives once it is gone never reaches anyone.
 */
class RequestContext {
  #ended = false;
  #kept = 0;
  get alive(): boolean {
    return !this.#ended || this.#kept > 0;
  }
  end(): void {
    this.#ended = true;
  }
  waitUntil(promise: Promise<unknown>): void {
    this.#kept++;
    const done = () => {
      this.#kept--;
    };
    promise.then(done, done);
  }
}

/** A fake workerd: requests in their own contexts, `fetch` bound to the caller's, `waitUntil` as the background hook. */
function fakeRuntime(
  api: { fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response> },
  options: { waitUntil: boolean },
) {
  const contexts = new AsyncLocalStorage<RequestContext>();
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const ctx = contexts.getStore();
    const response = await api.fetch(input, init);
    await new Promise((resolve) => setTimeout(resolve, 1));
    // The request that started it is gone: the I/O is cancelled, the promise never settles.
    if (ctx !== undefined && !ctx.alive) return new Promise<Response>(() => {});
    return response;
  });
  if (options.waitUntil) {
    (globalThis as Record<symbol, unknown>)[BACKGROUND_HOOK] = (task: () => Promise<void>) => {
      const promise = task();
      contexts.getStore()?.waitUntil(promise);
    };
  }
  return {
    /** Runs `handler` as one request; its context ends with its answer. */
    async serve<T>(handler: () => Promise<T>): Promise<T> {
      const ctx = new RequestContext();
      try {
        return await contexts.run(ctx, handler);
      } finally {
        ctx.end();
      }
    },
  };
}

beforeEach(() => resetForTests());
afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[BACKGROUND_HOOK];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const blocks = (): Blocks => ({
  ...docsBlocks(),
  "site/sections/Text.tsx": (props: unknown) => props,
});

/** A catch-all page, a product page and the redirects block, with a rule for /shirts. */
function site(): Record<string, unknown> {
  return {
    catchAll: {
      __resolveType: "page",
      path: "/*",
      sections: [{ __resolveType: "site/sections/Text.tsx", text: "catch-all" }],
    },
    product: {
      __resolveType: "page",
      path: "/p/:slug",
      sections: [{ __resolveType: "site/sections/Text.tsx", text: "product" }],
    },
    Redirects: {
      __resolveType: "redirects",
      redirects: [{ from: "/shirts", to: "/p/shirt", permanent: true }],
    },
  };
}

/** The binding flow: routes, prefetch, redirects (a matching rule answers 302), resolve. */
async function page(cms: ReturnType<typeof createCMS>, path: string): Promise<string> {
  const c = cms.forRelease();
  const [routes] = await c.routes();
  const match = matchRoute(path, { routes: routes ?? [] });
  if (match.kind === "match") c.prefetch(match.entry.name);
  const [rules] = await c.redirects();
  const rule = (rules ?? []).find((r) => (r as { from?: string }).from === path);
  if (rule) return "302";
  if (match.kind !== "match") return "404";
  const [body, error] = await c.resolve<{ sections: { text: string }[] }>(match.entry.name);
  if (error) return `error: ${error.message}`;
  return body?.sections.map((s) => s.text).join(",") ?? "";
}

/** The worker's page cache on a HIT: only the cache key's revision, pinned on the page. */
async function cacheKey(cms: ReturnType<typeof createCMS>, path: string): Promise<string> {
  const c = cms.forRelease();
  const [routes] = await c.routes();
  const match = matchRoute(path, { routes: routes ?? [] });
  if (match.kind === "match") c.prefetch(match.entry.name);
  return c.revision();
}

/** `promise`'s value, or "hung" when it hasn't settled within `ms`. */
function within<T>(promise: Promise<T>, ms = 1000): Promise<T | "hung"> {
  return Promise.race([promise, new Promise<"hung">((r) => setTimeout(() => r("hung"), ms))]);
}

describe("a prefetch whose request ended first", () => {
  it("a redirect: the next request that needs the prefetched page gets it", async () => {
    const api = fakeDelivery();
    await api.publish(site());
    const runtime = fakeRuntime(api, { waitUntil: true });
    const cms = createCMS({ blocks: blocks(), site: SITE });
    // The catch-all page answers after the redirect's request has answered.
    const release = api.hold(`blocks/${api.hashOf("catchAll")}.json`);
    expect(await runtime.serve(() => page(cms, "/shirts"))).toBe("302");
    release();
    expect(await within(runtime.serve(() => page(cms, "/nope")))).toBe("catch-all");
  });

  it("a page-cache HIT: the next miss on that page renders", async () => {
    const api = fakeDelivery();
    await api.publish(site());
    const runtime = fakeRuntime(api, { waitUntil: true });
    const cms = createCMS({ blocks: blocks(), site: SITE });
    await runtime.serve(() => page(cms, "/")); // warm: the index and the redirects block
    const release = api.hold(`blocks/${api.hashOf("product")}.json`);
    expect(await runtime.serve(() => cacheKey(cms, "/p/a"))).toMatch(/-/);
    release();
    expect(await within(runtime.serve(() => page(cms, "/p/b")))).toBe("product");
  });

  it("with nothing to keep it alive, the next request never waits on the orphaned fetch: it fetches its own", async () => {
    const api = fakeDelivery();
    await api.publish(site());
    const runtime = fakeRuntime(api, { waitUntil: false });
    const cms = createCMS({ blocks: blocks(), site: SITE });
    const key = `blocks/${api.hashOf("catchAll")}.json`;
    const release = api.hold(key);
    expect(await runtime.serve(() => page(cms, "/shirts"))).toBe("302");
    release();
    expect(await within(runtime.serve(() => page(cms, "/nope")))).toBe("catch-all");
    expect(api.keys().filter((k) => k === key)).toHaveLength(2);
  });
});

describe("a draft read whose request ended first", () => {
  it("another request sharing its release check gets the draft", async () => {
    const api = fakeDelivery();
    await api.publish(site());
    const studio = fakeStudio();
    const pointer = studio.draft({
      set: { Note: { __resolveType: "site/sections/Text.tsx", text: "draft" } },
    });
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const runtime = fakeRuntime(
      {
        async fetch(input, init) {
          if (new URL(String(input)).pathname.includes("/drafts/")) {
            await held;
            return studio.fetch(input, init);
          }
          return api.fetch(input, init);
        },
      },
      { waitUntil: true },
    );
    const cms = createCMS({ blocks: blocks(), site: SITE });
    await runtime.serve(() => page(cms, "/"));
    const releaseCheck = await cms.checkRelease();
    // The first request starts the draft read and answers before it settles
    // (another part of it failed, its client went away).
    await runtime.serve(async () => {
      void cms
        .forDraft(pointer, { releaseCheck })
        .revision()
        .catch(() => {});
    });
    release();
    // The next request under the same check shares that read.
    const second = runtime.serve(async () => {
      const [note] = await cms
        .forDraft(pointer, { releaseCheck })
        .resolve<{ text: string }>("Note", { run: false });
      return note?.text;
    });
    expect(await within(second)).toBe("draft");
  });
});
