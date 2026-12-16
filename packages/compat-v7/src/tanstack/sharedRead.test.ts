import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readShared, SHARED_CACHE_TIMEOUT_MS, sharedEntry } from "./sharedRead.ts";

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

const secret = "site-secret";

beforeEach(async () => {
  // `crypto.subtle` runs on real time: have the address ready before the clock is fake.
  vi.stubGlobal("caches", { default: fakeCache() });
  await sharedEntry(["site", "k"], secret);
  vi.unstubAllGlobals();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const opts = (load: () => Promise<string | null>) => ({
  key: ["site", "k"],
  secret,
  ttlMs: 20_000,
  load,
});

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
      await readShared({ key, secret, ttlMs: 1_000, load: async () => "v" });
    expect(cache.store.size).toBe(5);
  });

  it("the address depends on the secret and does not reveal the name", async () => {
    const cache = fakeCache();
    vi.stubGlobal("caches", { default: cache });
    await readShared(opts(async () => "v"));
    const other = vi.fn(async () => "w");
    expect(await readShared({ ...opts(other), secret: "another-secret" })).toEqual({ value: "w" });
    expect(cache.store.size).toBe(2);
    for (const url of cache.store.keys()) expect(url).toMatch(/\/[0-9a-f]{64}$/);
  });

  it("without a secret goes to load and never touches the cache", async () => {
    const cache = fakeCache();
    vi.stubGlobal("caches", { default: cache });
    for (const none of [undefined, "", 1])
      expect(await readShared({ ...opts(async () => "v"), secret: none })).toEqual({ value: "v" });
    expect(cache.match).not.toHaveBeenCalled();
    expect(cache.put).not.toHaveBeenCalled();
  });

  it("ignores a copy dated in the future", async () => {
    vi.stubGlobal("caches", { default: fakeCache() });
    await readShared(opts(async () => "v1"));
    vi.setSystemTime(Date.now() - 5_000);
    expect(await readShared(opts(async () => "v2"))).toEqual({ value: "v2" });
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

  it("waits once, not twice, for a cache that hangs, and does not ask it to write", async () => {
    const put = vi.fn(() => new Promise<never>(() => {}));
    vi.stubGlobal("caches", { default: { match: () => new Promise<never>(() => {}), put } });
    const done = vi.fn();
    void readShared(opts(async () => "v")).then(done);
    await vi.advanceTimersByTimeAsync(SHARED_CACHE_TIMEOUT_MS);
    expect(done).toHaveBeenCalledWith({ value: "v" });
    expect(put).not.toHaveBeenCalled();
  });

  it("a null key goes to load and never touches the cache", async () => {
    const cache = fakeCache();
    vi.stubGlobal("caches", { default: cache });
    const load = vi.fn(async () => "v");
    for (let i = 0; i < 2; i++)
      expect(await readShared({ ...opts(load), key: null })).toEqual({ value: "v" });
    expect(load).toHaveBeenCalledTimes(2);
    expect(cache.match).not.toHaveBeenCalled();
    expect(cache.put).not.toHaveBeenCalled();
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
