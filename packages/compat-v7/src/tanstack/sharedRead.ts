/**
 * One value read from a billed store (Workers KV), shared by every isolate of a
 * data center through the Cache API.
 * The same module as 7.x's `@decocms/blocks/sdk/sharedRead`.
 *
 * KV bills each `get`, `cacheTtl` or not, and a value polled by every isolate
 * costs one read per isolate per interval. The Cache API is not billed as KV, so
 * the first isolate past `ttlMs` reads the store and the others take its answer:
 * reads grow with data centers instead of isolates.
 *
 * Only finished values are shared, never a pending promise: a Workers promise
 * settles only while the request that created it is alive. So isolates that find
 * the copy expired at the same moment each read the store; that is expected.
 *
 * Workers of different sites can run on one zone, and a zone has one cache. So the
 * address of a copy is an HMAC under a secret of the site: without the secret, a
 * Worker can compute neither the address to read nor the one to write.
 *
 * Where the Cache API does nothing (`*.workers.dev`) or is missing (Node), every
 * call goes to `load`. `allowLoad` is how a caller that asks more often than it
 * wants to pay for keeps its own ceiling.
 */

/** How long a request waits for the Cache API before going on without it. */
export const SHARED_CACHE_TIMEOUT_MS = 250;

/** Not a routable host: nothing outside the Worker can read or fill these. */
const KEY_ORIGIN = "https://deco-shared-read.internal/";
const READ_AT_HEADER = "x-deco-read-at";
const MISSING_HEADER = "x-deco-missing";

/** Env var with the secret that hides the addresses: one per site, provisioned with it. */
export const SHARED_SECRET_ENV = "DECO_SITE_TOKEN";

export interface CacheLike {
  match(key: string): Promise<Response | undefined>;
  put(key: string, response: Response): Promise<void>;
}

export interface SharedReadOptions {
  /** Names the value: whose it is (site), then which one. `null` when the caller
   *  can't say: no sharing. */
  key: readonly string[] | null;
  /** The site's `SHARED_SECRET_ENV`. Not a non-empty string: no sharing. */
  secret: unknown;
  /** How long the data center's copy is used. */
  ttlMs: number;
  /** Reads the store. A throw reaches the caller and is never shared. */
  load: () => Promise<string | null>;
  /** `false`: answer from the shared copy or not at all. Default `true`. */
  allowLoad?: boolean;
  /** Keeps the write alive past the response. Without it the write is awaited. */
  waitUntil?: (promise: Promise<unknown>) => void;
}

/** Addresses already computed, so a request doesn't pay the HMAC again. Finished values
 *  only. Bounded: the A/B config has one key per hostname. */
const addresses = new Map<string, string>();
const MAX_ADDRESSES = 200;

export interface SharedEntry {
  cache: CacheLike;
  url: string;
}

/** The data center's cache and the address of `key` in it; `null`: can't be shared.
 *  A promise only the first time an address is computed. */
export function sharedEntry(
  key: readonly string[] | null,
  secret: unknown,
): SharedEntry | null | Promise<SharedEntry> {
  if (!key || typeof secret !== "string" || secret === "") return null;
  if (typeof caches === "undefined") return null;
  const cache = (caches as unknown as { default?: CacheLike }).default;
  if (!cache) return null;
  const name = `deco-shared-read/${key.map(encodeURIComponent).join("/")}`;
  const id = `${secret} ${name}`;
  const known = addresses.get(id);
  if (known) return { cache, url: known };
  return address(secret, name).then((url) => {
    if (addresses.size >= MAX_ADDRESSES) addresses.clear();
    addresses.set(id, url);
    return { cache, url };
  });
}

async function address(secret: string, name: string): Promise<string> {
  const encoder = new TextEncoder();
  const hmacKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, encoder.encode(name)));
  const hex = Array.from(mac, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return KEY_ORIGIN + hex;
}

/** Whether `promise` settled in time, and with what. A failure is settled, with nothing. */
async function bounded<T>(promise: Promise<T>): Promise<{ inTime: boolean; value?: T }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ inTime: true, value })),
      new Promise<{ inTime: boolean }>((resolve) => {
        timer = setTimeout(() => resolve({ inTime: false }), SHARED_CACHE_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return { inTime: true };
  } finally {
    clearTimeout(timer);
  }
}

async function readCopy(
  cache: CacheLike,
  url: string,
  ttlMs: number,
): Promise<{ value: string | null } | undefined> {
  const hit = await cache.match(url);
  if (!hit) return undefined;
  // Checked here too: `max-age` has whole seconds, and a zone may rewrite it.
  const age = Date.now() - Number(hit.headers.get(READ_AT_HEADER));
  const text = await hit.text();
  // A date in the future would otherwise stay fresh until it came.
  if (!(age >= 0 && age < ttlMs)) return undefined;
  return { value: hit.headers.has(MISSING_HEADER) ? null : text };
}

/**
 * The value, from the data center's copy while it is younger than `ttlMs`, else
 * from `load`. `undefined` only when there is no copy and `allowLoad` is `false`.
 */
export async function readShared(
  options: SharedReadOptions,
): Promise<{ value: string | null } | undefined> {
  const { key, secret, ttlMs, load, allowLoad = true, waitUntil } = options;
  const found = sharedEntry(key, secret);
  // No extra turn when there is nothing to compute: callers count on `load` starting now.
  const entry = found instanceof Promise ? await found : found;

  const copy = entry ? await bounded(readCopy(entry.cache, entry.url, ttlMs)) : undefined;
  if (copy?.value) return copy.value;
  if (!allowLoad) return undefined;

  // Before the read: the copy is as old as the question, not as the answer.
  const readAt = Date.now();
  const value = await load();
  // A cache that just hung is not asked to write: the caller would wait again.
  if (entry && copy?.inTime) {
    const headers = new Headers({
      "cache-control": `public, max-age=${Math.ceil(ttlMs / 1000)}`,
      [READ_AT_HEADER]: String(readAt),
    });
    if (value === null) headers.set(MISSING_HEADER, "1");
    const write = bounded(
      Promise.resolve().then(() =>
        entry.cache.put(entry.url, new Response(value ?? "", { headers })),
      ),
    );
    if (waitUntil) waitUntil(write);
    else await write;
  }
  return { value };
}
