/**
 * Public types of the next-major (v8) core SDK. See the API reference
 * (`/next/api-reference#types`) — every type here is documented there.
 */
import type { ReactNode } from "react";
import type { Assignments, Visitor } from "./experiments.ts";

// ---------------------------------------------------------------------------
// Blocks and content
// ---------------------------------------------------------------------------

/**
 * A block as stored: the JSON in `.deco/blocks`, and what `{ run: false }`
 * returns. Props never use it: a field's type is the value the
 * function receives.
 */
export type Block = { __resolveType: string; [input: string]: unknown };

/** A function a block can call. */
export type BlockFunction = (inputs: any) => unknown | Promise<unknown>;

/** A block map: what `.deco/index.ts` exports and the CLI reads. */
export type Blocks = Record<string, BlockFunction>;

/** One fixed copy of the content: what a content module exports and `load()` returns. */
export type Snapshot = {
  revision: string;
  /** The content map: entry name → saved JSON. */
  blocks: Record<string, unknown>;
  /** An alias table: old type name → your type. */
  aliases?: Record<string, string>;
  /**
   * The hosts this content may be previewed on (host patterns), for content
   * with no remote site. A hosted release's list is Studio's, in
   * `latest.json` on delivery.decocms.com, and the CMS reads it from there.
   */
  previewHosts?: string[];
};

/**
 * The content module the CLI's `content()` writes: a snapshot plus `root`, the
 * `.deco` folder it was generated from, which `createCMS` keys its instance
 * on (see /next/api-reference#one-instance-per-process). Not exported.
 */
export type ContentModule = Snapshot & { root?: string };

/**
 * A source of content: `load()` returns it. Drafts aren't a loader's job:
 * `forDraft` layers a draft's changes over what `load()` returned.
 */
export interface Loader {
  load(): Promise<Snapshot>;
  update?(): Promise<{ updated: boolean }>;
}

/** The parts of a draft pointer, `<host[:port]><path[?query]>@<version>`. */
export interface DraftPointer {
  /** `host[:port]` that serves the draft's changes. */
  host: string;
  /** Starts with `/`; opaque to the app. Never carries the `__variant` parameters. */
  path: string;
  /** Opaque: identifies the editor's last save. `"local"` names no draft (the release itself). */
  version: string;
  /** The variants this preview forces (the query's `__variant` parameters); absent when none. */
  variants?: ForcedVariant[];
}

/**
 * A variant a preview forces: the multivariate block at `path` (dot-separated
 * keys and indexes, `""` for the saved block itself) inside the saved block
 * `block` shows its variant `index` instead of evaluating rules.
 */
export interface ForcedVariant {
  block: string;
  path: string;
  index: number;
}

// ---------------------------------------------------------------------------
// Built-in types
// ---------------------------------------------------------------------------

/** An entry that lives at a URL. Extend it to make a type routable. */
export interface Route {
  /** @title Name */
  name: string;
  /** @title Path */
  path: string;
}

export interface Seo {
  title: string;
  description: string;
}

/**
 * The built-in `page` block, resolved: without `seo`, the site's defaults
 * apply. Its sections are whatever its section blocks return: React
 * elements by default, or a site's descriptors (`Page<{ component, props }>`).
 */
export interface Page<Section = ReactNode> extends Route {
  seo?: Seo;
  sections: Section[];
}

/** The built-in `redirect` block. */
export interface Redirect {
  /**
   * Literal path or template (`:name` segments, an optional trailing `/*`),
   * optionally scoped to a query (`/calcados?map=c,ft`): then it matches only
   * a request whose query string is exactly that one, and wins over a
   * path-only `from` for the same URL.
   */
  from: string;
  to: string;
  /** `true` for a 301, `false` (a temporary redirect) for a 307. */
  permanent: boolean;
  /** Wins over `permanent`. */
  status?: RedirectStatus;
  /** Drop the request's query string instead of carrying it over. */
  discardQueryParameters?: boolean;
}

export type RedirectStatus = 301 | 302 | 307 | 308;

/**
 * The nested redirect shape v7 content stores (`website/loaders/redirect.ts`).
 * `matchRoute` accepts it next to {@link Redirect}: `permanent` is a 301 and
 * anything else a 307, the status the site editor has always written for it.
 */
export interface LegacyRedirect {
  redirect: {
    from: string;
    to: string;
    type?: "permanent" | "temporary";
    discardQueryParameters?: boolean;
  };
}

/** A prop the built-in `lazy` block fills; resolves its value when called, at most once. */
export type Lazy<T> = () => Promise<T>;

/** One entry of `variants`: a rule and the variant it shows. */
export interface Variant<T> {
  rule: boolean;
  value: Lazy<T>;
}

/**
 * The built-in `cms-settings` block's props: the type of the well-known saved
 * block `CMS`. Every field is optional, and any field can have variants. Read
 * it through `cms.settings()`, which fills in the defaults and applies code's
 * caps (see /next/built-in-blocks#cms-settings).
 */
export interface CMSSettings {
  telemetry?: Telemetry;
  analytics?: Analytics;
}

/** What `cms.settings()` returns: every section, defaults filled in, caps applied. */
export interface EffectiveSettings {
  /**
   * The hosts previews are allowed on, as known in memory: the current
   * release's `previewHosts` (Studio writes them into the release metadata)
   * plus `createCMS`'s `preview.hosts`. A site with no list published (no
   * `latest.json` yet, or one without `previewHosts`) and content with no
   * remote site and no `preview.hosts` give `["*"]`, every host; an empty
   * list, none (as before this process has read the release metadata).
   */
  preview: { hosts: string[] };
  telemetry: Required<Telemetry>;
  analytics: Required<Analytics>;
}

/** The `telemetry` section of the CMS settings. */
export interface Telemetry {
  /** Default `true`; `false` switches telemetry off. */
  enabled?: boolean;
  /** Default `true`. */
  metrics?: boolean;
  /** 0 to 1. When not saved: `telemetry.defaults` from code, else 0.05. */
  errorSampleRate?: number;
  /** 0 to 1. When not saved: `telemetry.defaults` from code, else 0. */
  traceSampleRate?: number;
}

/** The `analytics` section of the CMS settings, and `AnalyticsScript`'s props. */
export interface Analytics {
  /** An endpoint that accepts the One Dollar Stats format; default: the hosted Deco CMS collector. */
  collector?: string;
  /** Default `true`; `false` makes `AnalyticsScript` render nothing. */
  enabled?: boolean;
  /** Public key from the site's Deco Analytics registration; renders its tag from the collector's origin. */
  decoAnalyticsKey?: string;
  /** Default `false`; `true` renders the Deco Analytics tag from the site's own host, which must route `/_dq/*` to the collector. */
  decoAnalyticsFirstParty?: boolean;
}

/** Anything with a `url` and `headers`: a fetch `Request`, a `NextRequest`, a framework wrapper. */
export type RequestLike = Request | { url: string; headers: { get(name: string): string | null } };

// ---------------------------------------------------------------------------
// Results and errors
// ---------------------------------------------------------------------------

export type CMSErrorCode =
  | "NOT_FOUND"
  | "UNKNOWN_BLOCK"
  | "CYCLE"
  | "BLOCK_FAILED"
  | "LOADER_FAILED";

export interface CMSError {
  code: CMSErrorCode;
  message: string;
  /** Where in the tree it happened, such as `["sections", 2, "product"]`. */
  path: (string | number)[];
  /** The original error, for `BLOCK_FAILED` and `LOADER_FAILED`. */
  cause?: unknown;
}

export type Result<T> = [T, null] | [null, CMSError];

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

export type Match<T> =
  | { kind: "match"; entry: T; params: Record<string, string> }
  | { kind: "redirect"; location: string; status: RedirectStatus }
  | { kind: "not-found" };

// ---------------------------------------------------------------------------
// The CMS and its clients
// ---------------------------------------------------------------------------

/**
 * Where telemetry goes. With `endpoint`, to that OTLP/HTTP collector, with
 * `headers`; without one, to the hosted Deco CMS collector when `createCMS`
 * has a `privateKey`, and nowhere otherwise.
 */
export interface TelemetryConfig {
  /** An OTLP/HTTP base URL; each signal is sent to `<endpoint>/v1/<signal>`. */
  endpoint?: string;
  /** Headers sent with every batch to `endpoint`. */
  headers?: Record<string, string>;
  /**
   * Resource attributes, merged over the defaults (`service.name`,
   * `service.version`, `deployment.environment.name`, …).
   */
  resource?: Record<string, string>;
  /**
   * The sample rates when the `telemetry` section of the CMS settings saves
   * none (built-in: 0.05 and 0). A rate content saves wins, from 0 to 1.
   */
  defaults?: { errorSampleRate?: number; traceSampleRate?: number };
}

export interface CMSConfig {
  /** Your block functions; the CMS uses `{ ...builtIns, ...blocks }`. */
  blocks: Blocks;
  /**
   * The content without `site`: a snapshot, or any {@link Loader}. With
   * `site`, leave it out: content comes from the delivery CDN at runtime,
   * never from the bundle (passing both is an error).
   */
  content?: ContentModule | Loader;
  /** ms between `update()` checks of a content source that has one; default 60 000, minimum 5 000. */
  interval?: number;
  /** Where telemetry goes; see /next/telemetry. */
  telemetry?: false | TelemetryConfig;
  preview?: {
    /**
     * Hosts previews are allowed on besides the release's own (Studio writes
     * those into the release metadata), in the host pattern format
     * (/next/api-reference#host-patterns). Without `site`, the only list:
     * left out, previews are allowed on every host. With `site`, it adds to
     * the release's list; a site with no list published previews on every
     * host anyway.
     */
    hosts?: string[];
    /**
     * The hosts a draft pointer may point at; replaces the defaults (v7's
     * list: `.decocms.com` and the loopback hosts). An entry starting with a
     * dot matches any subdomain; any other entry, that exact host.
     */
    draftHosts?: string[];
  };
  /**
   * Your site ID (Studio's site slug): the content is the site's latest
   * release on `delivery.decocms.com`, fetched at runtime (the first client
   * loads it, in up to three tries of 3, 3 and 10 s; until a load succeeds, clients answer
   * `LOADER_FAILED` with a `ContentUnavailableError` cause) and followed
   * every `interval`. Drafts don't need it.
   */
  site?: string;
  /**
   * Your site's private key (server-only secret): sends telemetry to the
   * hosted Deco CMS collector. Releases and drafts don't use it. Needs `site`.
   * The site's public key is another one, for the browser:
   * `createAnalytics({ publicKey })` in `@decocms/blocks/analytics/client`.
   */
  privateKey?: string;
  /**
   * The old name of `privateKey`; it keeps working. Passing both with
   * different values is an error.
   * @deprecated Use `privateKey`.
   */
  token?: string;
}

export interface ResolveOptions {
  /** `false` reads without running: saved blocks expand, no function runs. */
  run?: boolean;
}

/**
 * @deprecated `client.list()` was removed and throws. Route with `routes()`
 * and `redirects()`, read a type's names, paths and meta with
 * `entries(type)` (both from the index alone), and a block's body with
 * `resolve(name)`.
 */
export interface ListOptions<T> {
  where?: (entry: T) => boolean;
  sort?: (a: T, b: T) => number;
  limit?: number;
  run?: boolean;
}

/**
 * One saved block as the content's index describes it (`client.entries()`):
 * no body is read to answer.
 */
export interface Entry {
  /** The saved block's name: `resolve(name)` reads it. */
  name: string;
  /** Its type, after alias mapping (a v7 `website/pages/Page.tsx` is `page`). */
  type: string;
  /** Its top-level `path`, when it has one. */
  path?: string;
  /** The saved blocks it references, deduped, in code-unit order. */
  refs: string[];
  /**
   * Whether the page asks search engines not to index it (its `seo` says
   * `noIndexing: true`, inline or through the saved SEO block it references).
   * Absent when the content's index predates it (a hosted release last
   * published before Studio wrote it): the next publish adds it.
   */
  noIndex?: boolean;
}

/**
 * Reads one revision for one request, for one visitor, at one moment.
 *
 * Results are read-only. A client runs each block function once per distinct
 * input, so the same block at two places in a request hands both places the
 * same object; mutating it in place changes the other occurrence too. Copy a
 * result before changing it. (The memo belongs to one client, so nothing is
 * shared across requests; it is also why tests and campaigns are decided once
 * per client, however many rules ask.)
 */
export interface Client {
  resolve<T = unknown>(target: unknown, options?: ResolveOptions): Promise<Result<T>>;
  /**
   * What the index says about every saved block (of `type`, or an alias of
   * it, when given): `{ name, type, path?, refs, noIndex? }`, in code-unit
   * order of name. Reads the index alone, never a body, so it costs no fetch
   * however many blocks there are: a sitemap is the `page` entries' paths
   * without parameters or a splat and without `noIndex`; a block's body is
   * one `resolve(name)` away. The same frozen array for the same revision and
   * type.
   */
  entries(type?: string): Promise<Result<readonly Entry[]>>;
  /**
   * @deprecated Removed: throws at once, before reading anything (it fetched
   * the body of every block of a type, one CDN request per block on a hosted
   * release). Route with `routes()` and `redirects()` (index only); read a
   * type's names, paths, refs and `noIndex` with `entries(type)` (index
   * only); read a block's body with `resolve(name)`. The signature stays so
   * old code compiles and fails with that guidance at runtime.
   */
  list<T = Block>(type: string, options?: ListOptions<T>): Promise<Result<T[]>>;
  /**
   * `{ name, path }` of every page (a saved block whose type is `page`, or an
   * alias of it, with a `path`), from the index alone, in code-unit order of
   * name so the same page wins a path conflict everywhere. The same array for
   * the same revision, so `matchRoute` builds its trie once per revision.
   * `name` is the saved block's name: `resolve(name)` reads the page.
   */
  routes(): Promise<Result<Route[]>>;
  /**
   * The rules of the site's redirects block (the saved block of type
   * `redirects`; the first in code-unit order of name when there are
   * several), `[]` when there is none.
   */
  redirects(): Promise<Result<Redirect[]>>;
  /**
   * Starts fetching the saved block `name` and everything it references,
   * with the redirects block, in one parallel wave, so `redirects()` and
   * `resolve(name)` find them in memory. Never throws; a block that can't be
   * fetched fails where it is read.
   */
  prefetch(name: string): void;
  /**
   * The revision this client reads (loads it on first use). Unlike `resolve`
   * and `entries`, it rejects with the `LOADER_FAILED` error when the content
   * can't load, since there is no revision to report.
   */
  revision(): Promise<string>;
  /** Who is visiting, as passed to `cms.client()` (a frozen copy); `null` for none. */
  readonly visitor: Visitor | null;
  /**
   * The version it reads: the release's revision id, or the draft pointer, as
   * passed to `cms.client()`. For the current release, the id of the release
   * it loaded (`undefined` until its first `resolve` or `revision()`).
   */
  readonly version: string | undefined;
  /** The date campaigns run at: the one passed to `cms.client()`, otherwise when the client was created. */
  readonly date: Date;
}

/**
 * What one client is created with, all read by the app outside blocks and
 * passed in. The visitor and the date decide; `experiments` and `campaigns`
 * override what they decide, name by name. Given every test and campaign and
 * no visitor, a client is fully decided in advance (a page rendering what a
 * proxy in front of it decided).
 */
export interface ClientOptions {
  /**
   * What to read: `undefined` (or `null`) for the current release; a
   * published release's revision id (`<inv>-<uuidv7>`), read from hosted
   * releases; or a draft pointer, the draft's changes over the current
   * release. Only a version: a Studio link's moment and switched tests are
   * the options below (`cms.readVersion(request)` reads all of them).
   */
  version?: string | null;
  /**
   * For a draft: the release check made for this request
   * (`cms.checkRelease()`), so the draft waits for it instead of making a
   * check of its own; one request, one read of the release metadata. An id
   * this CMS didn't make (another process's) is a check of its own. Ignored
   * for the release and a release's revision id.
   */
  releaseCheck?: string | null;
  /**
   * Who is visiting (`readVisitor`, `parseVisitor` or `newVisitor` from
   * `@decocms/blocks/experiments`): the saved block `experiments` decides
   * its tests for them. Without one, every test not in `experiments` is off.
   */
  visitor?: Visitor | null;
  /**
   * The moment the saved block `campaigns` checks its windows at
   * (`client.date`). Default: when the client is created.
   */
  date?: Date | null;
  /**
   * Tests on (`true`) or off (`false`) by name, whatever the visitor and the
   * test's percentage; the others are decided for the visitor. A name the
   * saved block `experiments` doesn't have stays out.
   */
  experiments?: Partial<Assignments> | null;
  /**
   * Campaigns on (`true`) or off (`false`) by name, whatever their window;
   * the others are checked at `date`. A name the saved block `campaigns`
   * doesn't have stays out.
   */
  campaigns?: Partial<Assignments> | null;
}

/**
 * What a Studio link asks for (`cms.readVersion`, `parseVersion`): the
 * version, and the preview's moment and the tests and campaigns it switches,
 * in the shape of `ClientOptions`, so it spreads into `cms.client()`.
 */
export interface RequestVersion {
  /** A draft pointer, or a published release's revision id. */
  version: string;
  /** The moment the preview shows (`__at`). */
  date?: Date;
  /** The tests the preview switches on or off (`__test=<name>=on|off`). */
  experiments?: Assignments;
  /** The campaigns the preview switches on or off (`__campaign=<name>=on|off`). */
  campaigns?: Assignments;
}

/**
 * `cms.readVersion`'s and `cms.forDraft`'s options: the release check made
 * for the request (`cms.checkRelease()`), so they share it instead of
 * checking again.
 */
export type ReleaseCheckOptions = { releaseCheck?: string | null };

export interface CMS {
  /**
   * A client: the version it reads and the visitor it decides tests for, both
   * passed in. Create one per request.
   */
  client(options?: ClientOptions): Client;
  /** A client reading the current release: `cms.client()`. */
  forRelease(): Client;
  /**
   * A client reading the draft a pointer names: `cms.client({ version: pointer })`.
   * Its changes are fetched from a draft host (`*.decocms.com` and loopback by
   * default; `createCMS({ preview: { draftHosts } })` replaces the list) and
   * laid over this server's production content.
   */
  forDraft(pointer: string, options?: ReleaseCheckOptions): Client;
  /**
   * Checks for the latest release now, as a draft read does before it
   * renders, and resolves with that check's id once it ends; never rejects.
   * A request arriving while a check runs waits for the next one, shared by
   * every request arriving meanwhile; there is no time-based throttle. Pass
   * the id as `releaseCheck` to `readVersion`, `forDraft` and `client` for
   * the same request, so its host check, its draft reads and its render
   * share one check: one read of `latest.json` per preview request. A
   * binding (`@decocms/tanstack`'s worker, `@decocms/nextjs`'s proxy) makes
   * one per draft request and hands it down. Given the id of a check this
   * CMS made (one the proxy in front made for the same request), it waits
   * for that check and resolves with the same id; an id it didn't make
   * (another process's) is ignored, and it checks.
   */
  checkRelease(releaseCheck?: string | null): Promise<string>;
  /** Ask the content source for newer content now; never throws. */
  update(): Promise<{ updated: boolean }>;
  /**
   * The release's CMS settings (the saved block `CMS`), defaults filled in and
   * code's caps applied. Reads the release already in memory, never a draft;
   * never fetches, never rejects.
   */
  settings(): Promise<EffectiveSettings>;
  /**
   * What a Studio link asks for: `?__draft=` first, then the `__deco_draft`
   * cookie, holding a draft pointer or a published release's revision id,
   * with the preview's moment (`__at`) and switched tests (`__test`) and
   * campaigns (`__campaign`) as `date`, `experiments` and `campaigns`.
   * `null` when neither is present, for `?__draft=off`, on a host outside
   * the preview hosts (the current release's `previewHosts`, which Studio
   * writes into the release metadata, plus `createCMS`'s `preview.hosts`;
   * every host while the site has published no list, or without `site` and
   * `preview.hosts`; no host while the metadata can't be read, besides
   * `preview.hosts`), and for a value that doesn't parse (ignored,
   * as if absent): in each case the request gets the current release. A
   * draft and an older release's id are both checked against the current
   * release's list.
   *
   * ```ts
   * const client = cms.client({ visitor, ...(await cms.readVersion(request)) });
   * ```
   *
   * With `releaseCheck` (the id `checkRelease()` resolved with for this
   * request), the host check uses the preview hosts that check read instead
   * of reading the release metadata again.
   */
  readVersion(request: RequestLike, options?: ReleaseCheckOptions): Promise<RequestVersion | null>;
  /** The version alone (`readVersion(request)`'s `version`), under its earlier name. */
  draftPointer(request: RequestLike): Promise<string | null>;
  /**
   * The `Set-Cookie` value that starts a preview (a valid `?__draft=` on an
   * allowed host) or ends one (`?__draft=off`, on any host); `null` otherwise.
   */
  draftCookie(request: RequestLike): Promise<string | null>;
}
