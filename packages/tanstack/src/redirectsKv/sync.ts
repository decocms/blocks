/**
 * Writes the published `Redirects` block to KV for the TanStack worker
 * (`../worker/kvRedirects.ts`), in the format of `./format.ts`.
 *
 *   1. Read the site's `latest.json` from the delivery CDN (public, as the
 *      worker reads it) and find the redirects block: the first entry whose
 *      `meta.type` is `redirects`, in code-unit order of name (the one
 *      `@decocms/blocks` routes). Its `version` is the hash its body is
 *      stored under, and `cms:<version>` is the index id.
 *   2. `index:redirects:cms:<version>` already there: nothing to write (one
 *      read). This is the common case, so running the sync on every publish,
 *      or on a timer, costs almost nothing.
 *   3. Otherwise fetch the body, split it (`compileRedirects`) and hash the
 *      exact rules into a set. A set whose marker exists is reused, as in
 *      decocms/blocks#889: no rule is written again, only the marker's `ts`
 *      and the index (~2 writes). A new set writes its rules in bulk, then
 *      its marker, then the index, so the worker never sees an index naming
 *      a rule that isn't there yet.
 *   4. Bookkeeping in `index:redirect-sources` (v8's own list, newest last):
 *      the last `retain` ids stay. An older id's index is deleted, and a set
 *      only it referenced is deleted once its marker is older than the grace
 *      window, marker first (#889's order). Shared with v7: before deleting
 *      it reads every `index:redirects:*` in the namespace (v7 deployments'
 *      v2 indexes and v8's) and keeps any set one of them names. It only
 *      ever considers sets a pruned v8 version used, so a v7-only set is
 *      never even a candidate.
 *
 * Running it once is the backfill: it writes whatever is published now.
 */
import {
  type CompiledRedirects,
  compileRedirects,
  indexOf,
  parseIndex,
  redirectIndexKey,
  redirectSetHash,
  redirectSetKey,
  redirectSetMarkerKey,
  redirectSetPrefix,
  redirectsIndexId,
  rulesOfBlock,
} from "./format.ts";

/** The KV operations the sync needs (Cloudflare's REST API in `kvRestClient`). */
export interface RedirectsKvWriter {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  putMany(entries: { key: string; value: string }[]): Promise<void>;
  delete(key: string): Promise<void>;
  deleteMany(keys: string[]): Promise<void>;
  list(prefix: string): Promise<string[]>;
}

export const HOSTED_DELIVERY_ORIGIN = "https://delivery.decocms.com";
/** v8's bookkeeping key: `[{ id, ts, set }]`, newest last. */
export const REDIRECT_SOURCES_KEY = "index:redirect-sources";
/** How many published versions keep their index (rollbacks within them are instant). */
export const DEFAULT_RETAIN = 5;
/** #889's `REDIRECT_SET_GC_GRACE_MS`: a set is kept this long after its marker was last touched. */
export const REDIRECT_SET_GC_GRACE_MS = 60 * 60 * 1000;

export interface SyncOptions {
  site: string;
  kv: RedirectsKvWriter;
  /** Default `https://delivery.decocms.com`. */
  origin?: string;
  fetch?: typeof fetch;
  retain?: number;
  /** Plan only: read everything, write nothing. */
  dryRun?: boolean;
  now?: () => number;
  log?: (line: string) => void;
}

export interface SyncResult {
  /** `none`: no redirects block is published. */
  status: "none" | "up-to-date" | "reused" | "written" | "dry-run";
  version?: string;
  set?: string;
  exact?: number;
  patterns?: number;
  /** Rule keys written (0 when the set was reused). */
  written: number;
  /** Keys deleted by the GC. */
  deleted: number;
}

interface Source {
  id: string;
  ts: number;
  set: string;
}

interface LatestIndex {
  blocks?: Record<string, { version?: string; meta?: { type?: string } }>;
}

async function getJson<T>(fetcher: typeof fetch, url: string): Promise<T> {
  const response = await fetcher(url);
  if (!response.ok) throw new Error(`GET ${url}: ${response.status}`);
  return (await response.json()) as T;
}

/** The published redirects block's name and version, or `null`. */
export function redirectsEntryOf(latest: LatestIndex): { name: string; version: string } | null {
  const blocks = latest.blocks ?? {};
  const names = Object.keys(blocks).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of names) {
    const entry = blocks[name];
    if (entry?.meta?.type === "redirects" && typeof entry.version === "string" && entry.version) {
      return { name, version: entry.version };
    }
  }
  return null;
}

async function readSources(kv: RedirectsKvWriter): Promise<Source[]> {
  try {
    const parsed = JSON.parse((await kv.get(REDIRECT_SOURCES_KEY)) ?? "[]") as unknown;
    return Array.isArray(parsed)
      ? parsed.filter(
          (s): s is Source =>
            typeof s?.id === "string" && typeof s?.ts === "number" && typeof s?.set === "string",
        )
      : [];
  } catch {
    return [];
  }
}

async function markerIsStale(kv: RedirectsKvWriter, set: string, now: number): Promise<boolean> {
  let ts = now;
  try {
    const parsed = JSON.parse((await kv.get(redirectSetMarkerKey(set))) ?? "null") as {
      ts?: unknown;
    } | null;
    if (typeof parsed?.ts === "number") ts = parsed.ts;
  } catch {
    // A malformed marker counts as fresh: kept.
  }
  return now - ts >= REDIRECT_SET_GC_GRACE_MS;
}

/** Prefix of every `index:redirects:<id>`, v7 deployments' and v8 versions' alike. */
const INDEX_PREFIX = redirectIndexKey("");

/**
 * The sets every `index:redirects:<id>` in the namespace names: v7's v2
 * index (`{ set, hashes }`, decocms/blocks#889) and v8's. A v7 legacy index
 * (a bare array) names no set.
 */
async function referencedSets(kv: RedirectsKvWriter): Promise<Set<string>> {
  const sets = new Set<string>();
  for (const key of await kv.list(INDEX_PREFIX)) {
    try {
      const value = JSON.parse((await kv.get(key)) ?? "null") as { set?: unknown } | null;
      if (value && !Array.isArray(value) && typeof value.set === "string") sets.add(value.set);
    } catch {
      // Malformed: names nothing.
    }
  }
  return sets;
}

/** Records `source` and deletes what only the pruned ids referenced. Returns keys deleted. */
async function recordAndGc(
  kv: RedirectsKvWriter,
  source: Source,
  retain: number,
  now: number,
): Promise<number> {
  const list = (await readSources(kv)).filter((s) => s.id !== source.id);
  list.push(source);
  const kept = list.slice(-retain);
  const pruned = list.slice(0, Math.max(0, list.length - retain));
  await kv.put(REDIRECT_SOURCES_KEY, JSON.stringify(kept));
  let deleted = 0;
  const inUse = new Set(kept.map((s) => s.set));
  for (const old of pruned) {
    await kv.delete(redirectIndexKey(old.id));
    deleted++;
  }
  const candidates = new Set(pruned.map((s) => s.set).filter((set) => !inUse.has(set)));
  if (candidates.size === 0) return deleted;
  // Shared with v7: a set any index still names (a v7 deployment's
  // `index:redirects:<id>` v2, or another v8 version's) is never deleted.
  const referenced = await referencedSets(kv);
  for (const set of candidates) {
    if (referenced.has(set)) continue;
    if (!(await markerIsStale(kv, set, now))) continue;
    const keys = await kv.list(redirectSetPrefix(set));
    // Marker first: a set without all its rules must never look complete.
    await kv.delete(redirectSetMarkerKey(set));
    if (keys.length > 0) await kv.deleteMany(keys);
    deleted += keys.length + 1;
  }
  return deleted;
}

/** Writes the published redirects block to KV (see the module comment). */
export async function syncRedirectsToKv(options: SyncOptions): Promise<SyncResult> {
  const fetcher = options.fetch ?? fetch;
  const origin = (options.origin ?? HOSTED_DELIVERY_ORIGIN).replace(/\/$/, "");
  const base = `${origin}/sites/${encodeURIComponent(options.site)}/`;
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const { kv } = options;

  const latest = await getJson<LatestIndex>(fetcher, `${base}latest.json`);
  const entry = redirectsEntryOf(latest);
  if (entry === null) {
    log("no redirects block is published: nothing to write");
    return { status: "none", written: 0, deleted: 0 };
  }
  const id = redirectsIndexId(entry.version);
  const existing = parseIndex(await kv.get(redirectIndexKey(id)));
  if (existing !== null) {
    log(`${redirectIndexKey(id)} is already there (set ${existing.set}): nothing to write`);
    return {
      status: "up-to-date",
      version: entry.version,
      set: existing.set,
      written: 0,
      deleted: 0,
    };
  }

  const body = await getJson<unknown>(fetcher, `${base}blocks/${entry.version}.json`);
  const compiled: CompiledRedirects = compileRedirects(rulesOfBlock(body));
  const set = await redirectSetHash(compiled.exact);
  const counts = { exact: compiled.exact.size, patterns: compiled.patterns.length };
  log(
    `${entry.name} (${entry.version}): ${counts.exact} exact rules → set ${set}, ` +
      `${counts.patterns} kept as patterns`,
  );
  const reused = (await kv.get(redirectSetMarkerKey(set))) !== null;
  if (options.dryRun) {
    log(
      reused ? "dry run: the set is already in KV" : `dry run: would write ${counts.exact} rules`,
    );
    return { status: "dry-run", version: entry.version, set, ...counts, written: 0, deleted: 0 };
  }

  let written = 0;
  if (!reused && compiled.exact.size > 0) {
    const entries = [...compiled.exact].map(([path, rule]) => ({
      key: redirectSetKey(set, path),
      value: JSON.stringify(rule),
    }));
    await kv.putMany(entries);
    written = entries.length;
  }
  // After all the rules: "set complete". Refreshed on reuse (the GC reads it as "in use").
  await kv.put(
    redirectSetMarkerKey(set),
    JSON.stringify({ ts: now(), count: compiled.exact.size }),
  );
  // After the marker: the worker reads this, and every key it names is there.
  await kv.put(redirectIndexKey(id), JSON.stringify(indexOf(set, compiled)));
  const deleted = await recordAndGc(
    kv,
    { id, ts: now(), set },
    options.retain ?? DEFAULT_RETAIN,
    now(),
  );
  log(
    `${reused ? "reused" : "wrote"} set ${set}; ${redirectIndexKey(id)} written; ${deleted} old keys deleted`,
  );
  return {
    status: reused ? "reused" : "written",
    version: entry.version,
    set,
    ...counts,
    written,
    deleted,
  };
}

/** Cloudflare's bulk endpoints take at most 10,000 pairs per call. */
const BULK_LIMIT = 10_000;

/**
 * `RedirectsKvWriter` over Cloudflare's KV REST API (an API token with
 * "Workers KV Storage: Edit" on the account).
 */
export function kvRestClient(options: {
  accountId: string;
  namespaceId: string;
  apiToken: string;
  fetch?: typeof fetch;
}): RedirectsKvWriter {
  const fetcher = options.fetch ?? fetch;
  const root = `https://api.cloudflare.com/client/v4/accounts/${options.accountId}/storage/kv/namespaces/${options.namespaceId}`;
  const auth = { Authorization: `Bearer ${options.apiToken}` };
  /**
   * A REST call. Only a `get` takes a 404 as "no such key": anywhere else a
   * 404 means the namespace doesn't exist (a wrong `namespaceId`), and must
   * fail rather than report the keys written.
   */
  const call = async (
    path: string,
    init: RequestInit = {},
    missingIsNull = false,
  ): Promise<Response> => {
    const response = await fetcher(`${root}${path}`, {
      ...init,
      headers: { ...auth, ...(init.headers as Record<string, string> | undefined) },
    });
    if (!response.ok && !(missingIsNull && response.status === 404)) {
      throw new Error(
        `KV ${init.method ?? "GET"} ${path}: ${response.status} ${await response.text()}`,
      );
    }
    return response;
  };
  const value = (key: string) => `/values/${encodeURIComponent(key)}`;
  const inChunks = async <T>(items: T[], run: (chunk: T[]) => Promise<unknown>) => {
    for (let i = 0; i < items.length; i += BULK_LIMIT) await run(items.slice(i, i + BULK_LIMIT));
  };
  return {
    async get(key) {
      const response = await call(value(key), {}, true);
      return response.status === 404 ? null : response.text();
    },
    async put(key, text) {
      await call(value(key), { method: "PUT", body: text });
    },
    async putMany(entries) {
      await inChunks(entries, (chunk) =>
        call("/bulk", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(chunk),
        }),
      );
    },
    async delete(key) {
      await call(value(key), { method: "DELETE" });
    },
    async deleteMany(keys) {
      await inChunks(keys, (chunk) =>
        call("/bulk/delete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(chunk),
        }),
      );
    },
    async list(prefix) {
      const names: string[] = [];
      let cursor = "";
      do {
        const query = new URLSearchParams({ prefix, limit: "1000" });
        if (cursor) query.set("cursor", cursor);
        const page = (await (await call(`/keys?${query}`)).json()) as {
          result?: { name: string }[];
          result_info?: { cursor?: string };
        };
        for (const { name } of page.result ?? []) names.push(name);
        cursor = page.result_info?.cursor ?? "";
      } while (cursor);
      return names;
    },
  };
}
