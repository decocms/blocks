/**
 * What one request reads (see /next/hosted-releases-internals): the index it
 * pinned and every body it fetched, for its whole life (and no longer: bodies
 * are never kept across requests). Lazy and streamed sections and names read
 * at run time use the same data, and one hash is fetched at most once per
 * request. Whether a name exists comes only from the pinned index; a body
 * that isn't pinned is an awaited fetch by its hash.
 */
import {
  bodyInMemory,
  entryOf,
  hasEntry,
  type IndexedContent,
  redirectsBlockOf,
  walk,
} from "./contentIndex.ts";
import { errors } from "./errors.ts";
import type { ForcedVariant } from "./types.ts";
import { forceBody } from "./variants.ts";

/** What a client is handed to read: the current index, the previous one, a draft's forced variants. */
export interface Selection {
  current: IndexedContent;
  previous?: IndexedContent;
  variants?: readonly ForcedVariant[];
}

export class Pin {
  readonly content: IndexedContent;
  readonly #variants: readonly ForcedVariant[] | undefined;
  /**
   * This request's fetches by hash, in flight or settled: one fetch per hash
   * per request, and a failure is kept so every later use fails fast. Scoped
   * to this pin (one request); nothing here outlives it.
   */
  readonly #byHash = new Map<string, Promise<unknown>>();
  /** Bodies in flight or read, by name (forced variants applied once). */
  readonly #byName = new Map<string, Promise<unknown>>();

  constructor(content: IndexedContent, variants?: readonly ForcedVariant[]) {
    this.content = content;
    this.#variants = variants !== undefined && variants.length > 0 ? variants : undefined;
  }

  get aliases(): Readonly<Record<string, string>> | undefined {
    return this.content.aliases;
  }

  has(name: string): boolean {
    return hasEntry(this.content, name);
  }

  /** The body of a name the pinned index has. Rejects with `LOADER_FAILED` when it can't be fetched. */
  body(name: string, path: (string | number)[] = []): Promise<unknown> {
    let pending = this.#byName.get(name);
    if (pending === undefined) {
      pending = this.#read(name).then((body) =>
        this.#variants === undefined ? body : forceBody(name, body, this.#variants, this.aliases),
      );
      this.#byName.set(name, pending);
    }
    return pending.catch((error: unknown) => {
      throw errors.blockUnavailable(name, path, error);
    });
  }

  /**
   * One parallel wave of every body `names` need that isn't pinned yet: one
   * fetch per missing hash. Never rejects; a failure is remembered for the
   * body's later use.
   */
  async wave(names: readonly string[]): Promise<void> {
    const source = this.content.source;
    if (source === undefined) return;
    const fetches: Promise<unknown>[] = [];
    for (const name of names) {
      if (bodyInMemory(this.content, name)) continue;
      const hash = entryOf(this.content, name)?.version;
      if (hash === undefined) continue;
      fetches.push(this.#fetch(hash, name).catch(() => {}));
    }
    await Promise.all(fetches);
  }

  async #read(name: string): Promise<unknown> {
    const content = this.content;
    if (content.held?.has(name)) return content.held.get(name);
    const entry = entryOf(content, name);
    if (entry === undefined) return undefined;
    if (entry.data !== undefined) return entry.data;
    const hash = entry.version;
    if (content.source === undefined) return undefined;
    return this.#fetch(hash, name);
  }

  #fetch(hash: string, name: string): Promise<unknown> {
    let pending = this.#byHash.get(hash);
    if (pending === undefined) {
      pending = (this.content.source as NonNullable<IndexedContent["source"]>).get(hash, name);
      pending.catch(() => {});
      this.#byHash.set(hash, pending);
    }
    return pending;
  }
}

/** The walk a request starts from: its page (when known) plus the redirects block. */
export function rootsOf(content: IndexedContent, name: string | undefined): string[] {
  const roots = name !== undefined ? [name] : [];
  const redirects = redirectsBlockOf(content);
  if (redirects !== null && redirects !== name) roots.push(redirects);
  return roots;
}

/**
 * The index a request pins: always the current one. (A previous-index rule
 * used to serve a page on the previous index while the new one's bodies warmed
 * in an isolate LRU; with no isolate cache there is nothing to warm, so it
 * would never apply.) `previous` stays in `Selection` for callers that pass it.
 */
export function choosePin(selection: Selection, _name?: string): Pin {
  return new Pin(selection.current, selection.variants);
}
