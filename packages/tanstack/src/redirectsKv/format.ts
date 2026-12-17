/**
 * Redirects in KV, v8: the format both sides share, the TanStack worker that
 * reads it (`../worker/kvRedirects.ts`) and the sync that writes it from the
 * published `Redirects` block (`./sync.ts`). A key built one way on one side
 * and another way on the other is a silent miss, so both go through here.
 *
 * The key shapes are v7's set mode (decocms/blocks#889, branch 7.x), so a
 * site moving from v7 to v8 keeps one layout in its `DECO_KV`:
 *
 *   redirect:set:<set>:<path>        one exact rule (JSON `StoredRedirect`)
 *   index:redirect-set:<set>         marker `{ ts, count }`, written after the rules
 *   index:redirects:<id>             `{ set, hashes, patterns }`, written last
 *
 * `<set>` is the content hash of the exact rules (sha256, 16 hex, as in
 * #889), so publishing a block whose exact rules didn't change writes no rule
 * again. On v7 `<id>` is a deployment; on v8 it is `cms:<version>`, the hash
 * the published `Redirects` block is stored under, which the worker reads
 * from the release index without fetching the block.
 *
 * Exact rules become keys: a path-only one under its path (`/x`), one
 * scoped to a query under its path and query as written (`/x?map=ft`, which
 * `matchRoute` compares to the request's query string as is). Rules with a
 * `:param` or `*` segment go into `patterns`, a short ordered list the
 * worker keeps in memory and matches with `matchRoute`.
 */

import { matchRoute, type Redirect } from "@decocms/blocks";

/** v8's `<id>` for a published redirects block version. */
export const redirectsIndexId = (version: string): string => `cms:${version}`;

/** v7/#889: the index of deployment (v8: block version) `id`. */
export const redirectIndexKey = (id: string): string => `index:redirects:${id}`;
/** v7/#889: prefix of every rule of set `set`. */
export const redirectSetPrefix = (set: string): string => `redirect:set:${set}:`;
/** v7/#889: one exact rule of set `set`. */
export const redirectSetKey = (set: string, path: string): string =>
  `${redirectSetPrefix(set)}${path}`;
/** v7/#889: prefix of the set markers. */
export const REDIRECT_SET_MARKER_PREFIX = "index:redirect-set:";
/** v7/#889: the marker of set `set`, written after all of its rules. */
export const redirectSetMarkerKey = (set: string): string => `${REDIRECT_SET_MARKER_PREFIX}${set}`;

/** KV refuses keys above 512 bytes; a longer path stays a pattern. */
const KV_KEY_MAX_BYTES = 512;
const SET_HASH_LENGTH = 16;
const utf8 = new TextEncoder();

/** One exact rule as stored: what `matchRoute` needs to answer it. */
export interface StoredRedirect {
  /** Source as written. */
  from: string;
  to: string;
  status: 301 | 302 | 307 | 308;
  discardQueryParameters?: true;
}

/** `index:redirects:<id>`, version 2 plus v8's `patterns`. */
export interface RedirectIndex {
  set: string;
  /** `redirectPathHash` of every exact path, ascending. */
  hashes: number[];
  /** The rules that aren't exact keys, in the block's order (v8 only). */
  patterns: unknown[];
}

/** DJB2, unsigned 32-bit: the hash `index:redirects` lists (as v7's `redirectPathHash`). */
export function redirectPathHash(path: string): number {
  let hash = 5381;
  for (let i = 0; i < path.length; i++) hash = ((hash << 5) + hash + path.charCodeAt(i)) | 0;
  return hash >>> 0;
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * The lookup key of a path, as `matchRoute` sees it: its segments,
 * percent-decoded, joined by `/` (so `/a/`, `/a` and `//a` are one key, and
 * case is kept, as v8 routing keeps it).
 */
export function pathKey(pathname: string): string {
  return `/${pathname.split("/").filter(Boolean).map(safeDecode).join("/")}`;
}

/** `from` split at its first `?` and `#`, as `matchRoute` splits it. */
function splitFrom(ref: string): { path: string; query: string; hash: string } {
  const hashAt = ref.indexOf("#") === -1 ? ref.length : ref.indexOf("#");
  const q = ref.indexOf("?");
  const queryAt = q === -1 || q > hashAt ? hashAt : q;
  return {
    path: ref.slice(0, queryAt),
    query: ref.slice(queryAt + 1, hashAt),
    hash: ref.slice(hashAt),
  };
}

/**
 * The key of a lookup: the path's key, plus `?<query>` as written when the
 * rule is scoped to one (the request's raw query string, without its `?`).
 */
export function lookupKey(pathname: string, query = ""): string {
  return query ? `${pathKey(pathname)}?${query}` : pathKey(pathname);
}

const STATUSES = new Set([301, 302, 307, 308]);

/** A rule's fields in either saved shape (flat, or v7's `{ redirect: {...} }`), or `null`. */
function storedOf(input: unknown): StoredRedirect | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const nested = (input as { redirect?: unknown }).redirect;
  const isNested = typeof nested === "object" && nested !== null;
  const flat = (isNested ? nested : input) as Record<string, unknown>;
  if (typeof flat.from !== "string" || typeof flat.to !== "string") return null;
  let status: StoredRedirect["status"] = flat.permanent === true ? 301 : 307;
  if (isNested) status = flat.type === "permanent" ? 301 : 307;
  else if (STATUSES.has(flat.status as number)) status = flat.status as StoredRedirect["status"];
  const stored: StoredRedirect = { from: flat.from, to: flat.to, status };
  if (flat.discardQueryParameters === true) stored.discardQueryParameters = true;
  return stored;
}

/** The redirects block's rules (its `redirects` array, or the array itself). */
export function rulesOfBlock(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  const list = (body as { redirects?: unknown } | null)?.redirects;
  return Array.isArray(list) ? list : [];
}

export interface CompiledRedirects {
  /** Lookup key → rule; the first rule for a key wins, as in `matchRoute`. */
  exact: Map<string, StoredRedirect>;
  /** Everything else, in order, as saved. */
  patterns: unknown[];
}

/** Splits the rules into exact keys and the in-memory pattern list. */
export function compileRedirects(rules: readonly unknown[]): CompiledRedirects {
  const exact = new Map<string, StoredRedirect>();
  const patterns: unknown[] = [];
  for (const rule of rules) {
    const stored = storedOf(rule);
    if (stored === null) continue;
    const from = stored.from;
    const { path, query, hash } = splitFrom(from);
    const segments = path.split("/").filter(Boolean);
    const isPattern =
      hash !== "" || !from.startsWith("/") || segments.some((s) => s === "*" || s.startsWith(":"));
    const key = lookupKey(path, query);
    if (
      isPattern ||
      utf8.encode(redirectSetKey("0".repeat(SET_HASH_LENGTH), key)).length > KV_KEY_MAX_BYTES
    ) {
      patterns.push(rule);
      continue;
    }
    // A rule `matchRoute` drops (it would redirect to itself) never holds a key.
    if (exact.has(key) || !answers(stored)) continue;
    exact.set(key, stored);
  }
  return { exact, patterns };
}

/** A stored rule in the shape `matchRoute` reads. */
export function asRedirect(rule: StoredRedirect): Redirect {
  return { ...rule, permanent: rule.status === 301 || rule.status === 308 };
}

/** Whether `matchRoute` answers the rule's own source with it (a loop is dropped). */
function answers(rule: StoredRedirect): boolean {
  return matchRoute(rule.from, { routes: [], redirects: [asRedirect(rule)] }).kind === "redirect";
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", utf8.encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** #889's `redirectSetHash`: sha256 of `[path, value]` sorted by path, 16 hex. */
export async function redirectSetHash(exact: ReadonlyMap<string, StoredRedirect>): Promise<string> {
  const canonical = [...exact]
    .map(([path, value]) => [path, JSON.stringify(value)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return (await sha256Hex(JSON.stringify(canonical))).slice(0, SET_HASH_LENGTH);
}

/** The index the worker reads, for compiled rules in set `set`. */
export function indexOf(set: string, compiled: CompiledRedirects): RedirectIndex {
  const hashes = [...new Set([...compiled.exact.keys()].map(redirectPathHash))].sort(
    (a, b) => a - b,
  );
  return { set, hashes, patterns: compiled.patterns };
}

/** A parsed `index:redirects:<id>`, or `null` when it isn't a v8 index. */
export function parseIndex(raw: string | null): RedirectIndex | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<RedirectIndex> | null;
    if (
      value === null ||
      typeof value !== "object" ||
      typeof value.set !== "string" ||
      !Array.isArray(value.hashes)
    ) {
      return null;
    }
    return {
      set: value.set,
      hashes: value.hashes.filter((h): h is number => typeof h === "number"),
      patterns: Array.isArray(value.patterns) ? value.patterns : [],
    };
  } catch {
    return null;
  }
}

/** A stored rule, or `null` when the value isn't one. */
export function parseStored(raw: string | null): StoredRedirect | null {
  if (!raw) return null;
  try {
    return storedOf(JSON.parse(raw));
  } catch {
    return null;
  }
}
