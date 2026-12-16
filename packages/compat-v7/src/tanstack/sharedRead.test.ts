import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readShared, SHARED_CACHE_TIMEOUT_MS } from "./sharedRead.ts";

/** A data center's `caches.default`. Ignores `max-age`, so the age check is the module's own. */
function fakeCache() {
  const store = new Map<string, Response>();
  return {
    store,
    match: vi.fn(async (key: string) => store.get(key)?.clone()),
    put: vi.fn(async (key: string, res: Response) => {
      store.set(key, res);
    }),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const opts = (load: () => Promise<string | null>) => ({ key: ["site", "k"], ttlMs: 20_000, load });

describe("readShared", () => {
  it("one load serves every caller until the copy expires", async () => {
    vi.stubGlobal("caches", { default: fakeCache() });
    const load = vi.fn(async () => "v1");
    for (let i = 0; i < 5; i++) expect(await readShared(opts(load))).toEqual({ value: "v1" });
    expect(load).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(20_000);
    load.mockResolvedValue("v2");
    expect(await readShared(opts(load))).toEqual({ value: "v2" });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("shares a missing key, and tells it apart from an empty value", async () => {
    vi.stubGlobal("caches", { default: fakeCache() });
    const missing = vi.fn(async () => null);
    await readShared(opts(missing));
    expect(await readShared(opts(missing))).toEqual({ value: null });
    expect(missing).toHaveBeenCalledTimes(1);
    const empty = vi.fn(async () => "");
    await readShared({ ...opts(empty), key: ["site", "empty"] });
    expect(await readShared({ ...opts(empty), key: ["site", "empty"] })).toEqual({ value: "" });
  });

  it("keys of different sites, or with separators inside, never collide", async () => {
    const cache = fakeCache();
    vi.stubGlobal("caches", { default: cache });
    for (const key of [["a", "k"], ["b", "k"], ["a/k"], ["a", "k?x=1"], ["", "k"]])
      await readShared({ key, ttlMs: 1_000, load: async () => "v" });
    expect(cache.store.size).toBe(5);
  });

  it("a failed load throws and is not shared", async () => {
    const cache = fakeCache();
    vi.stubGlobal("caches", { default: cache });
    await expect(
      readShared(
        opts(async () => {
          throw new Error("kv down");
        }),
      ),
    ).rejects.toThrow("kv down");
    expect(cache.store.size).toBe(0);
  });

  it("allowLoad: false answers from the copy or not at all", async () => {
    vi.stubGlobal("caches", { default: fakeCache() });
    const load = vi.fn(async () => "v");
    expect(await readShared({ ...opts(load), allowLoad: false })).toBeUndefined();
    await readShared(opts(load));
    expect(await readShared({ ...opts(load), allowLoad: false })).toEqual({ value: "v" });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("goes to load when the Cache API is missing, fails or hangs", async () => {
    const load = vi.fn(async () => "v");
    expect(await readShared(opts(load))).toEqual({ value: "v" });
    const fail = () => {
      throw new Error("no cache here");
    };
    vi.stubGlobal("caches", { default: { match: fail, put: fail } });
    expect(await readShared(opts(load))).toEqual({ value: "v" });
    const hang = () => new Promise<never>(() => {});
    vi.stubGlobal("caches", { default: { match: hang, put: hang } });
    const pending = readShared(opts(load));
    await vi.advanceTimersByTimeAsync(SHARED_CACHE_TIMEOUT_MS * 2);
    expect(await pending).toEqual({ value: "v" });
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("hands the write to waitUntil instead of holding the caller", async () => {
    vi.stubGlobal("caches", {
      default: { match: async () => undefined, put: () => new Promise(() => {}) },
    });
    const waitUntil = vi.fn();
    expect(await readShared({ ...opts(async () => "v"), waitUntil })).toEqual({ value: "v" });
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });
});
