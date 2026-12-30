import { RequestContext } from "./requestContext";

/** Storage only. Values are serialized by the caller; expiration is absolute epoch ms. */
export interface CacheStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, expiresAt: number): Promise<void>;
  delete(key: string): Promise<void>;
  /**
   * Optional binary path. Large payloads (cached HTML) skip base64 + JSON: as
   * strings they cost ~5 copies of the body on the JS heap per write.
   */
  getBytes?(key: string): Promise<Uint8Array<ArrayBuffer> | null>;
  setBytes?(key: string, value: Uint8Array, expiresAt: number): Promise<void>;
}

/** Binary entry: 8-byte float64 `expiresAt` (little-endian) + payload. */
function packBytes(value: Uint8Array, expiresAt: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(8 + value.byteLength);
  new DataView(out.buffer).setFloat64(0, expiresAt, true);
  out.set(value, 8);
  return out;
}

function unpackBytes(raw: unknown): Uint8Array<ArrayBuffer> | null {
  const bytes =
    raw instanceof ArrayBuffer
      ? new Uint8Array(raw)
      : ArrayBuffer.isView(raw)
        ? new Uint8Array(raw.buffer as ArrayBuffer, raw.byteOffset, raw.byteLength)
        : null;
  if (!bytes || bytes.byteLength < 8) return null;
  const expiresAt = new DataView(bytes.buffer, bytes.byteOffset, 8).getFloat64(0, true);
  if (!Number.isFinite(expiresAt) || Date.now() >= expiresAt) return null;
  return bytes.subarray(8);
}

export interface CacheStorageContext {
  storage: CacheStorage | null;
  /** Include site, deployment and content revision. Never use a tenant-wide global binding. */
  scope: string;
  /**
   * Scope for build-independent DATA caches (`createFetchCache`): raw upstream
   * responses, keyed with a site-chosen data version instead of the build hash
   * and CMS revision so they survive deploys and publishes. Defaults to `scope`.
   */
  dataScope?: string;
  /**
   * Scope for caches keyed on their own inputs (`createCachedLoader` results,
   * cacheable section loaders): the props are in the key, so a publish that
   * changes them changes the key, and one that doesn't leaves the result valid.
   * The worker sets it without the CMS revision. Defaults to `scope`.
   */
  loaderScope?: string;
  /** Bypass both memory and shared storage for previews or private requests. */
  disabled?: boolean;
  waitUntil?: (work: Promise<unknown>) => void;
}

const BAG_KEY = "deco:cache-storage";

export function bindCacheStorage(context: CacheStorageContext): void {
  RequestContext.setBag(BAG_KEY, context);
}

export function getCacheStorageContext(): CacheStorageContext | undefined {
  return RequestContext.getBag<CacheStorageContext>(BAG_KEY);
}

/** Keep optional cache work alive on Workers, without letting storage errors fail a request. */
export function cacheBackground(work: Promise<unknown>): void {
  const safe = work.catch(() => {});
  getCacheStorageContext()?.waitUntil?.(safe);
}

export async function hashCacheKey(key: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

interface StoredValue {
  value: string;
  expiresAt: number;
}

function decode(raw: string | null): string | null {
  if (raw === null) return null;
  try {
    const entry = JSON.parse(raw) as StoredValue;
    return typeof entry.value === "string" &&
      Number.isFinite(entry.expiresAt) &&
      Date.now() < entry.expiresAt
      ? entry.value
      : null;
  } catch {
    return null;
  }
}

/** Bounded LRU adapter, useful in Node, development and tests. */
export function createMemoryCacheStorage(maxBytes = 32 * 1024 * 1024): CacheStorage {
  const entries = new Map<string, string>();
  let bytes = 0;
  function remove(key: string) {
    const old = entries.get(key);
    if (old !== undefined) bytes -= (key.length + old.length) * 2;
    entries.delete(key);
  }
  return {
    async get(key) {
      const raw = entries.get(key);
      const value = decode(raw ?? null);
      if (value === null) remove(key);
      else {
        entries.delete(key);
        entries.set(key, raw!);
      }
      return value;
    },
    async set(key, value, expiresAt) {
      remove(key);
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return;
      const raw = JSON.stringify({ value, expiresAt });
      const size = (key.length + raw.length) * 2;
      if (size > maxBytes) return;
      entries.set(key, raw);
      bytes += size;
      while (bytes > maxBytes) remove(entries.keys().next().value!);
    },
    async delete(key) {
      remove(key);
    },
  };
}

/** Structural binding type; the core has no Cloudflare package dependency. */
export interface CacheKVNamespace {
  get(key: string): Promise<string | null>;
  put(
    key: string,
    value: string | ArrayBuffer | Uint8Array,
    options: { expirationTtl: number },
  ): Promise<void>;
  delete(key: string): Promise<void>;
}

export function createKVCacheStorage(
  kv: CacheKVNamespace,
  prefix = "deco-cache:v1:",
): CacheStorage {
  const keyFor = async (key: string) => prefix + (await hashCacheKey(key));
  return {
    async get(key) {
      return decode(await kv.get(await keyFor(key)));
    },
    async set(key, value, expiresAt) {
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return;
      const raw = JSON.stringify({ value, expiresAt });
      // Leave space below KV's 25 MiB value limit. Oversized cache entries are optional.
      // UTF-8 takes at most 3 bytes per UTF-16 unit, so only a value that long needs the
      // exact count: encoding every write copied each entry once more just to measure it.
      const limit = 25 * 1024 * 1024;
      if (raw.length * 3 > limit && new TextEncoder().encode(raw).byteLength > limit) return;
      await kv.put(await keyFor(key), raw, {
        expirationTtl: Math.max(60, Math.ceil((expiresAt - Date.now()) / 1000)),
      });
    },
    async delete(key) {
      const k = await keyFor(key);
      await Promise.all([kv.delete(k), kv.delete(`b:${k}`)]);
    },
    async getBytes(key) {
      // Real KV bindings take a type argument; the structural type above stays string-only.
      const get = kv.get as unknown as (k: string, t: "arrayBuffer") => Promise<unknown>;
      return unpackBytes(await get.call(kv, `b:${await keyFor(key)}`, "arrayBuffer"));
    },
    async setBytes(key, value, expiresAt) {
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return;
      if (value.byteLength + 8 > 25 * 1024 * 1024) return;
      await kv.put(`b:${await keyFor(key)}`, packBytes(value, expiresAt), {
        expirationTtl: Math.max(60, Math.ceil((expiresAt - Date.now()) / 1000)),
      });
    },
  };
}

/** The app supplies the native cache and its origin; no global API detection in consumers. */
export function createWebCacheStorage(
  cache: Pick<Cache, "match" | "put" | "delete">,
  origin: string,
): CacheStorage {
  const requestFor = async (key: string) =>
    new Request(new URL(`/__deco_cache/${await hashCacheKey(key)}`, origin));
  return {
    async get(key) {
      const response = await cache.match(await requestFor(key));
      return decode(response ? await response.text() : null);
    },
    async set(key, value, expiresAt) {
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return;
      await cache.put(
        await requestFor(key),
        new Response(JSON.stringify({ value, expiresAt }), {
          headers: {
            "Cache-Control": `public, max-age=${Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000))}`,
          },
        }),
      );
    },
    async delete(key) {
      await Promise.all([
        cache.delete(await requestFor(key)),
        cache.delete(await requestFor(`b:${key}`)),
      ]);
    },
    async getBytes(key) {
      const response = await cache.match(await requestFor(`b:${key}`));
      return unpackBytes(response ? await response.arrayBuffer() : null);
    },
    async setBytes(key, value, expiresAt) {
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return;
      await cache.put(
        await requestFor(`b:${key}`),
        new Response(packBytes(value, expiresAt), {
          headers: {
            "Cache-Control": `public, max-age=${Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000))}`,
          },
        }),
      );
    },
  };
}

/** Reject values JSON would silently change, including dates, functions and circular references. */
function serialize(value: unknown): string | undefined {
  const seen = new Set<object>();
  function check(v: unknown): void {
    if (v === null || typeof v === "string" || typeof v === "boolean") return;
    if (typeof v === "number" && Number.isFinite(v)) return;
    // Optional object fields are common in section props. JSON omits them safely.
    if (v === undefined) return;
    if (typeof v !== "object" || seen.has(v)) throw new Error("Unsupported cached value");
    if (
      !Array.isArray(v) &&
      Object.getPrototypeOf(v) !== Object.prototype &&
      Object.getPrototypeOf(v) !== null
    ) {
      throw new Error("Unsupported cached object");
    }
    seen.add(v);
    // Index and key loops: `Object.values` copied every array and object it walked.
    if (Array.isArray(v)) for (let i = 0; i < v.length; i++) check(v[i]);
    else for (const key in v) check((v as Record<string, unknown>)[key]);
    seen.delete(v);
  }
  check(value);
  return JSON.stringify(value);
}

/**
 * Typed cache with a bounded, decoded memory tier. All remote access uses CacheStorage.
 * Call key() once per operation so a content change cannot redirect an in-flight write.
 * In-flight promises remain in the calling isolate; only completed results are persisted.
 */
export function createCacheStore<T>(
  namespace: string,
  maxEntries = 200,
  maxBytes = 4 * 1024 * 1024,
  sizeOf?: (value: T) => number,
  /**
   * `"data"`: key by `dataScope` — only for values that don't depend on the build.
   * `"loader"`: key by `loaderScope` — only for values whose key holds every
   * content input (props), so they don't depend on the rest of the decofile.
   */
  kind: "build" | "data" | "loader" = "build",
) {
  const local = new Map<string, { value: T; expiresAt: number; bytes: number }>();
  let bytes = 0;
  let generation = 0;
  function remove(key: string) {
    const entry = local.get(key);
    if (entry) bytes -= entry.bytes;
    local.delete(key);
  }
  /** `json`: the value's serialization when the caller already has it, so sizing doesn't stringify again. */
  function remember(key: string, value: T, expiresAt: number, json?: string) {
    remove(key);
    let size: number;
    try {
      size = sizeOf
        ? sizeOf(value)
        : Math.max(512, (key.length + ((json ?? JSON.stringify(value))?.length ?? 0)) * 2);
    } catch {
      size = 1024;
    }
    if (size > maxBytes) return;
    local.set(key, { value, expiresAt, bytes: size });
    bytes += size;
    while (local.size > 0 && (local.size > maxEntries || bytes > maxBytes))
      remove(local.keys().next().value!);
  }
  function get(key: string): T | undefined {
    if (getCacheStorageContext()?.disabled) return undefined;
    const entry = local.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      remove(key);
      return undefined;
    }
    local.delete(key);
    local.set(key, entry);
    return entry.value;
  }
  return {
    /** `keyKind` overrides the store's `kind` for this key (same memory tier and budget). */
    key(raw: string, keyKind: "build" | "data" | "loader" = kind): string {
      const context = getCacheStorageContext();
      const scope =
        (keyKind === "data"
          ? context?.dataScope
          : keyKind === "loader"
            ? context?.loaderScope
            : undefined) ?? context?.scope;
      return JSON.stringify([scope ?? "local", namespace, raw]);
    },
    get,
    async read(key: string): Promise<T | undefined> {
      const hit = get(key);
      if (hit !== undefined) return hit;
      const context = getCacheStorageContext();
      if (!context?.storage || context.disabled) return undefined;
      const gen = generation;
      try {
        const raw = await context.storage.get(key);
        if (gen !== generation) return undefined;
        const concurrent = get(key);
        if (concurrent !== undefined) return concurrent;
        if (raw === null) return undefined;
        const entry = JSON.parse(raw) as { value: T; expiresAt: number };
        if (!Number.isFinite(entry.expiresAt) || Date.now() >= entry.expiresAt) return undefined;
        remember(key, entry.value, entry.expiresAt, raw);
        return entry.value;
      } catch {
        return undefined;
      }
    },
    set(key: string, value: T, expiresAt: number, persist = true): void {
      if (
        getCacheStorageContext()?.disabled ||
        !Number.isFinite(expiresAt) ||
        expiresAt <= Date.now()
      )
        return;
      const storage = persist ? getCacheStorageContext()?.storage : null;
      let raw: string | undefined;
      try {
        if (storage) raw = serialize({ value, expiresAt });
      } catch {
        /* Non-serializable results remain in the memory tier. */
      }
      // The memory tier is sized from the same serialization the storage gets.
      remember(key, value, expiresAt, raw);
      if (storage && raw !== undefined) cacheBackground(storage.set(key, raw, expiresAt));
    },
    delete(key: string): void {
      remove(key);
    },
    /** Local eviction only. Shared invalidation uses a new scope/version or storage.delete(). */
    clear(): void {
      local.clear();
      bytes = 0;
      generation++;
    },
    get size(): number {
      return local.size;
    },
    get estimatedBytes(): number {
      return bytes;
    },
    *entries(): IterableIterator<[string, T]> {
      for (const [key, entry] of local) yield [key, entry.value];
    },
  };
}
