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
 *   the apps' config), and every block no page reaches (an app's config, a
 *   block site code reads by name). Changing any of those changes every page's
 *   key, as a publish did before.
 *
 * So a publish never serves an old page as fresh: a block either belongs to
 * the pages that reach it, or it is global. What this can't see is code that
 * reads a block BY NAME while that block is also reached by some page (a
 * loader that does `loadBlocks()["Promo"]` when "Promo" is also used by one
 * landing): the other pages keep its old output until their entry expires or
 * `/_cache/purge`. Such code should reach the block through a reference.
 *
 * Computed lazily per published decofile object (`setBlocks()` makes a new one)
 * and memoized, so each block is serialized at most once per revision per
 * isolate, and only when a request needs it.
 */
import { djb2Hex } from "../sdk/djb2";
import {
  findPageByPath,
  getAllPages,
  getRevision,
  loadBlocks,
  loadPublishedBlocks,
  onChange,
} from "./loader";

interface Index {
  /** Block keys each page reaches, page block included. */
  closures: Map<string, Set<string>>;
  /** Saved blocks each block names directly. */
  refs: Map<string, string[]>;
  /** Hash of the global part of the decofile. */
  global?: string;
  /** Per-block content hash. */
  blockHash: Map<string, string>;
  /** Final key per page block. */
  pageKey: Map<string, string>;
}

const indexes = new WeakMap<Record<string, unknown>, Index>();
// A caller may hand `setBlocks()` the same object after mutating it in place.
onChange((blocks) => indexes.delete(blocks));

function indexFor(blocks: Record<string, unknown>): Index {
  let index = indexes.get(blocks);
  if (!index) {
    index = { closures: new Map(), refs: new Map(), blockHash: new Map(), pageKey: new Map() };
    indexes.set(blocks, index);
  }
  return index;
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
    hash = djb2Hex(JSON.stringify(blocks[key]) ?? "");
    index.blockHash.set(key, hash);
  }
  return hash;
}

function hashOf(index: Index, keys: Iterable<string>, blocks: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of keys) parts.push(`${key}:${blockHash(index, key, blocks)}`);
  return djb2Hex(parts.sort().join("\n"));
}

/** The `site` block's reach, plus every block no page reaches. */
function globalHash(index: Index, blocks: Record<string, unknown>): string {
  if (index.global !== undefined) return index.global;
  // One walk from every page at once: a block shared by many pages is read once.
  const reachedByPages = closureOf(
    index,
    getAllPages().map(({ key }) => key),
    blocks,
  );
  const sites = ["site", "Site"].filter((key) => Object.hasOwn(blocks, key));
  const global = closureOf(index, sites, blocks);
  for (const key of Object.keys(blocks)) if (!reachedByPages.has(key)) global.add(key);
  index.global = hashOf(index, global, blocks);
  return index.global;
}

/**
 * The content key of the page `pathname` renders, from the published
 * decofile. Falls back to the whole revision when there is no CMS page for the
 * path, or when the request carries a draft or an admin override.
 */
export function pageContentKey(pathname: string): string {
  const revision = `rev:${getRevision() ?? ""}`;
  const blocks = loadPublishedBlocks();
  // A draft or admin override composes a new object: not the published content.
  if (loadBlocks() !== blocks) return revision;
  let match: ReturnType<typeof findPageByPath>;
  try {
    match = findPageByPath(pathname);
  } catch {
    return revision;
  }
  if (!match) return revision;
  const index = indexFor(blocks);
  let key = index.pageKey.get(match.blockKey);
  if (key === undefined) {
    const own = hashOf(index, pageClosure(index, match.blockKey, blocks), blocks);
    key = `page:${match.blockKey}:${own}:${globalHash(index, blocks)}`;
    index.pageKey.set(match.blockKey, key);
  }
  return key;
}
