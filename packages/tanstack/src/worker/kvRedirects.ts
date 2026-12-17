/**
 * The worker's redirects from KV (see ../redirectsKv/format.ts for the keys).
 *
 * The published `Redirects` block can hold ~100k rules (17 MB of JSON, ~64 MB
 * once parsed with its trie). With KV the worker never loads it: per
 * navigation it reads the redirects block's version from the release index,
 * the small `index:redirects:cms:<version>` once per isolate (the pattern
 * list and the hashes of the exact paths), and one `redirect:set:<set>:<path>`
 * key only when the path's hash is in the index, which almost no path is.
 *
 * Precedence is `matchRoute`'s over the whole block: a rule scoped to the
 * request's exact query (`/x?map=ft`: its key, then a scoped pattern), then
 * the exact path, then a path-only pattern (`/old/:slug`, `/old/*`). Only GET and HEAD navigations get here
 * (the worker's own check, as #771 did on v7).
 *
 * Not synced yet (no index for this version: a site before its first sync, a
 * publish whose sync hasn't run), no binding, or no stored version (local
 * content, a draft preview): `whenMissing` decides. `"block"` (default) reads
 * the block as before, with one warning per isolate; `"none"` serves no
 * redirect. A KV read that times out or fails serves no redirect for that
 * request and never falls back to the block: on a cold isolate that would
 * mean fetching and parsing the whole list because of one slow read.
 *
 * Two caches sit in front of KV. The first is per isolate: the loaded
 * index, and each exact lookup for 60 s. The second is per data center: the
 * Workers Cache API (`caches.default`) holds every KV read (the index, and
 * each rule key, a miss included) for `edgeCacheTtlSeconds` (default 60), under
 * a synthetic URL of the KV key. Index keys carry the version and rule keys
 * the set (a content hash), so an entry never goes stale; the short TTL only
 * bounds how long a not-yet-synced version answers "missing". So a cold
 * isolate in a warm data center reads no KV at all.
 *
 * Isolate state holds values only, never a promise another request awaits
 * (Workers cancel I/O across requests).
 */
import { type Client, type CMS, type Match, matchRoute, type Route } from "@decocms/blocks";
import {
  asRedirect,
  lookupKey,
  parseIndex,
  parseStored,
  type RedirectIndex,
  redirectIndexKey,
  redirectPathHash,
  redirectSetKey,
  redirectsIndexId,
} from "../redirectsKv/format.ts";

/** The part of a KV namespace binding this reads. */
export interface RedirectsKV {
  get(key: string, options?: { cacheTtl?: number }): Promise<string | null>;
}

export interface RedirectsKvOptions {
  /** The env binding with the redirects. Default `DECO_KV`. */
  binding?: string;
  /**
   * When this version's redirects aren't in KV (or there's no binding):
   * `"block"` reads the `Redirects` block as before, warning once per isolate
   * (default); `"none"` serves no CMS redirect.
   */
  whenMissing?: "block" | "none";
  /**
   * Seconds the data center's cache (`caches.default`) keeps a KV read, a
   * miss included. Default 60; `0` turns that layer off.
   */
  edgeCacheTtlSeconds?: number;
  /** The cache to use instead of `caches.default` (tests); `null`: none. */
  edgeCache?: EdgeCache | null;
}

/** The part of the Workers Cache API this uses. */
export interface EdgeCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

/** `waitUntil` of the request, so a cache write doesn't hold the response. */
export interface WaitUntil {
  waitUntil(promise: Promise<unknown>): void;
}

/** The synthetic URL a KV key is cached under (never fetched). */
export function edgeCacheUrl(key: string): string {
  return `https://redirects-kv.decocms.invalid/v1/${encodeURIComponent(key)}`;
}
/** Header marking a cached KV miss (the key isn't in KV). */
const MISS_HEADER = "x-decocms-kv-miss";

function defaultEdgeCache(): EdgeCache | null {
  const caches = (globalThis as { caches?: { default?: EdgeCache } }).caches;
  return caches?.default ?? null;
}

/** `fallback`: read the block. Otherwise the KV's answer (`null`: no redirect). */
export type KvRedirectResult = { kind: "fallback" } | { kind: "kv"; match: Match<Route> | null };

/** Per read. Past it the request goes on without a redirect. */
export const KV_REDIRECT_TIMEOUT_MS = 1_000;
/** A missing index is read again after this (a sync may have written it since). */
const MISSING_RETRY_MS = 60_000;
/** Exact lookups kept per isolate (hit or miss), and for how long. */
const MAX_ENTRIES = 2_000;
const ENTRY_MEMO_MS = 60_000;
/** Set keys never change: KV's edge cache may keep them a day. */
const ENTRY_CACHE_TTL_S = 86_400;
/** Indexes kept per isolate (one per published version). */
const MAX_INDEXES = 4;

interface LoadedIndex extends RedirectIndex {
  /** The patterns scoped to a query, and the path-only ones (each its own array, for `matchRoute`'s trie cache). */
  scoped: unknown[];
  pathOnly: unknown[];
  sortedHashes: Uint32Array;
}

function withTimeout<T>(read: () => Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    const done = (value: T | undefined) => {
      clearTimeout(timer);
      resolve(value);
    };
    try {
      read().then(done, () => done(undefined));
    } catch {
      done(undefined);
    }
  });
}

function hasHash(sorted: Uint32Array, hash: number): boolean {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const value = sorted[mid] as number;
    if (value === hash) return true;
    if (value < hash) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

function fromOf(rule: unknown): string {
  const r = rule as { from?: unknown; redirect?: { from?: unknown } } | null;
  const from = r?.redirect?.from ?? r?.from;
  return typeof from === "string" ? from : "";
}

function load(index: RedirectIndex): LoadedIndex {
  const scoped = index.patterns.filter((rule) => fromOf(rule).includes("?"));
  const pathOnly = index.patterns.filter((rule) => !fromOf(rule).includes("?"));
  return { ...index, scoped, pathOnly, sortedHashes: Uint32Array.from(index.hashes).sort() };
}

/** `@decocms/blocks`' hooks for a binding (symbol-keyed; absent on an older blocks: then a no-op). */
const REDIRECTS_VERSION = Symbol.for("decocms.blocks.client.redirectsVersion");
const REDIRECTS_IN_WALK = Symbol.for("decocms.blocks.cms.redirectsInWalk");

/** The redirects block's stored version, from the index alone; `null` when there's none (or an older blocks). */
async function versionOf(client: Client): Promise<string | null> {
  const read = (client as unknown as Record<symbol, unknown>)[REDIRECTS_VERSION];
  if (typeof read !== "function") return null;
  const [version] = (await read.call(client)) as [string | null, unknown];
  return version ?? null;
}

/** Stops every client of `cms` fetching the redirects block with its page (KV answers instead). */
export function keepRedirectsOutOfWalk(cms: CMS): void {
  const set = (cms as unknown as Record<symbol, unknown>)[REDIRECTS_IN_WALK];
  if (typeof set === "function") set.call(cms, false);
}

export interface KvRedirects {
  find(url: URL, client: Client, env: unknown, ctx?: WaitUntil): Promise<KvRedirectResult>;
  /** Whether `env` has the KV binding (then the block stays out of every page's wave). */
  bound(env: unknown): boolean;
  /** Whether any version was answered from KV in this isolate. */
  readonly active: boolean;
}

export function createKvRedirects(
  options: RedirectsKvOptions = {},
  log: Pick<Console, "warn"> = console,
): KvRedirects {
  const binding = options.binding ?? "DECO_KV";
  const whenMissing = options.whenMissing ?? "block";
  const indexes = new Map<string, LoadedIndex>();
  const missing = new Map<string, number>();
  const entries = new Map<string, { value: ReturnType<typeof parseStored>; at: number }>();
  const warned = new Set<string>();
  let active = false;
  const ttl = options.edgeCacheTtlSeconds ?? 60;
  const edge =
    ttl > 0 ? (options.edgeCache === undefined ? defaultEdgeCache() : options.edgeCache) : null;

  /**
   * One KV read through the data center's cache: the cached value (or miss)
   * when there is one, else KV, then stored. `undefined`: the KV read failed.
   */
  async function read(
    kv: RedirectsKV,
    key: string,
    kvOptions: { cacheTtl?: number } | undefined,
    ctx: WaitUntil | undefined,
  ): Promise<string | null | undefined> {
    const request = edge ? new Request(edgeCacheUrl(key)) : null;
    if (edge && request) {
      const cached = await withTimeout(() => edge.match(request), KV_REDIRECT_TIMEOUT_MS);
      if (cached) {
        if (cached.headers.get(MISS_HEADER) === "1") return null;
        const text = await withTimeout(() => cached.text(), KV_REDIRECT_TIMEOUT_MS);
        if (text !== undefined) return text;
      }
    }
    const raw = await withTimeout(
      () => (kvOptions ? kv.get(key, kvOptions) : kv.get(key)),
      KV_REDIRECT_TIMEOUT_MS,
    );
    if (raw === undefined || !edge || !request) return raw;
    const headers = new Headers({ "cache-control": `public, max-age=${ttl}` });
    if (raw === null) headers.set(MISS_HEADER, "1");
    const stored = edge.put(request, new Response(raw ?? "", { headers })).catch(() => {});
    if (ctx) ctx.waitUntil(stored);
    else await withTimeout(() => stored, KV_REDIRECT_TIMEOUT_MS);
    return raw;
  }

  const warnOnce = (key: string, message: string) => {
    if (warned.has(key)) return;
    warned.add(key);
    log.warn(`[decocms/tanstack] redirects: ${message}`);
  };
  const missingResult = (): KvRedirectResult =>
    whenMissing === "none" ? { kind: "kv", match: null } : { kind: "fallback" };

  async function indexFor(
    kv: RedirectsKV,
    version: string,
    ctx: WaitUntil | undefined,
  ): Promise<LoadedIndex | null | undefined> {
    const held = indexes.get(version);
    if (held) return held;
    const since = missing.get(version);
    if (since !== undefined && Date.now() - since < MISSING_RETRY_MS) return null;
    const raw = await read(kv, redirectIndexKey(redirectsIndexId(version)), undefined, ctx);
    if (raw === undefined) return undefined;
    const parsed = parseIndex(raw);
    if (parsed === null) {
      missing.set(version, Date.now());
      return null;
    }
    missing.delete(version);
    const loaded = load(parsed);
    indexes.set(version, loaded);
    while (indexes.size > MAX_INDEXES) indexes.delete(indexes.keys().next().value as string);
    return loaded;
  }

  async function exact(kv: RedirectsKV, set: string, path: string, ctx: WaitUntil | undefined) {
    const key = redirectSetKey(set, path);
    const held = entries.get(key);
    if (held && Date.now() - held.at < ENTRY_MEMO_MS) return held.value;
    const raw = await read(kv, key, { cacheTtl: ENTRY_CACHE_TTL_S }, ctx);
    if (raw === undefined) return undefined;
    const value = parseStored(raw);
    entries.delete(key);
    entries.set(key, { value, at: Date.now() });
    while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value as string);
    return value;
  }

  const kvOf = (env: unknown): RedirectsKV | undefined => {
    const kv = (env as Record<string, unknown> | null | undefined)?.[binding] as
      | RedirectsKV
      | undefined;
    return kv && typeof kv.get === "function" ? kv : undefined;
  };

  return {
    bound: (env) => kvOf(env) !== undefined,
    get active() {
      return active;
    },
    async find(url, client, env, ctx) {
      const version = await versionOf(client);
      // Local content or a draft: the block is the only place its rules are.
      if (!version) return { kind: "fallback" };
      const kv = kvOf(env);
      if (!kv) {
        warnOnce("binding", `no ${binding} binding; reading the Redirects block instead`);
        return missingResult();
      }
      const index = await indexFor(kv, version, ctx);
      if (index === undefined) return { kind: "kv", match: null };
      if (index === null) {
        warnOnce(
          `missing:${version}`,
          `${redirectIndexKey(redirectsIndexId(version))} not in ${binding} (not synced yet); ` +
            (whenMissing === "none"
              ? "serving no redirect"
              : "reading the Redirects block instead"),
        );
        return missingResult();
      }
      active = true;
      const empty = { routes: [] as Route[] };
      /** The rule under `key`, when the index has its hash: a redirect, `null`, or `undefined` (the read failed). */
      const byKey = async (key: string): Promise<Match<Route> | null | undefined> => {
        if (!hasHash(index.sortedHashes, redirectPathHash(key))) return null;
        const rule = await exact(kv, index.set, key, ctx);
        if (rule === undefined) return undefined;
        if (rule === null) return null;
        const hit = matchRoute(url, { ...empty, redirects: [asRedirect(rule)] });
        return hit.kind === "redirect" ? hit : null;
      };
      if (url.search) {
        const scopedKey = await byKey(lookupKey(url.pathname, url.search.slice(1)));
        if (scopedKey === undefined) return { kind: "kv", match: null };
        if (scopedKey) return { kind: "kv", match: scopedKey };
        if (index.scoped.length > 0) {
          const scoped = matchRoute(url, { ...empty, redirects: index.scoped as never });
          if (scoped.kind === "redirect") return { kind: "kv", match: scoped };
        }
      }
      const exactPath = await byKey(lookupKey(url.pathname));
      if (exactPath === undefined) return { kind: "kv", match: null };
      if (exactPath) return { kind: "kv", match: exactPath };
      if (index.pathOnly.length > 0) {
        const pattern = matchRoute(url, { ...empty, redirects: index.pathOnly as never });
        if (pattern.kind === "redirect") return { kind: "kv", match: pattern };
      }
      return { kind: "kv", match: null };
    },
  };
}
