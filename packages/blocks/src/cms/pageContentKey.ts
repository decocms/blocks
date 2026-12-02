/**
 * A content key per page: changes when a block the page depends on changes,
 * and only then.
 *
 * The response cache used to key every page on the whole decofile revision, so
 * one publish (a single landing) started every page cold in every data center.
 * Keyed on this instead, a publish re-renders only the pages it touched; the
 * others keep their cached copy, which is still exactly what they render.
 *
 * What a page depends on:
 * - its own block, and every saved block it reaches through `__resolveType`
 *   (saved sections, loaders, variants), transitively;
 * - the GLOBAL part of the decofile, which any page may read without naming it:
 *   the `site` block and everything it reaches (theme, global sections, SEO,
 *   the apps' config), every block no page reaches (an app's config, a block
 *   site code reads by name), and every block the site declares global with
 *   `registerGlobalBlocks` (and what those reach). Changing any of those
 *   changes every page's key, as a publish did before.
 *
 * So a publish never serves an old page as fresh: a block either belongs to
 * the pages that reach it, or it is global. What this can't see on its own is
 * code that reads a block BY NAME while that block is also reached by some page
 * (a loader that does `loadBlocks()["Promo"]` when "Promo" is also used by one
 * landing). The site declares those with `registerGlobalBlocks(["Promo"])`.
 *
 * Computed lazily per published decofile object (`setBlocks()` makes a new one)
 * and memoized, so each block is serialized at most once per revision per
 * isolate, and only when a request needs it.
 */
import {
  findPageByPath,
  getAllPages,
  getRevision,
  loadBlocks,
  loadPublishedBlocks,
  onChange,
} from "./loader";

const G = globalThis as any;
if (!G.__deco) G.__deco = {};
if (!G.__deco.globalBlocks) G.__deco.globalBlocks = new Set<string>();
if (!G.__deco.pageContentIndexes) G.__deco.pageContentIndexes = new WeakMap();

/** Blocks the site reads by name: global to every page (`registerGlobalBlocks`). */
const declaredGlobal: Set<string> = G.__deco.globalBlocks;

interface Index {
  /** Block keys each page reaches, page block included. */
  closures: Map<string, Set<string>>;
  /** Saved blocks each block names directly. */
  refs: Map<string, string[]>;
  /** Hash of the global part of the decofile, and the declared set it was built with. */
  global?: { hash: string; declared: string };
  /** Per-block content hash. */
  blockHash: Map<string, string>;
  /** Content hash per page block (`<own closure hash>:<global hash>`). */
  pageKey: Map<string, string>;
}

const indexes: WeakMap<Record<string, unknown>, Index> = G.__deco.pageContentIndexes;
// A caller may hand `setBlocks()` the same object after mutating it in place.
onChange((blocks) => indexes.delete(blocks));

/**
 * Declare blocks that site code reads by name (`loadBlocks()["X"]`, a loader
 * that looks a block up by key). They count as global: a change to one of them
 * changes every page's content key, and the loaders' key, even when some page
 * also references it. Call it in setup, before the first request.
 */
export function registerGlobalBlocks(keys: string[]): void {
  for (const key of keys) declaredGlobal.add(key);
}

function indexFor(blocks: Record<string, unknown>): Index {
  let index = indexes.get(blocks);
  if (!index) {
    index = { closures: new Map(), refs: new Map(), blockHash: new Map(), pageKey: new Map() };
    indexes.set(blocks, index);
  }
  return index;
}

/**
 * cyrb53: a 53-bit non-cryptographic hash. A collision here would serve an old
 * page as fresh, so it is wider than the 32-bit djb2 used for ETags.
 */
function hash53(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** Saved blocks `value` names through `__resolveType`, at any depth. */
function collectRefs(value: unknown, blocks: Record<string, unknown>, out: string[]): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) collectRefs(value[i], blocks, out);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  const record = value as Record<string, unknown>;
  const type = record.__resolveType;
  if (typeof type === "string" && Object.hasOwn(blocks, type)) out.push(type);
  for (const key in record) collectRefs(record[key], blocks, out);
}

/** Saved blocks one block names directly, memoized per decofile. */
function refsOf(index: Index, key: string, blocks: Record<string, unknown>): string[] {
  let refs = index.refs.get(key);
  if (!refs) {
    refs = [];
    collectRefs(blocks[key], blocks, refs);
    index.refs.set(key, refs);
  }
  return refs;
}

/** Every block the `roots` reach, the roots included. */
function closureOf(index: Index, roots: string[], blocks: Record<string, unknown>): Set<string> {
  const seen = new Set<string>();
  const stack = [...roots];
  while (stack.length > 0) {
    const key = stack.pop()!;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const ref of refsOf(index, key, blocks)) if (!seen.has(ref)) stack.push(ref);
  }
  return seen;
}

function pageClosure(index: Index, pageKey: string, blocks: Record<string, unknown>): Set<string> {
  let closure = index.closures.get(pageKey);
  if (!closure) {
    closure = closureOf(index, [pageKey], blocks);
    index.closures.set(pageKey, closure);
  }
  return closure;
}

function blockHash(index: Index, key: string, blocks: Record<string, unknown>): string {
  let hash = index.blockHash.get(key);
  if (hash === undefined) {
    hash = hash53(JSON.stringify(blocks[key]) ?? "");
    index.blockHash.set(key, hash);
  }
  return hash;
}

function hashOf(index: Index, keys: Iterable<string>, blocks: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of keys) parts.push(`${key}:${blockHash(index, key, blocks)}`);
  return hash53(parts.sort().join("\n"));
}

/** The `site` block's reach, every block no page reaches, and the declared ones. */
function globalHash(index: Index, blocks: Record<string, unknown>): string {
  const declared = [...declaredGlobal].sort().join("\n");
  if (index.global?.declared === declared) return index.global.hash;
  // A block declared after the index was built changes the global part.
  index.pageKey.clear();
  // One walk from every page at once: a block shared by many pages is read once.
  const reachedByPages = closureOf(
    index,
    getAllPages().map(({ key }) => key),
    blocks,
  );
  const roots = ["site", "Site", ...declaredGlobal].filter((key) => Object.hasOwn(blocks, key));
  const global = closureOf(index, roots, blocks);
  for (const key of Object.keys(blocks)) if (!reachedByPages.has(key)) global.add(key);
  index.global = { hash: hashOf(index, global, blocks), declared };
  return index.global.hash;
}

let warnedNoPageMatch = false;

/**
 * The content key of the page `pathname` renders, from the published
 * decofile. Falls back to the whole revision when there is no CMS page for the
 * path, or when the request carries a draft or an admin override.
 */
export function pageContentKey(pathname: string): string {
  const { slot, content } = pageContentKeyParts(pathname);
  return content === null ? slot : `${slot}:${content}`;
}

/**
 * {@link pageContentKey} split in two: which page, and what it renders.
 *
 * - `slot`: the page block the path renders (`page:<block>`), or the whole
 *   revision (`rev:<revision>`) when there is no CMS page for the path, the
 *   lookup fails, or the request carries a draft or an admin override.
 * - `content`: the hash of everything the page renders (its own closure and
 *   the global part of the decofile), or `null` when `slot` is the revision
 *   (it already covers everything).
 *
 * A cache can key on `slot` and stamp `content` on the entry: after a publish
 * that changed the page (its own banner, or a header every page reaches) the
 * entry is still found, as a copy whose content is outdated — never fresh, but
 * servable as stale while the page re-renders in the background.
 */
export function pageContentKeyParts(pathname: string): { slot: string; content: string | null } {
  const revision = { slot: `rev:${getRevision() ?? ""}`, content: null };
  const blocks = loadPublishedBlocks();
  // A draft or admin override composes a new object: not the published content.
  if (loadBlocks() !== blocks) return revision;
  let match: ReturnType<typeof findPageByPath>;
  try {
    match = findPageByPath(pathname);
  } catch (err) {
    // E.g. no `URLPattern` in this runtime. Keyed on the revision, every page
    // is still correct, only colder after a publish: say so once.
    if (!warnedNoPageMatch) {
      warnedNoPageMatch = true;
      console.warn("[pageContentKey] page lookup failed, keying on the revision:", err);
    }
    return revision;
  }
  if (!match) return revision;
  const index = indexFor(blocks);
  const global = globalHash(index, blocks);
  let content = index.pageKey.get(match.blockKey);
  if (content === undefined) {
    const own = hashOf(index, pageClosure(index, match.blockKey, blocks), blocks);
    content = `${own}:${global}`;
    index.pageKey.set(match.blockKey, content);
  }
  return { slot: `page:${match.blockKey}`, content };
}

/**
 * The content key of the global part of the decofile (see above): what the
 * loaders are keyed on, so a change to an app's config (read by the loaders'
 * setup, not their props) runs them again, while a page edit doesn't.
 * The whole revision under a draft or admin override.
 */
export function globalContentKey(): string {
  const blocks = loadPublishedBlocks();
  if (loadBlocks() !== blocks) return `rev:${getRevision() ?? ""}`;
  return `global:${globalHash(indexFor(blocks), blocks)}`;
}
