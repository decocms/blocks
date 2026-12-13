import * as asyncHooks from "node:async_hooks";
import { getMatchersOverride, getRuleOverrideId, hasMatchersOverride } from "../matchers/override";
import { getMeter, MetricNames, withTracing } from "../middleware/observability";
import { cacheBackground, createCacheStore } from "../sdk/cacheStorage";
import { detectDevice } from "../sdk/detectDevice";
import { djb2Hex } from "../sdk/djb2";
import { stickyDecide } from "../sdk/experiments";
import { parseSegmentCookie, SEGMENT_COOKIE, type StoredFlag, trafficToPct } from "../sdk/flags";
import { joinInflight, withInflightTimeout } from "../sdk/inflightTimeout";
import { normalizeUrlsInObject } from "../sdk/normalizeUrls";
import { stripTrackingParams } from "../sdk/urlUtils";
import { capAtNextDateBoundary } from "./dateBoundaries";
import {
  DEFAULT_DEFERRED_ROOT_MARGIN,
  DEFAULT_DEFERRED_TRIGGER,
  type DeferredTrigger,
} from "./deferredTrigger";
import { findPageByPath, loadBlocks } from "./loader";
import { getOnBeforeResolveProps, getSection, registerOnBeforeResolveProps } from "./registry";
import {
  type ActionConfig,
  inferLoaderTags,
  type LoaderConfig,
  registerActionSchemas,
  registerLoaderSchemas,
} from "./schema";
import { isLayoutSection, markSectionDegraded, runSingleSectionLoader } from "./sectionLoaders";

// globalThis-backed: share state across Vite server function split modules
const G = globalThis as any;
if (!G.__deco) G.__deco = {};
if (!G.__deco.commerceLoaders) G.__deco.commerceLoaders = {};
if (!G.__deco.customMatchers) G.__deco.customMatchers = {};
if (!G.__deco.eagerSectionKeys) G.__deco.eagerSectionKeys = new Set<string>();
if (!G.__deco.serverOnlyResolveTypes) G.__deco.serverOnlyResolveTypes = new Set<string>();
if (!G.__deco.serverOnlyResolveTypesPersistent)
  G.__deco.serverOnlyResolveTypesPersistent = new Set<string>();

// ---------------------------------------------------------------------------
// onBeforeResolveProps helper — eagerly loads the section module if needed
// ---------------------------------------------------------------------------

async function applyOnBeforeResolveProps(
  sectionType: string,
  props: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  let fn = getOnBeforeResolveProps(sectionType);
  if (!fn) {
    const loader = getSection(sectionType);
    if (loader) {
      try {
        const mod = await loader();
        if (mod?.onBeforeResolveProps) {
          registerOnBeforeResolveProps(sectionType, mod.onBeforeResolveProps);
          fn = mod.onBeforeResolveProps;
        }
      } catch {}
    }
  }
  return fn ? fn(props) : props;
}

// ---------------------------------------------------------------------------
// Well-known resolve types — extracted as constants so they're searchable
// and overridable. Consumers migrating from deco-cx/deco may have blocks
// with these __resolveType strings in their CMS JSON.
// ---------------------------------------------------------------------------

/** @internal */
export const WELL_KNOWN_TYPES = {
  LAZY: "website/sections/Rendering/Lazy.tsx",
  DEFERRED: "website/sections/Rendering/Deferred.tsx",
  REQUEST_TO_PARAM: "website/functions/requestToParam.ts",
  COMMERCE_EXT_DETAILS: "commerce/loaders/product/extensions/detailsPage.ts",
  COMMERCE_EXT_LISTING: "commerce/loaders/product/extensions/listingPage.ts",
  MULTIVARIATE: "website/flags/multivariate.ts",
  MULTIVARIATE_SECTION: "website/flags/multivariate/section.ts",
  PAGE: "website/pages/Page.tsx",
} as const;

export type ResolvedSection = {
  component: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  props: Record<string, any>;
  key: string;
  /** Original position in the raw section list (used by mergeSections). */
  index?: number;
};

// ---------------------------------------------------------------------------
// Deferred section — a placeholder for sections loaded on scroll
// ---------------------------------------------------------------------------

export interface DeferredSection {
  component: string;
  key: string;
  /** Position in the original page section list. */
  index: number;
  /**
   * Short hash of rawProps for client-side cache busting.
   * Keeps the serialized payload small — full rawProps are resolved
   * server-side from the deferred props cache or page re-resolution.
   */
  propsHash: string;
  /**
   * CMS-resolved props without section-loader enrichment.
   * @deprecated Stripped before serialization to reduce HTML payload.
   * Only present server-side in the rawProps cache.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  rawProps?: Record<string, any>;
  /**
   * The props the section declared via `export const fallbackProps`, so its
   * `LoadingFallback` can render its CMS text before the real section arrives.
   * Absent for a section that declared none.
   */
  fallbackProps?: Record<string, string | number | boolean>;
}

// ---------------------------------------------------------------------------
// Async rendering configuration
// ---------------------------------------------------------------------------

export interface AsyncRenderingConfig {
  /**
   * When true, sections wrapped in `website/sections/Rendering/Lazy.tsx`
   * in the CMS are deferred and loaded on scroll. This respects the
   * editor's per-section choices made in the admin.
   * @default true
   */
  respectCmsLazy: boolean;
  /**
   * When a deferred (⚡) section fetches its real markup on the client.
   *
   * `"intersection"` (default) waits for the skeleton to come within 300px of
   * the viewport. `"load"` fetches as soon as the wrapper mounts — the
   * behaviour Deco on Fresh gets from `DispatchAsyncRender`'s
   * `partialTriggerMode: "load"`, where the page ships a light skeleton and
   * then materializes every deferred section right after hydration.
   *
   * Sites migrating from Fresh generally want `"load"`: under `"intersection"`
   * alone, everything below the fold does not exist until the user scrolls, so
   * the document stays short and below-the-fold analytics impressions are lost.
   * The cost is a request burst — every deferred section POSTs in the same
   * commit, on load and on each SPA navigation.
   *
   * Read on the CLIENT, so it must be set from a module the browser bundle also
   * loads (normally `setup.ts`, imported from `router.tsx`). Setting it from
   * server-only code leaves the client on `"intersection"` with no warning.
   * Only `@decocms/tanstack` reads it; a no-op in `@decocms/nextjs`.
   *
   * Optional on purpose. `setAsyncRenderingConfig()` always fills it, so the
   * stored config never actually lacks it — but this interface is exported from
   * `@decocms/blocks/cms`, and a required field would break the typecheck of
   * anyone outside the package who builds an `AsyncRenderingConfig` literal.
   * The only sanctioned reader, `getDeferredTrigger()`, already defaults.
   * @default "intersection"
   */
  deferredTrigger?: DeferredTrigger;
  /**
   * `rootMargin` of the observer behind `deferredTrigger: "intersection"`.
   * Read in the browser, so the same "must run in client-loaded code" caveat
   * as `deferredTrigger` applies. Only `@decocms/tanstack` reads it.
   * @default "300px"
   */
  deferredRootMargin?: string;
  /**
   * Fold threshold: sections at or above this flat index are DEFERRED
   * (rendered as a skeleton and loaded on scroll), so their resolved props are
   * not serialized into the SSR hydration payload. Sections below it stay
   * eager. This is an explicit, position-based opt-in that applies ONLY to
   * sections the editor did NOT mark async (⚡) in the admin — it never
   * overrides a CMS Lazy/Deferred wrapper.
   *
   * Defaults to {@link DEFAULT_FOLD_THRESHOLD} (`Infinity`), which disables
   * position-based deferral entirely so the admin ⚡ toggle is the sole source
   * of truth. Set a finite value per-site to also defer unmarked sections by
   * position.
   * @default {@link DEFAULT_FOLD_THRESHOLD}
   */
  foldThreshold: number;
  /** Section component keys that must always be rendered eagerly. */
  alwaysEager: Set<string>;
  /**
   * Site-wide bot-aware page SEO shortcut. When true, the page-level `seo`
   * block's commerce-loader-backed props (e.g. `jsonLD: { __resolveType: "PLP
   * Loader" }`) are SKIPPED for human (non-bot) requests — so SSR doesn't run
   * the heavy upstream fetch and the product payload never reaches the human
   * HTML. Bots still get the full SEO (JSON-LD) for indexing.
   *
   * This is a blanket, developer-set shortcut. The PRIMARY, client-facing lever
   * is the per-section `ignoreStructuredData` toggle in the admin (on the PLP/PDP
   * SEO section): it drives the exact same fetch-skip + bot-aware JSON-LD, but
   * per section and without a code change. This flag simply turns the behavior
   * on for every commerce-backed SEO block at once.
   *
   * OFF by default: the optimization removes the commerce data a human `<title>`
   * may derive from, so a blanket opt-in is only safe once the site provides a
   * lightweight title fallback (e.g. a cheap category-metadata loader). Sites
   * that just bump the framework keep the previous behavior (full SEO for
   * everyone) and are not regressed. Opt in with
   * `setAsyncRenderingConfig({ botAwareSeo: true })`, or leave it off and let
   * editors flip `ignoreStructuredData` per section.
   * @default false
   */
  botAwareSeo: boolean;
}

/**
 * Default fold threshold. `Infinity` disables position-based deferral entirely:
 * sections are deferred if and only if the editor marked them async (⚡) in the
 * admin (wrapped in CMS `Lazy.tsx`/`Deferred.tsx`). The admin is the source of
 * truth; a section's position on the page never drives the SSR-vs-deferred
 * decision by default.
 *
 * Sites that want to additionally defer unmarked sections by position can opt
 * in explicitly via `setAsyncRenderingConfig({ foldThreshold: N })` — keeping
 * the first N sections eager (above-the-fold LCP/SEO) and deferring the rest to
 * trim the SSR hydration payload. Even then, the threshold only affects
 * sections NOT marked ⚡; it never overrides the editor's choice.
 */
export const DEFAULT_FOLD_THRESHOLD = Infinity;

// Always read from globalThis so split-module copies see updates
function getAsyncConfig(): AsyncRenderingConfig | null {
  return G.__deco.asyncConfig ?? null;
}

/**
 * Enable async section rendering.
 *
 * The admin is the source of truth: any section the editor marked async ⚡
 * (wrapped in `website/sections/Rendering/Lazy.tsx` or `Deferred.tsx`) is
 * deferred and loaded on scroll; every other section is rendered eagerly (SSR),
 * regardless of its position. `foldThreshold` defaults to
 * {@link DEFAULT_FOLD_THRESHOLD} (`Infinity`), so position-based deferral is
 * OFF by default. Pass a finite `foldThreshold: N` to additionally defer
 * UNMARKED sections from index N onward (an opt-in optimization that never
 * overrides the editor's ⚡ choice).
 *
 * When not called, all sections are resolved eagerly (backward compatible).
 */
export function setAsyncRenderingConfig(config?: {
  foldThreshold?: number;
  alwaysEager?: string[];
  respectCmsLazy?: boolean;
  deferredTrigger?: DeferredTrigger;
  deferredRootMargin?: string;
  botAwareSeo?: boolean;
}): void {
  const existing = getAsyncConfig();
  const merged = new Set([...(existing?.alwaysEager ?? []), ...(config?.alwaysEager ?? [])]);
  G.__deco.asyncConfig = {
    respectCmsLazy: config?.respectCmsLazy ?? existing?.respectCmsLazy ?? true,
    deferredTrigger:
      config?.deferredTrigger ?? existing?.deferredTrigger ?? DEFAULT_DEFERRED_TRIGGER,
    deferredRootMargin:
      config?.deferredRootMargin ?? existing?.deferredRootMargin ?? DEFAULT_DEFERRED_ROOT_MARGIN,
    foldThreshold: config?.foldThreshold ?? existing?.foldThreshold ?? DEFAULT_FOLD_THRESHOLD,
    alwaysEager: merged,
    botAwareSeo: config?.botAwareSeo ?? existing?.botAwareSeo ?? false,
  };
}

/** Read-only access to the current config (null when disabled). */
export function getAsyncRenderingConfig(): AsyncRenderingConfig | null {
  return getAsyncConfig();
}

// ---------------------------------------------------------------------------
// Permanent eager section registry — survives setAsyncRenderingConfig() calls
// ---------------------------------------------------------------------------

/**
 * Register sections that declared `export const eager = true`.
 * This is a permanent registry that cannot be overwritten by
 * subsequent calls to `setAsyncRenderingConfig()`.
 */
export function registerEagerSections(keys: string[]): void {
  const set: Set<string> = G.__deco.eagerSectionKeys;
  for (const k of keys) set.add(k);
}

function isEagerSection(key: string): boolean {
  return (G.__deco.eagerSectionKeys as Set<string>).has(key);
}

// ---------------------------------------------------------------------------
// Permanent neverDefer section registry
// ---------------------------------------------------------------------------

/**
 * Register sections that declared `export const neverDefer = true`.
 * These sections are NEVER deferred regardless of fold threshold —
 * use for interactive components that need their props on the client
 * during hydration (search filters, configurators, etc.).
 */
export function registerNeverDeferSections(keys: string[]): void {
  const set: Set<string> = (G.__deco.neverDeferSectionKeys ??= new Set());
  for (const k of keys) set.add(k);
}

function isNeverDeferSection(key: string): boolean {
  return (G.__deco.neverDeferSectionKeys as Set<string> | undefined)?.has(key) ?? false;
}

// ---------------------------------------------------------------------------
// Permanent alwaysDefer section registry
// ---------------------------------------------------------------------------

/**
 * Register sections that declared `export const deferred = true`.
 * These sections are ALWAYS deferred (rendered client-side on scroll),
 * independent of the global `respectCmsLazy` config — the per-section opt-in
 * for async-rendering a single heavy section (e.g. a PLP grid) without
 * turning on deferral site-wide. Bots stay eager via the `isBotReq`
 * short-circuit in {@link shouldDeferSection}.
 */
export function registerAlwaysDeferSections(keys: string[]): void {
  G.__deco.alwaysDeferSectionKeys ??= new Set();
  const set: Set<string> = G.__deco.alwaysDeferSectionKeys;
  for (const k of keys) set.add(k);
}

function isAlwaysDeferSection(key: string): boolean {
  return (G.__deco.alwaysDeferSectionKeys as Set<string> | undefined)?.has(key) ?? false;
}

// ---------------------------------------------------------------------------
// Fallback props — what a deferred section lets its skeleton render
// ---------------------------------------------------------------------------

/**
 * Register the props each section allows its `LoadingFallback` to render,
 * declared as `export const fallbackProps = ["title"]`.
 *
 * `rawProps` are stripped before serialization (they can carry whole product
 * lists), so the fallback rendered with `{}`: any CMS text in the skeleton was
 * missing from the served HTML, and a skeleton that cannot render its own text
 * cannot reserve the real section's height either. Deco on Fresh passed the
 * resolved props to the fallback, so both worked there.
 *
 * Declaring is the opt-in, and it is per section rather than per site: nothing
 * a section did not name reaches the client, so neither the payload nor a
 * loader-only prop rides on a size heuristic. A section that declares nothing
 * keeps rendering its skeleton with `{}`, exactly as before.
 */
export function registerFallbackPropsSections(entries: Record<string, string[]>): void {
  G.__deco.fallbackPropKeys ??= new Map();
  const map: Map<string, string[]> = G.__deco.fallbackPropKeys;
  for (const [key, props] of Object.entries(entries)) map.set(key, props);
}

function getFallbackPropKeys(key: string): string[] | undefined {
  return (G.__deco.fallbackPropKeys as Map<string, string[]> | undefined)?.get(key);
}

/**
 * Project the declared props out of a deferred section's raw props.
 *
 * Still primitives only: a declared key holding an object or array would pull
 * back the graph `rawProps` was stripped to avoid. Empty strings are dropped
 * because a parameter default (`{ title = DEFAULT }`) only applies to
 * `undefined`.
 */
export function pickFallbackProps(
  rawProps: Record<string, unknown>,
  keys: string[],
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const key of keys) {
    const value = rawProps[key];
    if (typeof value === "number" || typeof value === "boolean") {
      out[key] = value;
    } else if (typeof value === "string" && value.length > 0) {
      out[key] = value;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Deferred rawProps cache — keeps rawProps server-side to trim HTML payload
// ---------------------------------------------------------------------------

const DEFERRED_PROPS_TTL = 120_000; // 2 minutes
const deferredRawPropsCache = createCacheStore<{ rawProps: Record<string, unknown>; ts: number }>(
  "deferred-props",
  500,
);

function deferredPropsCacheKey(pagePath: string, component: string, index: number): string {
  return deferredRawPropsCache.key(`${pagePath}::${component}::${index}`);
}

export function cacheDeferredRawProps(
  pagePath: string,
  component: string,
  index: number,
  rawProps: Record<string, unknown>,
): void {
  const key = deferredPropsCacheKey(pagePath, component, index);
  deferredRawPropsCache.set(key, { rawProps, ts: Date.now() }, Date.now() + DEFERRED_PROPS_TTL);
}

/** Async form used when a deferred request may run in a different isolate. */
export async function readDeferredRawProps(
  pagePath: string,
  component: string,
  index: number,
): Promise<Record<string, unknown> | null> {
  const entry = await deferredRawPropsCache.read(deferredPropsCacheKey(pagePath, component, index));
  return entry?.rawProps ?? null;
}

export function getDeferredRawProps(
  pagePath: string,
  component: string,
  index: number,
): Record<string, unknown> | null {
  const key = deferredPropsCacheKey(pagePath, component, index);
  const entry = deferredRawPropsCache.get(key);
  if (!entry || Date.now() - entry.ts > DEFERRED_PROPS_TTL) return null;
  return entry.rawProps;
}

// ---------------------------------------------------------------------------
// Bot detection — bots always receive fully eager pages for SEO
// ---------------------------------------------------------------------------

/**
 * User-Agent substrings that classify a request as a bot.
 *
 * Exported as data, not just baked into the regex, because the CDN cache rules
 * have to bypass exactly the same requests this list makes eager — see
 * `@decocms/blocks-cli/scripts/cdn-rules.ts`. Two hand-maintained copies would
 * drift, and the failure mode is a crawler's eager HTML (~10x larger) being
 * served to humans from the CDN, or the deferred one being served to Google.
 */
export const BOT_UA_SUBSTRINGS = [
  "bot",
  "crawl",
  "spider",
  "slurp",
  "facebookexternalhit",
  "mediapartners",
  "google",
  "bing",
  "yandex",
  "baidu",
  "duckduck",
  "teoma",
  "ia_archiver",
  "semrush",
  "ahrefs",
  "lighthouse",
] as const;

const botPatterns: RegExp[] = [new RegExp(BOT_UA_SUBSTRINGS.join("|"), "i")];

/**
 * Add a custom bot detection regex.
 * Requests matching any bot pattern receive fully eager pages for SEO.
 */
export function registerBotPattern(pattern: RegExp): void {
  botPatterns.push(pattern);
}

export function isBot(userAgent?: string): boolean {
  if (!userAgent) return false;
  return botPatterns.some((re) => re.test(userAgent));
}

/**
 * Explicit override to force the eager (full SSR / crawler) render from a normal
 * browser — for QA and SEO auditing without spoofing the User-Agent. Triggered
 * by `?__deco_ssr=1` (alias `?__bot=1`) on the request URL.
 *
 * The flag lives in the query string, so it is part of the edge cache key: the
 * forced-eager response gets its own cache bucket and never contaminates the
 * human page. Cookies are intentionally NOT honored here — they are not in the
 * cache key and would risk serving a stale human entry.
 */
function hasForceEagerParam(ctx?: MatcherContext): boolean {
  const url = ctx?.url;
  if (!url) return false;
  try {
    const sp = new URL(url, "https://localhost").searchParams;
    return sp.get("__deco_ssr") === "1" || sp.get("__bot") === "1";
  } catch {
    return false;
  }
}

/**
 * True for a programmatic, non-navigation request to a page URL — an AJAX
 * `fetch()`/XHR (e.g. the PLP "Ver mais"/load-more pagination), an embed, or a
 * server-to-server fetch. These consumers read the static SSR HTML and never
 * run the client-side deferred-section resolution (IntersectionObserver +
 * `loadDeferredSection` serverFn), so any `⚡` deferred section is invisible to
 * them — they only ever see its skeleton. Rendering eagerly puts the real
 * content in the HTML they actually parse.
 *
 * Detected via `Sec-Fetch-Dest: empty`, which a `fetch()`/XHR sends and which a
 * top-level browser navigation (`document`) and subresource loads
 * (`image`/`script`/`style`/`font`) do not — navigations stay deferred because
 * they CAN hydrate and resolve deferred sections. SPA navigations (TanStack
 * `<Link>` → `/_serverFn`) also send `empty` but set `isClientNavigation`, and
 * are excluded here on both counts: page-SEO commerce loaders stay off for
 * humans (decocms/blocks#286), and their sections stay deferred, because a
 * client nav renders through `DecoPageRenderer` and therefore CAN resolve a
 * deferred section on scroll — unlike a real AJAX consumer.
 *
 * Like {@link hasForceEagerParam}, this must stay in lock-step with the edge
 * cache key: `workerEntry` keys `Sec-Fetch-Dest: empty` page requests into a
 * separate `__fetch=1` bucket, so the eager response never poisons the
 * navigation (deferred) entry, and vice-versa.
 */
function isProgrammaticFetch(ctx?: MatcherContext): boolean {
  if (ctx?.isClientNavigation) return false;
  const dest = ctx?.request?.headers.get("sec-fetch-dest") ?? ctx?.headers?.["sec-fetch-dest"];
  return dest === "empty";
}

/**
 * True when the request should receive the full eager (crawler) render: real
 * search-engine bots (by User-Agent), an explicit `?__deco_ssr=1` override, or
 * a programmatic non-navigation fetch (see {@link isProgrammaticFetch}). Used
 * to gate both section deferral and page-SEO commerce resolution.
 */
export function isEagerRequest(ctx?: MatcherContext): boolean {
  return isBot(ctx?.userAgent) || hasForceEagerParam(ctx) || isProgrammaticFetch(ctx);
}

/**
 * A loader registered against a `__resolveType` key. The runtime invokes it
 * through two paths:
 *
 * 1. CMS resolution (`commerceLoader(resolvedProps)`) — 1-arg call.
 * 2. `/deco/invoke/...` endpoint — `(props, request)` 2-arg call.
 *
 * Loaders that need the `Request` (cookies, geo, headers) declare the second
 * parameter; pure loaders ignore it. This shape lets a single registry serve
 * both invocation paths without `as any` casts at every wrapper.
 */
export type CommerceLoader = (props: any, request?: Request) => Promise<any>;

/**
 * Context passed through the resolution pipeline.
 * Includes HTTP request info for matcher evaluation and per-request memoization.
 */
export interface MatcherContext {
  userAgent?: string;
  url?: string;
  path?: string;
  cookies?: Record<string, string>;
  headers?: Record<string, string>;
  request?: Request;
  /**
   * Sticky A/B flags recorded during resolution. The resolver appends a
   * {@link StoredFlag} the first time it evaluates each sticky matcher (see
   * `evaluateVariantRule`), reusing the decision for the rest of the request
   * so every resolve pass picks the same variant. Read it after resolution to
   * persist the `deco_flags` cookie and split the edge cache per cohort.
   * Pass an array in to opt into recording; leave undefined to disable.
   */
  flags?: StoredFlag[];
  /**
   * Client-side (SPA) navigation via TanStack `<Link>`. Set by the route
   * loaders, where the incoming request URL is the `/_serverFn/...` endpoint
   * rather than the page being navigated to.
   *
   * Consumed by `derivePageUrl` (rebuilding the real page URL, #280) and by
   * {@link isProgrammaticFetch} (a SPA nav sends `Sec-Fetch-Dest: empty` but is
   * NOT an AJAX consumer). It deliberately does NOT affect section deferral —
   * a TanStack route loader is blocking, so eager-resolving below-fold sections
   * on client nav stalls the whole transition. See `resolveDecoPageImpl`.
   */
  isClientNavigation?: boolean;
}

/**
 * Internal resolution context with memoization and error tracking.
 * Created once per resolveDecoPage / resolveValue call tree.
 */
interface ResolveContext {
  routeParams?: Record<string, string>;
  matcherCtx: MatcherContext;
  memo: Map<string, unknown>;
  depth: number;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * SEO sections of the deco-cx `website`/`commerce` apps. They have no
 * component here: their resolved props become the page's `<head>` through
 * `resolvePageSeoBlock` + `extractSeoFromProps`. On Deco for Fresh they were
 * ordinary sections, so a decofile may carry one inside `page.sections` as
 * well as under `page.seo` — `resolveDecoPage` picks it out of the list;
 * anywhere else in the tree they are skipped like the other framework types.
 */
const FRAMEWORK_SEO_TYPES = new Set([
  "commerce/sections/Seo/SeoPDP.tsx",
  "commerce/sections/Seo/SeoPDPV2.tsx",
  "commerce/sections/Seo/SeoPLP.tsx",
  "commerce/sections/Seo/SeoPLPV2.tsx",
  "website/sections/Seo/Seo.tsx",
  "website/sections/Seo/SeoV2.tsx",
  "deco-sites/std/sections/SEO.tsx",
]);

const SKIP_RESOLVE_TYPES = new Set([
  ...FRAMEWORK_SEO_TYPES,
  "Deco",
  "htmx/sections/htmx.tsx",
  "website/sections/Analytics/Analytics.tsx",
  "algolia/sections/Analytics/Algolia.tsx",
  "shopify/loaders/proxy.ts",
  "vtex/loaders/proxy.ts",
  "website/loaders/pages.ts",
  "website/loaders/redirects.ts",
  "website/loaders/fonts/googleFonts.ts",
]);

/** Add a __resolveType that should be skipped during resolution. */
export function addSkipResolveType(resolveType: string) {
  SKIP_RESOLVE_TYPES.add(resolveType);
}

const MAX_RESOLVE_DEPTH = 20;

// ---------------------------------------------------------------------------
// Commerce loaders
// ---------------------------------------------------------------------------

const commerceLoaders: Record<string, CommerceLoader> = G.__deco.commerceLoaders;

export function registerCommerceLoader(key: string, loader: CommerceLoader) {
  commerceLoaders[key] = loader;
}

export function registerCommerceLoaders(loaders: Record<string, CommerceLoader>) {
  Object.assign(commerceLoaders, loaders);

  // Auto-register loader + action schemas for the admin manifest.
  // Separate actions (keys containing "/actions/") from loaders.
  // These are stub registrations (isStub) — a real schema for the same key
  // (registered via registerAppSchemas from an app's schemas.gen.ts) always
  // wins, no matter which side registers first.
  const loaderConfigs: LoaderConfig[] = [];
  const actionConfigs: ActionConfig[] = [];

  for (const key of Object.keys(loaders)) {
    const namespace = key.startsWith("vtex/") ? "vtex" : "site";
    const schema = { type: "object" as const, additionalProperties: true };

    if (key.includes("/actions/")) {
      actionConfigs.push({ key, title: key, namespace, propsSchema: schema, isStub: true });
    } else {
      loaderConfigs.push({
        key,
        title: key,
        namespace,
        propsSchema: schema,
        tags: inferLoaderTags(key),
        isStub: true,
      });
    }
  }

  registerLoaderSchemas(loaderConfigs);
  registerActionSchemas(actionConfigs);
}

/** Delete a single commerce loader by key. No-op if key is absent. */
export function unregisterCommerceLoader(key: string): void {
  delete commerceLoaders[key];
}

/** Clear all commerce loaders. Use with care — wipes site-registered entries too. */
export function clearCommerceLoaders(): void {
  for (const key of Object.keys(commerceLoaders)) delete commerceLoaders[key];
}

/**
 * Look up a commerce loader tolerant of a legacy `.ts`/`.tsx` resolveType
 * suffix. Fresh/Deno decofiles reference app loaders with the file extension
 * (`shopify/loaders/ProductDetailsPage.ts`), but the split-package app
 * manifests register them WITHOUT it (`shopify/loaders/ProductDetailsPage`).
 * Exact key wins (so an explicitly-registered `.ts` alias — e.g. a site's
 * wrapped loader — still takes precedence); otherwise fall back to the
 * extension-stripped key so existing content keeps resolving after a migration.
 */
export function getCommerceLoader(resolveType: string): CommerceLoader | undefined {
  return commerceLoaders[resolveType] ?? commerceLoaders[stripResolveTypeExt(resolveType)];
}

// ---------------------------------------------------------------------------
// Server-only resolve types
//
// Some registered loaders/actions are privileged: generic operations that run
// with an app's credentials and have no per-caller authorization (e.g. VTEX
// Master Data CRUD with a caller-chosen entity). Server code and the published
// decofile may use them; a request must never be able to name one. Two HTTP
// surfaces take resolvables from the request: `/deco/invoke` (by key) and the
// preview/render endpoints (props, `?props=`, `__decofile` override). The
// first checks `isServerOnlyResolveType` directly; the second runs its resolve
// inside `withUntrustedResolveInput`, where the commerce-loader dispatch below
// refuses these keys at any depth.
// ---------------------------------------------------------------------------

/**
 * Two scopes, so a reload can't drop a mark nobody re-adds:
 * - `"app"`: derived from `AppDefinition.serverOnly`; cleared and rebuilt by
 *   setupApps() on every (re)configure.
 * - `"persistent"`: registered by site code directly; never cleared by app
 *   reconfiguration.
 */
export type ServerOnlyScope = "app" | "persistent";

const serverOnlyResolveTypes: Record<ServerOnlyScope, Set<string>> = {
  app: G.__deco.serverOnlyResolveTypes,
  persistent: G.__deco.serverOnlyResolveTypesPersistent,
};

// Strip EVERY trailing `.ts`/`.tsx` extension, not just one. A resolve type
// may carry a doubled suffix (`…searchDocumentsFull.ts.ts`); a single-pass
// strip leaves a residual `.ts` that still resolves to the loader (the dispatch
// fallback also strips one) but no longer matches the extension-free key stored
// in the server-only set — so the server-only gate was bypassable from request
// input. Collapsing all trailing extensions keeps registration and lookup on
// the same canonical key.
const stripResolveTypeExt = (key: string) => key.replace(/(?:\.tsx?)+$/, "");

/** Mark resolve types as server-only. Matching ignores a `.ts`/`.tsx` suffix. */
export function registerServerOnlyResolveTypes(
  keys: Iterable<string>,
  scope: ServerOnlyScope = "persistent",
): void {
  for (const key of keys) serverOnlyResolveTypes[scope].add(stripResolveTypeExt(key));
}

/** Clear one scope's marks (default: the app-derived ones setupApps rebuilds). */
export function clearServerOnlyResolveTypes(scope: ServerOnlyScope = "app"): void {
  serverOnlyResolveTypes[scope].clear();
}

export function isServerOnlyResolveType(key: string): boolean {
  const k = stripResolveTypeExt(key);
  return serverOnlyResolveTypes.app.has(k) || serverOnlyResolveTypes.persistent.has(k);
}

interface UntrustedALSLike {
  getStore(): true | undefined;
  run<R>(store: true, fn: () => R): R;
}

const UntrustedALS = (asyncHooks as any).AsyncLocalStorage;
const untrustedResolveStorage: UntrustedALSLike = UntrustedALS
  ? new UntrustedALS()
  : { getStore: () => undefined, run: (_s: true, fn: any) => fn() };

/**
 * Run `fn` with resolution marked as driven by request input: any server-only
 * resolve type reached while it runs (including inside nested props or an
 * injected decofile) throws instead of executing.
 */
let warnedNoUntrustedALS = false;

export function withUntrustedResolveInput<T>(fn: () => T): T {
  if (!UntrustedALS && !warnedNoUntrustedALS) {
    // Without AsyncLocalStorage the scope can't be tracked, so server-only
    // resolve types are NOT refused for request input. Workers need
    // `nodejs_compat` (the decofile loader already depends on it).
    warnedNoUntrustedALS = true;
    console.warn(
      "[deco] AsyncLocalStorage unavailable: server-only resolve types are not enforced for request input",
    );
  }
  return untrustedResolveStorage.run(true, fn);
}

// ---------------------------------------------------------------------------
// Custom matchers
// ---------------------------------------------------------------------------

const customMatchers: Record<
  string,
  (rule: Record<string, unknown>, ctx: MatcherContext) => boolean
> = G.__deco.customMatchers;

export function registerMatcher(
  key: string,
  fn: (rule: Record<string, unknown>, ctx: MatcherContext) => boolean,
) {
  customMatchers[key] = fn;
}

// ---------------------------------------------------------------------------
// Built-in matchers — registered through the same API as custom matchers
// ---------------------------------------------------------------------------

if (!G.__deco._builtinMatchersRegistered) {
  G.__deco._builtinMatchersRegistered = true;

  const builtinMatchers: Record<
    string,
    (rule: Record<string, unknown>, ctx: MatcherContext) => boolean
  > = {
    "website/matchers/always.ts": () => true,
    "$live/matchers/MatchAlways.ts": () => true,
    "website/matchers/never.ts": () => false,
    "website/matchers/device.ts": (rule, ctx) => {
      const ua = (ctx.userAgent || "").toLowerCase();
      const isTablet = /ipad|android(?!.*mobile)|tablet/i.test(ua);
      const isMobile =
        !isTablet && /mobile|android|iphone|ipod|webos|blackberry|opera mini|iemobile/i.test(ua);
      const isDesktop = !isMobile && !isTablet;
      // If no flags are set, match everything (permissive default)
      if (!rule.mobile && !rule.tablet && !rule.desktop) return true;
      return (
        !!(rule.mobile && isMobile) || !!(rule.tablet && isTablet) || !!(rule.desktop && isDesktop)
      );
    },
    "website/matchers/random.ts": (rule) => {
      const traffic = typeof rule.traffic === "number" ? rule.traffic : 0.5;
      return Math.random() < traffic;
    },
    "website/matchers/date.ts": (rule) => {
      const now = Date.now();
      const start = typeof rule.start === "string" ? new Date(rule.start).getTime() : 0;
      const end = typeof rule.end === "string" ? new Date(rule.end).getTime() : Infinity;
      return now >= start && now <= end;
    },
  };

  for (const [key, fn] of Object.entries(builtinMatchers)) {
    // Only register if not already overridden by consumer
    if (!customMatchers[key]) {
      customMatchers[key] = fn;
    }
  }
}

// ---------------------------------------------------------------------------
// Error handling
// ---------------------------------------------------------------------------

export type ResolveErrorHandler = (error: unknown, resolveType: string, context: string) => void;

let onResolveError: ResolveErrorHandler = (error, resolveType, context) => {
  console.error(`[CMS] ${context} "${resolveType}" failed:`, error);
};

/** Configure a custom error handler for resolution failures. */
export function setResolveErrorHandler(handler: ResolveErrorHandler) {
  onResolveError = handler;
}

// ---------------------------------------------------------------------------
// Dangling reference handling
// ---------------------------------------------------------------------------

export type DanglingReferenceHandler = (resolveType: string) => unknown;

let onDanglingReference: DanglingReferenceHandler = (resolveType) => {
  console.warn(`[CMS] Unhandled resolver: ${resolveType}`);
  return null;
};

/** Configure how unresolvable __resolveType references are handled. */
export function setDanglingReferenceHandler(handler: DanglingReferenceHandler) {
  onDanglingReference = handler;
}

// ---------------------------------------------------------------------------
// Init hook
// ---------------------------------------------------------------------------

export function onBeforeResolve(callback: () => void) {
  G.__deco.initCallback = callback;
}

function ensureInitialized() {
  if (!G.__deco.initialized && G.__deco.initCallback) {
    G.__deco.initCallback();
    G.__deco.initialized = true;
  }
}

// ---------------------------------------------------------------------------
// Matcher evaluation
// ---------------------------------------------------------------------------

export function evaluateMatcher(
  rule: Record<string, unknown> | undefined,
  ctx: MatcherContext,
): boolean {
  if (!rule) return true;

  const resolveType = rule.__resolveType as string | undefined;
  if (!resolveType) return true;

  const blocks = loadBlocks();

  // x-deco-matchers-override — Deno resolveChain semantics: a saved matcher
  // block is keyed by its name; an inline rule by `<blockId>@<prop.path>`
  // (e.g. `pages-home-abc123@sections.2.variants.0.rule`). Checked before
  // the saved-block recursion below, which swaps __resolveType for the
  // underlying matcher type and merges into a fresh object, losing both the
  // block name and the rule's identity in the blocks map.
  if (hasMatchersOverride(ctx)) {
    const overrides = getMatchersOverride(ctx);
    const forced =
      (blocks[resolveType] ? overrides[resolveType] : undefined) ??
      overrides[getRuleOverrideId(blocks, rule) ?? ""];
    if (forced !== undefined) return forced;
  }

  if (blocks[resolveType]) {
    const resolvedRule = blocks[resolveType] as Record<string, unknown>;
    return evaluateMatcher(
      { ...resolvedRule, ...rule, __resolveType: resolvedRule.__resolveType as string },
      ctx,
    );
  }

  const matcher = customMatchers[resolveType];
  if (matcher) {
    try {
      return matcher(rule, ctx);
    } catch {
      return false;
    }
  }

  console.warn(`[CMS] Unknown matcher: ${resolveType}, defaulting to false`);
  return false;
}

// ---------------------------------------------------------------------------
// Sticky matchers (A/B)
// ---------------------------------------------------------------------------

/**
 * Matcher types whose decision must stick per user instead of re-rolling every
 * request. Mirrors the `sticky = "session"` export on the corresponding
 * matchers in @decocms/apps (blocks re-implements matchers inline, so it
 * declares the set here rather than importing those exports).
 */
const STICKY_MATCHER_TYPES = new Set(["website/matchers/random.ts"]);

interface StickyMeta {
  /** Cohort identity — the named matcher block (e.g. "TestHero"). */
  name: string;
  /** Traffic share for the `true` branch. */
  traffic: number;
  /** `round(traffic * 100)` — the re-roll fingerprint. */
  pct: number;
}

/**
 * If `rule` points at a sticky matcher, return its cohort identity + traffic;
 * otherwise `null` (evaluate normally). A rule is either a named matcher block
 * (`{__resolveType: "TestHero"}`, dereferenced here to read its `traffic`) or
 * an inline matcher; the block name is the stable cohort key when present.
 */
function stickyMatcherMeta(rule: Record<string, unknown> | undefined): StickyMeta | null {
  const rt = rule?.__resolveType as string | undefined;
  if (!rt) return null;

  const blocks = loadBlocks();
  const name = rt;
  let resolved = rule as Record<string, unknown>;
  if (blocks[rt]) {
    resolved = blocks[rt] as Record<string, unknown>;
  }

  const type = resolved.__resolveType as string | undefined;
  if (!type || !STICKY_MATCHER_TYPES.has(type)) return null;

  const traffic = typeof resolved.traffic === "number" ? resolved.traffic : 0.5;
  return { name, traffic, pct: trafficToPct(traffic) };
}

/**
 * Evaluate a variant's rule, applying sticky persistence for A/B matchers.
 *
 * For a sticky matcher: reuse the decision already recorded this request; else
 * honor the `deco_segment` cookie when its fingerprint still matches the current
 * `traffic`; else roll fresh. Every decision is recorded on `ctx.flags` (when
 * present) so the caller can persist the cookie and split the cache. Non-sticky
 * rules fall through to the plain matcher.
 */
function evaluateVariantRule(
  rule: Record<string, unknown> | undefined,
  ctx: MatcherContext,
): boolean {
  const meta = stickyMatcherMeta(rule);
  // Admin preview forces variants via x-deco-matchers-override; defer to
  // evaluateMatcher so a forced decision wins. Sticky persistence is a
  // production concern (previews aren't cached), so skipping it here is fine.
  if (!meta || hasMatchersOverride(ctx)) return evaluateMatcher(rule, ctx);

  // Shared with sdk/experiments.ts' N-way resolution — same reuse / stay-sticky
  // / re-roll precedence, so the two assignment paths cannot drift. This path
  // keeps its own `trafficToPct` fingerprint: swapping it for the experiment
  // weight hash would re-roll every live visitor on the next deploy.
  return stickyDecide<boolean>({
    name: meta.name,
    fingerprint: meta.pct,
    recorded: ctx.flags,
    stored: parseSegmentCookie(ctx.cookies?.[SEGMENT_COOKIE]),
    roll: () => Math.random() < meta.traffic,
    // A matcher decision is always boolean; a string here means an experiment
    // took the same cookie slot. Re-roll rather than coerce a variant id.
    accepts: (v) => typeof v === "boolean",
  }).value;
}

// ---------------------------------------------------------------------------
// Select (partial field picking)
// ---------------------------------------------------------------------------

function applySelect(value: unknown, select?: string[]): unknown {
  if (!select || !select.length || !value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => applySelect(item, select));

  const result: Record<string, unknown> = {};
  for (const key of select) {
    if (key in (value as Record<string, unknown>)) {
      result[key] = (value as Record<string, unknown>)[key];
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Core resolution
// ---------------------------------------------------------------------------

/*
  Static-subtree fast path. Most of a page's props are plain content (texts, images, menus)
  with no `__resolveType` anywhere below. Walking them through the async resolver cost a
  Promise + entries array + object per node, on every request. The decofile objects are the
  same across requests, so "is this subtree static?" is memoized per object in a WeakMap; a
  static subtree is then copied synchronously. It is still a COPY (same shape the async path
  produced): handing out the shared decofile object would let one request mutate another's.
*/
const staticMemo = new WeakMap<object, boolean>();

function isStatic(value: unknown): boolean {
  if (!value || typeof value !== "object") return true;
  const obj = value as Record<string, unknown>;
  const memo = staticMemo.get(obj);
  if (memo !== undefined) return memo;
  let result = true;
  if (Array.isArray(obj)) {
    for (const item of obj)
      if (!isStatic(item)) {
        result = false;
        break;
      }
  } else if (obj.__resolveType !== undefined) {
    result = false;
  } else {
    for (const k of Object.keys(obj))
      if (!isStatic(obj[k])) {
        result = false;
        break;
      }
  }
  staticMemo.set(obj, result);
  return result;
}

function cloneStatic(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    // Same as the async path: `undefined` items are dropped from arrays.
    for (const item of value) if (item !== undefined) out.push(cloneStatic(item));
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(value)) out[k] = cloneStatic((value as Record<string, unknown>)[k]);
  return out;
}

async function resolveProps(
  obj: Record<string, unknown>,
  rctx: ResolveContext,
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  let pending: Promise<void>[] | undefined;
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (isStatic(v)) {
      out[k] = cloneStatic(v);
    } else {
      out[k] = undefined; // reserve the slot: key order feeds loader cache keys
      pending ??= [];
      pending.push(
        internalResolve(v, rctx).then((r) => {
          out[k] = r;
        }),
      );
    }
  }
  if (pending) await Promise.all(pending);
  return out;
}

async function internalResolve(value: unknown, rctx: ResolveContext): Promise<unknown> {
  if (!value || typeof value !== "object") return value;
  if (isStatic(value)) return cloneStatic(value);
  if (Array.isArray(value)) {
    const resolved = await Promise.all(
      value.map((item) => (isStatic(item) ? cloneStatic(item) : internalResolve(item, rctx))),
    );
    // Drop items that resolved to "not present" (`undefined`) — e.g. a hidden
    // array item (a multivariate wrapped in a `never` matcher, see the admin's
    // hideArrayItem) where no variant matched. A `never`-gated item must vanish
    // from the array, NOT become a `null` hole the section then renders as an
    // empty card. Legitimate `null` values (a matched variant that resolved to
    // null, a failed loader) are kept — only the no-match sentinel is filtered.
    return resolved.filter((item) => item !== undefined);
  }

  const obj = value as Record<string, unknown>;

  if (!obj.__resolveType) {
    return resolveProps(obj, rctx);
  }

  const resolveType = obj.__resolveType as string;

  if (SKIP_RESOLVE_TYPES.has(resolveType)) return null;

  if (rctx.depth > MAX_RESOLVE_DEPTH) {
    console.error(`[CMS] Max resolution depth (${MAX_RESOLVE_DEPTH}) exceeded at: ${resolveType}`);
    return null;
  }

  const childCtx: ResolveContext = { ...rctx, depth: rctx.depth + 1 };

  // ── `asResolved` ─────────────────────────────────────────────────────────
  //
  // `{ __resolveType: "resolved", data }` hands `data` back untouched — the
  // caller is telling us it is already resolved.
  //
  // With `deferred: true` it instead becomes a THUNK, and `data` is not walked
  // at all during the page pass. That is the point: the CMS resolver is
  // recursive and resolves every `__resolveType` it finds in a section's props,
  // including branches the section will not render. Measured on a real store, a
  // PDP's `notFoundSections` — the 404 fallback — carried a shelf whose
  // `products` was a full-text search: 1703ms of the EAGER critical path of
  // EVERY product page, with the result thrown away. Same shape applies to tab
  // content, modal content and unmatched A/B branches.
  //
  // The thunk closes over `childCtx`, so resolving it later still sees THIS
  // request: cookies, UA and url reach the matchers, and `rctx.memo` dedupes
  // named-block references the page already resolved. It does NOT dedupe
  // commerce loaders — those are keyed by their own cache layer, not the memo
  // (see the "Named block reference (memoized)" branch), so a deferred prop
  // pointing at the same loader as a rendered one still calls it twice.
  //
  // HAZARD, and it is why this is opt-in per prop: a thunk cannot be
  // serialized. If a section defers a prop and never calls it, the prop reaches
  // the client as `undefined` (JSON.stringify drops functions). Defer only what
  // the section itself resolves, and only on the branch that needs it.
  if (resolveType === "resolved") {
    if (obj.deferred === true) {
      const raw = obj.data;
      // The thunk runs later (a section loader calling resolveDeferred), often
      // outside the scope that created it — a plain closure does not carry the
      // AsyncLocalStorage store. Re-enter the untrusted scope explicitly so
      // request-supplied data can't reach a server-only resolve type that way.
      if (untrustedResolveStorage.getStore()) {
        return () => untrustedResolveStorage.run(true, () => internalResolve(raw, childCtx));
      }
      return () => internalResolve(raw, childCtx);
    }
    return obj.data ?? null;
  }

  // Lazy section wrapper — unwrap single inner section
  if (resolveType === WELL_KNOWN_TYPES.LAZY) {
    return obj.section ? internalResolve(obj.section, childCtx) : null;
  }

  // Deferred section wrapper (legacy Fresh/HTMX) — unwrap inner sections array
  if (resolveType === WELL_KNOWN_TYPES.DEFERRED) {
    return obj.sections ? internalResolve(obj.sections, childCtx) : null;
  }

  // Request param extraction
  if (resolveType === WELL_KNOWN_TYPES.REQUEST_TO_PARAM) {
    const paramName = (obj as any).param as string;
    return rctx.routeParams?.[paramName] ?? null;
  }

  // Commerce extension wrappers — unwrap to inner data
  if (
    resolveType === WELL_KNOWN_TYPES.COMMERCE_EXT_DETAILS ||
    resolveType === WELL_KNOWN_TYPES.COMMERCE_EXT_LISTING
  ) {
    return obj.data ? internalResolve(obj.data, childCtx) : null;
  }

  // Multivariate flags
  if (
    resolveType === WELL_KNOWN_TYPES.MULTIVARIATE ||
    resolveType === WELL_KNOWN_TYPES.MULTIVARIATE_SECTION
  ) {
    const variants = obj.variants as Array<{ value: unknown; rule?: unknown }> | undefined;
    // No variant matched (incl. a single `never`-gated variant, i.e. a hidden
    // item) → resolve to `undefined`, the "not present" sentinel the array
    // branch filters out, rather than `null`, which would survive as a hole.
    if (!variants || variants.length === 0) return undefined;

    for (const variant of variants) {
      const rule = variant.rule as Record<string, unknown> | undefined;
      if (evaluateVariantRule(rule, rctx.matcherCtx)) {
        return internalResolve(variant.value, childCtx);
      }
    }
    return undefined;
  }

  // Commerce loaders
  const commerceLoader = getCommerceLoader(resolveType);
  if (commerceLoader) {
    if (untrustedResolveStorage.getStore() && isServerOnlyResolveType(resolveType)) {
      throw new Error(`"${resolveType}" is server-only and cannot be resolved from request input`);
    }
    const { __resolveType: _, ...loaderProps } = obj;
    const resolvedProps = await resolveProps(loaderProps, childCtx);

    if (rctx.matcherCtx.path) {
      resolvedProps.__pagePath = rctx.matcherCtx.path;
    }
    if (rctx.matcherCtx.url) {
      // Strip tracking params before anything here reaches props.
      //
      // The comment this replaces claimed the enrichment was "safe re: cache
      // fragmentation" because commerce loaders run without a framework-level
      // cache. That was wrong — `getCommerceLoader()` returns the
      // `createCachedLoader`-wrapped functions, whose default keyFn hashes
      // exactly these props — so a `?utm_source`/`gclid`/`srsltid` minted a
      // fresh cache entry and made every paid-traffic landing a permanent cold
      // miss. Measured on a production storefront: 0.2–1.5% hit rate on the
      // default keyFn vs 73.5% on a loader that hand-rolled a key excluding it.
      //
      // Stripping here rather than in the keyFn covers `__pageUrl` and the
      // param spread below in one place, and matches how the edge cache key is
      // already normalized in workerEntry. No loader reads tracking params.
      //
      // Deliberately does NOT drop `__pageUrl`/`__pagePath` themselves: on a
      // PDP the path IS the product identity (the CMS block leaves `slug`
      // null) and on a PLP the query carries the facets. Dropping them would
      // merge distinct results onto one entry and serve wrong content.
      const pageUrl = stripTrackingParams(rctx.matcherCtx.url);
      resolvedProps.__pageUrl = pageUrl;
      // Auto-inject URL search params as top-level props so loaders that
      // expect `props.skuId` / `props.q` / `props.page` (the apps-start
      // canonical shape) get them populated on direct entry (Google
      // Shopping deep links, paid ads, email campaigns). Existing values
      // from the CMS block win — URL params are a fallback, not an
      // override.
      if (URL.canParse(pageUrl)) {
        const url = new URL(pageUrl);
        for (const [k, v] of url.searchParams.entries()) {
          if (resolvedProps[k] !== undefined) continue;
          // `page` is skipped on purpose (#391): loaders that read `page`
          // from `__pageUrl` themselves (e.g. VTEX's PLP loader) apply their
          // own 1-indexed-URL -> 0-indexed-internal conversion. Auto-injecting
          // the raw 1-indexed URL string here as `props.page` bypasses that
          // conversion and produces an off-by-one, on top of arriving as an
          // un-coerced string. Numeric conventional names get coerced so a
          // loader declaring `count?: number` doesn't receive a raw string.
          if (k === "page") continue;
          if ((k === "count" || k === "pageOffset") && Number.isFinite(Number(v))) {
            resolvedProps[k] = Number(v);
            continue;
          }
          resolvedProps[k] = v;
        }
      } else {
        // Loud warning instead of silent swallow: matcherCtx.url should
        // always be a fully-qualified URL (set from `getRequestUrl()` in
        // cmsRoute.ts). If we see a malformed value here, something
        // upstream is wrong — surface it so the caller can fix it.
        console.warn(
          `[CMS] malformed matcherCtx.url for "${resolveType}"; ` +
            `skipping query-param injection: ${pageUrl}`,
        );
      }
    }

    try {
      return await commerceLoader(resolvedProps);
    } catch (error) {
      onResolveError(error, resolveType, "Commerce loader");
      // Commerce loaders (VTEX product/PLP/PDP data) are the primary source of
      // page-body data — this is exactly the layer that fails during a VTEX
      // outage. Flag the page degraded so the edge won't cache the empty
      // result as a healthy 200 (see X-Deco-Degraded in cmsRoute/workerEntry).
      markSectionDegraded(resolveType);
      return null;
    }
  }

  // Preview handler — admin sends { __resolveType: "preview", block: "BlockName", ...props }
  // to preview a named block. Redirect resolution to the named block.
  if (resolveType === "preview") {
    const blockName = obj.block as string | undefined;
    if (!blockName) return null;
    const { __resolveType: _, block: _b, ...overrideProps } = obj;
    return internalResolve({ __resolveType: blockName, ...overrideProps }, childCtx);
  }

  // Named block reference (memoized)
  const blocks = loadBlocks();
  if (blocks[resolveType]) {
    const memoKey = JSON.stringify(obj);
    if (rctx.memo.has(memoKey)) {
      return rctx.memo.get(memoKey);
    }

    const referencedBlock = blocks[resolveType] as Record<string, unknown>;
    const { __resolveType: _rt, ...restOverrides } = obj;
    const resultPromise = internalResolve({ ...referencedBlock, ...restOverrides }, childCtx);
    rctx.memo.set(memoKey, resultPromise);

    const result = await resultPromise;
    rctx.memo.set(memoKey, result);
    return result;
  }

  // Dangling reference — unresolvable __resolveType
  if (resolveType.includes("/loaders/") || resolveType.includes("/actions/")) {
    return onDanglingReference(resolveType);
  }

  // Unknown type — resolve props but preserve __resolveType (it's a section)
  const { __resolveType: _, ...rest } = obj;

  // onBeforeResolveProps: let sections transform raw props before resolution.
  // This runs with unresolved props (containing __resolveType refs) so sections
  // can extract metadata that would be lost after resolution (e.g., collection IDs).
  const propsToResolve = await applyOnBeforeResolveProps(resolveType, rest);

  const resolvedRest = await resolveProps(propsToResolve, childCtx);
  return { __resolveType: resolveType, ...resolvedRest };
}

// ---------------------------------------------------------------------------
// Nested section normalization
// ---------------------------------------------------------------------------

/**
 * Recursively walks resolved props and converts nested sections
 * from `{ __resolveType: "site/sections/...", ...props }` to
 * `{ component: "site/sections/...", props: {...} }`.
 *
 * This preserves the same `{ Component, props }` shape used by deco-cx/deco (Fresh)
 * so that section code can be ported without API changes. In TanStack, `Component`
 * is the registry key string (not a function ref), and the renderer does the lookup.
 */
function normalizeNestedSections(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;

  if (Array.isArray(value)) {
    return value.map(normalizeNestedSections);
  }

  const obj = value as Record<string, unknown>;
  const rt = obj.__resolveType as string | undefined;

  if (rt && getSection(rt)) {
    const { __resolveType: _, ...rest } = obj;
    const normalizedProps: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rest)) {
      normalizedProps[k] = normalizeNestedSections(v);
    }
    return { Component: rt, props: normalizedProps };
  }

  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    result[k] = normalizeNestedSections(v);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Resolve a value by recursively processing __resolveType references.
 * Supports memoization, commerce loaders, matchers, and flags.
 */
export async function resolveValue(
  value: unknown,
  routeParams?: Record<string, string>,
  matcherCtx?: MatcherContext,
  options?: { select?: string[] },
): Promise<unknown> {
  const rctx: ResolveContext = {
    routeParams,
    matcherCtx: matcherCtx ?? {},
    memo: new Map(),
    depth: 0,
  };
  const result = await internalResolve(value, rctx);
  return options?.select ? applySelect(result, options.select) : result;
}

// ---------------------------------------------------------------------------
// Layout section CMS-resolve cache
// Caches the fully-resolved CMS output for layout sections so that
// commerce loaders (intelligent-search, cross-selling, etc.) inside
// Header/Footer blocks aren't re-executed on every page navigation.
// ---------------------------------------------------------------------------

const RESOLVE_CACHE_TTL = 5 * 60_000;

interface ResolvedSectionsCache {
  sections: ResolvedSection[];
  expiresAt: number;
}

const resolvedLayoutCache = createCacheStore<ResolvedSectionsCache>("resolved-layouts");
const resolvedLayoutInflight = new Map<string, Promise<ResolvedSection[]>>();

/**
 * Single-flight for resolved layouts (Header/Footer — every page joins it).
 * A slot whose owner request was cancelled never settles (its I/O and its
 * `withInflightTimeout` timer die with that request), so joiners are bounded
 * by their own timer (`joinInflight`), the owner's work is kept alive with
 * `waitUntil` (`cacheBackground`) and the slot is released by identity.
 */
function sharedResolvedLayout(
  cacheKey: string,
  run: () => Promise<ResolvedSection[]>,
): Promise<ResolvedSection[]> {
  const inflight = resolvedLayoutInflight.get(cacheKey);
  if (inflight) {
    return joinInflight(
      inflight,
      () => {
        if (resolvedLayoutInflight.get(cacheKey) === inflight)
          resolvedLayoutInflight.delete(cacheKey);
        // A newer flight may have filled the cache while this one stalled.
        return getCachedResolvedLayout(cacheKey).then(
          (cached) => cached ?? sharedResolvedLayout(cacheKey, run),
        );
      },
      undefined,
      `resolvedLayout ${cacheKey}`,
    );
  }
  // Matchers inside the layout are evaluated during `run()`; a date matcher's
  // answer is only good until the next boundary after this instant.
  const startedAt = Date.now();
  const p: Promise<ResolvedSection[]> = withInflightTimeout(
    run().then((results) => {
      setCachedResolvedLayout(cacheKey, results, startedAt);
      return results;
    }),
    `resolvedLayout ${cacheKey}`,
  ).finally(() => {
    if (resolvedLayoutInflight.get(cacheKey) === p) resolvedLayoutInflight.delete(cacheKey);
  });
  cacheBackground(p);
  resolvedLayoutInflight.set(cacheKey, p);
  return p;
}

/**
 * Cache key for a resolved layout block, segmented by DEVICE.
 *
 * The key used to be the component path alone, and that made the cache unusable
 * for any site whose Header/Footer takes a per-request device prop: the first
 * visitor's variant was served to everyone for the whole TTL (mobile header on
 * desktop and vice-versa). The only escape was to leave those sections out of
 * `registerLayoutSections` entirely — which is what a real store did, and it
 * then re-resolved Header and Footer on every single page and navigation.
 *
 * Device is the right default axis because it is the one thing the framework
 * itself injects into every section (`sectionLoaderContext` → `detectDevice`),
 * so a layout section can depend on it WITHOUT the site opting into anything.
 * A layout that does not vary by device just gets up to 3 identical entries —
 * a bounded, negligible cost against silently serving the wrong markup.
 *
 * Anything else a layout varies on (region, sales channel, locale) is
 * site-specific and NOT covered here: those sections should stay out of
 * `registerLayoutSections` until there is a demonstrated need for a `vary`
 * hook. Adding axes nobody asked for only shrinks the hit rate.
 *
 * Exported for unit testing.
 */
export function layoutCacheKey(blockKey: string, matcherCtx?: MatcherContext): string {
  return `${blockKey}::${detectDevice(matcherCtx?.userAgent ?? "")}`;
}

async function getCachedResolvedLayout(blockKey: string): Promise<ResolvedSection[] | null> {
  const entry = await resolvedLayoutCache.read(blockKey);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    resolvedLayoutCache.delete(blockKey);
    return null;
  }
  return entry.sections;
}

function setCachedResolvedLayout(
  blockKey: string,
  sections: ResolvedSection[],
  resolvedAt: number,
): void {
  // Dies right after the next date-matcher boundary, so a layout holding a
  // scheduled variant (a Header menu, a tip bar) flips on time instead of up
  // to RESOLVE_CACHE_TTL late. A resolution that straddled a boundary gets an
  // `expiresAt` in the past and is not stored.
  const expiresAt = capAtNextDateBoundary(Date.now() + RESOLVE_CACHE_TTL, resolvedAt);
  resolvedLayoutCache.set(blockKey, { sections, expiresAt }, expiresAt);
}

/**
 * Resolves a raw section block to ResolvedSection[].
 * Used for both layout and non-layout sections.
 */
async function resolveRawSection(
  section: unknown,
  rctx: ResolveContext,
): Promise<ResolvedSection[]> {
  const resolved = await internalResolve(section, rctx);
  if (!resolved || typeof resolved !== "object") return [];

  const items = Array.isArray(resolved) ? resolved : [resolved];
  const results: ResolvedSection[] = [];

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    if (!obj.__resolveType) continue;

    const resolveType = obj.__resolveType as string;
    const sectionLoader = getSection(resolveType);
    if (!sectionLoader) {
      console.warn(`[CMS] No component registered for: ${resolveType}`);
      continue;
    }

    const { __resolveType: _, ...rawProps } = obj;
    const props = normalizeNestedSections(rawProps) as Record<string, unknown>;
    results.push({
      component: resolveType,
      props,
      key: resolveType,
    });
  }

  return results;
}

// ---------------------------------------------------------------------------
// Page-level SEO block resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the page-level `seo` field from the CMS page JSON.
 *
 * The CMS stores SEO config in `page.seo` as a separate field from
 * `page.sections`. This field is typically a SeoV2.tsx block (homepage)
 * or a site SEO section like SEOPDP.tsx wrapped in Lazy (PDP).
 *
 * This function always resolves eagerly — SEO metadata must never be
 * deferred because search engine crawlers need it in the initial HTML.
 * Lazy/Deferred wrappers are unwrapped, block references are followed,
 * and commerce loader refs (e.g. PDP jsonLD) are resolved.
 *
 * Returns a ResolvedSection with the final component key and resolved props,
 * or null if the seo field is absent/unresolvable.
 */
export async function resolvePageSeoBlock(
  seoBlock: Record<string, unknown> | undefined,
  rctx: ResolveContext,
  opts?: {
    /**
     * Treat the section's `ignoreStructuredData` toggle as a fetch-skip for
     * humans (the `page.seo` behaviour below). Off for a SEO section found in
     * `page.sections`: on Deco for Fresh the toggle only decides whether the
     * JSON-LD is emitted — `deriveCommerceSeoFromJsonLD` honours it there —
     * while canonical, image and robots still come from the resolved data,
     * and the loader behind `jsonLD` is the body's own, memoized per request.
     * The site-wide `botAwareSeo` flag applies either way.
     */
    toggleSkipsFetch?: boolean;
  },
): Promise<ResolvedSection | null> {
  if (!seoBlock || typeof seoBlock !== "object") return null;
  const toggleSkipsFetch = opts?.toggleSkipsFetch ?? true;

  // Bot-aware SEO: crawlers get the SEO block fully resolved (e.g. a
  // ProductListingPage for JSON-LD ItemList) — that content exists for indexing;
  // humans get only the lightweight metadata, with SEO props backed by a commerce
  // loader skipped (see `stripCommerceLoaderProps`) so SSR doesn't block on the
  // heavy upstream call and the bulky payload never reaches the human HTML.
  //
  // The skip is driven per-section by the editor's `ignoreStructuredData` toggle
  // (the primary, client-facing lever — see `sectionIgnoresStructuredData`), OR
  // site-wide by the legacy `setAsyncRenderingConfig({ botAwareSeo: true })`
  // shortcut. When neither is set, resolve fully for EVERYONE (the previous
  // default) so sites without a lightweight title fallback are not regressed to
  // a generic `<title>`. The final decision is made at the terminal section
  // below, where the section's raw props are known.
  const isEagerReq = isEagerRequest(rctx.matcherCtx);
  const globalBotAware = getAsyncConfig()?.botAwareSeo ?? false;

  const blocks = loadBlocks();
  let current = seoBlock;

  for (let depth = 0; depth < 10; depth++) {
    const rt = current.__resolveType as string | undefined;
    if (!rt) return null;

    // Lazy wrapper — always unwrap for SEO (never defer)
    if (rt === "website/sections/Rendering/Lazy.tsx") {
      const inner = current.section;
      if (!inner || typeof inner !== "object") return null;
      current = inner as Record<string, unknown>;
      continue;
    }

    // Deferred wrapper — unwrap
    if (rt === "website/sections/Rendering/Deferred.tsx") {
      const inner = current.sections;
      if (!inner || typeof inner !== "object") return null;
      if (Array.isArray(inner) && inner.length === 1 && inner[0] && typeof inner[0] === "object") {
        current = inner[0] as Record<string, unknown>;
        continue;
      }
      return null;
    }

    // Multivariate flag — evaluate matcher and follow matched variant
    if (rt === "website/flags/multivariate.ts" || rt === "website/flags/multivariate/section.ts") {
      const variants = current.variants as Array<{ value: unknown; rule?: unknown }> | undefined;
      if (!variants?.length) return null;
      let matched: unknown = null;
      for (const variant of variants) {
        const rule = variant.rule as Record<string, unknown> | undefined;
        if (evaluateVariantRule(rule, rctx.matcherCtx)) {
          matched = variant.value;
          break;
        }
      }
      if (!matched || typeof matched !== "object") return null;
      current = matched as Record<string, unknown>;
      continue;
    }

    // Named block reference — follow the chain
    const block = blocks[rt] as Record<string, unknown> | undefined;
    if (block) {
      const { __resolveType: _, ...overrides } = current;
      current = { ...block, ...overrides };
      continue;
    }

    // Terminal section (site section or framework SEO type).
    // Resolve all nested prop __resolveType refs (commerce loaders, etc.).
    const { __resolveType: _, ...rawProps } = current;
    // For humans, drop SEO props whose value resolves to a commerce loader
    // (e.g. `jsonLD: { __resolveType: "PLP Loader" }`). This avoids the heavy
    // SSR fetch and keeps the product payload out of the human HTML. Bots keep
    // the full props so JSON-LD/rich metadata is still emitted for indexing.
    // Skip only when the editor turned on `ignoreStructuredData` for this
    // section, or the site-wide `botAwareSeo` shortcut is enabled.
    const skipCommerceForHuman =
      !isEagerReq &&
      (globalBotAware || (toggleSkipsFetch && sectionIgnoresStructuredData(rawProps)));
    const propsToResolve = skipCommerceForHuman ? stripCommerceLoaderProps(rawProps) : rawProps;
    try {
      const resolvedProps = await resolveProps(propsToResolve, rctx);
      return {
        component: rt,
        props: resolvedProps as Record<string, unknown>,
        key: `seo:${rt}`,
      };
    } catch (e) {
      onResolveError(e, rt, "Page SEO resolution");
      return null;
    }
  }

  return null;
}

/**
 * Does resolving `value` invoke a commerce loader (a heavy upstream data
 * fetch)? Walks named block references, Lazy/Deferred wrappers, commerce
 * extension wrappers, and multivariate flags to find a terminal
 * `__resolveType` registered in `commerceLoaders`.
 *
 * Used to keep commerce-backed SEO props (product listings/details for
 * JSON-LD) out of the human SSR path while preserving them for bots.
 */
function resolvesToCommerceLoader(value: unknown, depth = 0): boolean {
  if (depth > 10 || !value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  const rt = obj.__resolveType as string | undefined;
  if (!rt) return false;

  if (getCommerceLoader(rt)) return true;

  if (rt === WELL_KNOWN_TYPES.LAZY) return resolvesToCommerceLoader(obj.section, depth + 1);
  if (rt === WELL_KNOWN_TYPES.DEFERRED) {
    const inner = obj.sections;
    const one = Array.isArray(inner) ? inner[0] : inner;
    return resolvesToCommerceLoader(one, depth + 1);
  }
  if (
    rt === WELL_KNOWN_TYPES.COMMERCE_EXT_DETAILS ||
    rt === WELL_KNOWN_TYPES.COMMERCE_EXT_LISTING
  ) {
    // Extension wrappers carry their inner loader in `data`; they're commerce
    // by definition, but guard the recursion for clarity.
    return obj.data ? resolvesToCommerceLoader(obj.data, depth + 1) : true;
  }
  if (rt === WELL_KNOWN_TYPES.MULTIVARIATE || rt === WELL_KNOWN_TYPES.MULTIVARIATE_SECTION) {
    const variants = obj.variants as Array<{ value?: unknown }> | undefined;
    return Array.isArray(variants)
      ? variants.some((v) => resolvesToCommerceLoader(v?.value, depth + 1))
      : false;
  }

  // Named block reference — follow one level of the chain.
  const block = loadBlocks()[rt] as Record<string, unknown> | undefined;
  if (block) return resolvesToCommerceLoader(block, depth + 1);

  return false;
}

/**
 * True when a commerce SEO section's props carry the editor's "Ignore Structured
 * Data" toggle. This is the primary, client-facing lever for bot-aware SEO: with
 * it on, humans receive no JSON-LD (and, on the page's SEO block, skip the heavy
 * commerce fetch) while crawlers still get the full structured data.
 *
 * Two shapes, mirroring the Studio schema: top-level `ignoreStructuredData` on
 * the PDP section, and nested under `configJsonLD` on the PLP section. Shared by
 * the fetch-skip path (`resolvePageSeoBlock`, pre-resolution) and the
 * output-strip path (`deriveCommerceSeoFromJsonLD`, post-resolution) so the two
 * decisions can never read the toggle differently.
 */
function sectionIgnoresStructuredData(props: Record<string, unknown>): boolean {
  if (props.ignoreStructuredData === true) return true;
  const configJsonLD = props.configJsonLD as { ignoreStructuredData?: boolean } | undefined;
  return configJsonLD?.ignoreStructuredData === true;
}

type StructuredDataControl = "always include" | "disable for users" | "disable for all";

/**
 * When the section's structured data is emitted, as deco-cx
 * `commerce/utils/structuredData.ts` reads it: `structuredDataControl` (top
 * level on the PDP section, under `configJsonLD` on the PLP one) wins, and
 * the deprecated `ignoreStructuredData` toggle means "disable for users".
 */
function structuredDataMode(props: Record<string, unknown>): StructuredDataControl {
  const configJsonLD = props.configJsonLD as { structuredDataControl?: unknown } | undefined;
  const control = props.structuredDataControl ?? configJsonLD?.structuredDataControl;
  if (
    control === "always include" ||
    control === "disable for users" ||
    control === "disable for all"
  ) {
    return control;
  }
  return sectionIgnoresStructuredData(props) ? "disable for users" : "always include";
}

/**
 * VTEX image-server resize, by rewriting the `/arquivos/ids/<id>-<w>-<h>`
 * segment — the same rewrite as deco-cx `website/components/Image.tsx`
 * (`optimizeVTEX`) and `hooks/Image.tsx` here. Returns the source untouched
 * when it is not such a URL.
 */
function optimizeVtexImage(originalSrc: string, width: number, height: number): string {
  try {
    const src = new URL(originalSrc);
    const [slash, arquivos, ids, rawId, ...rest] = src.pathname.split("/");
    if (arquivos !== "arquivos" || ids !== "ids" || !rawId) return originalSrc;
    const [trueId] = rawId.split("-");
    src.pathname = [slash, arquivos, ids, `${trueId}-${width}-${height}`, ...rest].join("/");
    return src.href;
  } catch {
    return originalSrc;
  }
}

/**
 * Return a copy of `rawProps` with every top-level field that resolves to a
 * commerce loader removed. Applied to page SEO props for human (non-bot)
 * requests so the heavy commerce fetch is skipped and its payload is never
 * serialized into the HTML. Lightweight literal props (title, description,
 * canonical, …) are preserved.
 */
function stripCommerceLoaderProps(rawProps: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawProps)) {
    if (resolvesToCommerceLoader(v)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Check if a raw CMS section block will produce a layout section.
 * Walks the block reference chain (up to 5 levels) to find the final
 * section component key. Returns the top-level block name for caching.
 *
 * Example: {"__resolveType": "Header - 01"} -> block has
 * __resolveType "site/sections/Header/Header.tsx" -> that's a layout section
 * -> returns "Header - 01" as the cache key.
 */
function isRawSectionLayout(section: unknown): string | null {
  if (!section || typeof section !== "object") return null;
  const obj = section as Record<string, unknown>;
  const topLevelRt = obj.__resolveType as string | undefined;
  if (!topLevelRt) return null;

  if (isLayoutSection(topLevelRt)) return topLevelRt;

  const blocks = loadBlocks();
  let currentRt: string | undefined = topLevelRt;
  for (let i = 0; i < 5; i++) {
    const block = blocks[currentRt] as Record<string, unknown> | undefined;
    if (!block) break;
    currentRt = block.__resolveType as string | undefined;
    if (!currentRt) break;
    if (isLayoutSection(currentRt)) return topLevelRt;
  }

  return null;
}

/**
 * Resolve the final section component key by walking block references,
 * unwrapping Lazy/Deferred wrappers, and evaluating multivariate flags.
 * Returns null if not determinable.
 */
function resolveFinalSectionKey(section: unknown, matcherCtx?: MatcherContext): string | null {
  if (!section || typeof section !== "object") return null;

  const blocks = loadBlocks();
  let current = section as Record<string, unknown>;

  for (let depth = 0; depth < 10; depth++) {
    const rt = current.__resolveType as string | undefined;
    if (!rt) return null;

    // Lazy wrapper — unwrap single inner section
    if (rt === WELL_KNOWN_TYPES.LAZY) {
      const inner = current.section;
      if (!inner || typeof inner !== "object") return null;
      current = inner as Record<string, unknown>;
      continue;
    }

    // Deferred wrapper (legacy) — unwrap first inner section if deterministic
    if (rt === "website/sections/Rendering/Deferred.tsx") {
      const inner = current.sections;
      if (!inner || typeof inner !== "object") return null;
      if (Array.isArray(inner)) {
        if (inner.length === 1 && inner[0] && typeof inner[0] === "object") {
          current = inner[0] as Record<string, unknown>;
          continue;
        }
        return null;
      }
      // sections is an object (e.g. a flag) — follow it
      current = inner as Record<string, unknown>;
      continue;
    }

    if (rt === WELL_KNOWN_TYPES.MULTIVARIATE || rt === WELL_KNOWN_TYPES.MULTIVARIATE_SECTION) {
      const variants = current.variants as Array<{ value: unknown; rule?: unknown }> | undefined;
      if (!variants?.length) return null;

      let matched: unknown = null;
      for (const variant of variants) {
        const rule = variant.rule as Record<string, unknown> | undefined;
        if (evaluateVariantRule(rule, matcherCtx ?? {})) {
          matched = variant.value;
          break;
        }
      }
      if (!matched || typeof matched !== "object") return null;
      current = matched as Record<string, unknown>;
      continue;
    }

    if (getSection(rt)) return rt;

    const block = blocks[rt] as Record<string, unknown> | undefined;
    if (block) {
      const { __resolveType: _, ...overrides } = current;
      current = { ...block, ...overrides };
      continue;
    }

    return rt;
  }

  return null;
}

/**
 * Walk the full wrapper chain (block refs, multivariate flags, Lazy, Deferred)
 * and return true if a deferral wrapper (Lazy.tsx or Deferred.tsx) is found
 * at any level. This is used by shouldDeferSection to determine if the CMS
 * editor intended this section to be deferred.
 *
 * A `Lazy` wrapper carrying `loading: "eager"` is NOT a deferral: on Deco for
 * Fresh that prop short-circuits the wrapper's own loader, which awaits the
 * inner section and renders it inline, with no FallbackWrapper —
 * `website/sections/Rendering/Lazy.tsx`:
 *
 * ```ts
 * const shouldRender = loading === "eager" || shouldForceRender({ … });
 * if (shouldRender) return { loading: "eager", section: await section() };
 * ```
 *
 * Decofiles migrated from Fresh carry that prop (a named `Footer` block whose
 * root is `Lazy.tsx` + `loading: "eager"` is the common shape), so ignoring it
 * turns a section prod server-renders into a skeleton that only materializes
 * client-side. Honouring it keeps the wrapper's meaning identical on both
 * runtimes.
 */
function isCmsDeferralWrapped(section: unknown, matcherCtx?: MatcherContext): boolean {
  if (!section || typeof section !== "object") return false;

  const blocks = loadBlocks();
  let current = section as Record<string, unknown>;

  for (let depth = 0; depth < 10; depth++) {
    const rt = current.__resolveType as string | undefined;
    if (!rt) return false;

    if (rt === WELL_KNOWN_TYPES.LAZY || rt === WELL_KNOWN_TYPES.DEFERRED) {
      // `loading: "eager"` cancels the deferral at this level. Keep walking
      // inward so a nested wrapper further down still counts, which is what
      // Fresh does when it awaits the inner section.
      if (current.loading === "eager") {
        const inner = current.section ?? current.sections;
        if (!inner || typeof inner !== "object" || Array.isArray(inner)) return false;
        current = inner as Record<string, unknown>;
        continue;
      }
      return true;
    }

    // Walk through multivariate flags to check the matched variant
    if (rt === WELL_KNOWN_TYPES.MULTIVARIATE || rt === WELL_KNOWN_TYPES.MULTIVARIATE_SECTION) {
      const variants = current.variants as Array<{ value: unknown; rule?: unknown }> | undefined;
      if (!variants?.length) return false;

      let matched: unknown = null;
      for (const variant of variants) {
        const rule = variant.rule as Record<string, unknown> | undefined;
        if (evaluateVariantRule(rule, matcherCtx ?? {})) {
          matched = variant.value;
          break;
        }
      }
      if (!matched || typeof matched !== "object") return false;
      current = matched as Record<string, unknown>;
      continue;
    }

    // Named block reference — follow the chain
    const block = blocks[rt] as Record<string, unknown> | undefined;
    if (block) {
      const { __resolveType: _, ...overrides } = current;
      current = { ...block, ...overrides, __resolveType: block.__resolveType as string };
      continue;
    }

    return false;
  }

  return false;
}

/**
 * Decide whether a section is deferred (rendered client-side on scroll) or
 * rendered eagerly (SSR).
 *
 * The admin is the source of truth: a section the editor marked async ⚡
 * (wrapped in CMS `Lazy.tsx`/`Deferred.tsx`) is ALWAYS deferred, and a section
 * the editor left unmarked is ALWAYS eager — independent of its position on the
 * page and of any `export const eager`/`neverDefer`/`alwaysEager` flag in the
 * section code. The admin ⚡ check runs first and overrides every code flag.
 *
 * The position threshold and code-level eager flags are an explicit per-site
 * opt-in: they only take effect when a site sets a finite `foldThreshold`
 * (default {@link DEFAULT_FOLD_THRESHOLD} = `Infinity`, i.e. disabled), and even
 * then they can only force a NON-⚡ section eager — they never override the
 * editor's ⚡ choice.
 *
 * Because deferral now applies to client (SPA) navigations too, a ⚡ section is
 * resolved on a SECOND server hop (`loadDeferredSection`) in both cases. That
 * hop rebuilds MatcherContext from the real request, but it cannot reconstruct
 * "which branch of the page renders at all" — so a *gate* section (one whose
 * loader picks between `children`/`fallback`, e.g. a combined PDP/PLP route)
 * must be left un-⚡ in the admin. There is deliberately no code-level override
 * for this: `neverDefer`/`alwaysEager` sit below the admin check and cannot win
 * against an explicit editorial ⚡ (see decocms/blocks#277).
 *
 * Exported for unit testing.
 */
export function shouldDeferSection(
  section: unknown,
  flatIndex: number,
  cfg: AsyncRenderingConfig,
  isBotReq: boolean,
  matcherCtx?: MatcherContext,
): boolean {
  // Crawlers always get the full page server-rendered — deferral would hide
  // content from indexing. This is an SEO guarantee, not a code override of
  // editorial intent: it makes ⚡ content MORE visible to bots.
  if (isBotReq) return false;

  if (!section || typeof section !== "object") return false;
  const obj = section as Record<string, unknown>;
  const rt = obj.__resolveType as string | undefined;
  if (!rt) return false;

  const finalKey = resolveFinalSectionKey(section, matcherCtx);
  if (!finalKey) return false;

  // ── PER-SECTION FORCE-DEFER (`export const deferred = true`) ───────────────
  // Explicit code-level opt-in to defer one section regardless of the global
  // `respectCmsLazy` config — lets a site async-render a single heavy section
  // without a site-wide skeleton sweep. Bots already returned eager above.
  if (isAlwaysDeferSection(finalKey)) return true;

  // ── ADMIN IS THE SOURCE OF TRUTH ──────────────────────────────────────────
  // If the editor marked the section ⚡ (wrapped in CMS Lazy/Deferred at any
  // nesting level, including multivariate flags), it is deferred —
  // unconditionally, overriding every code-level flag below. This is the only
  // thing that drives deferral in the default configuration.
  if (cfg.respectCmsLazy && isCmsDeferralWrapped(section, matcherCtx)) return true;

  // ── Everything below is OPT-IN ONLY ───────────────────────────────────────
  // These checks never override the admin (handled above). They are inert with
  // the default `foldThreshold = Infinity` and only matter when a site
  // explicitly opts into a finite threshold — where they protect specific
  // NON-⚡ sections from position-based deferral.

  // Layout sections (Header, Footer, Theme) are shared across pages and their
  // resolved output is cached; deferring them would flash a skeleton on every
  // navigation.
  if (isLayoutSection(finalKey)) return false;

  // `export const neverDefer = true` — keep eager regardless of threshold.
  if (isNeverDeferSection(finalKey)) return false;

  // `export const eager = true` / alwaysEager — keep eager within the fold.
  if (flatIndex < cfg.foldThreshold) {
    if (isEagerSection(finalKey)) return false;
    if (cfg.alwaysEager.has(finalKey)) return false;
  }

  // Position-based fallback — disabled by default (foldThreshold = Infinity).
  if (flatIndex >= cfg.foldThreshold) return true;

  return false;
}

/**
 * Follow the block reference chain to find the final section component
 * and collect the CMS props WITHOUT running commerce loaders.
 * Resolves named block references, Lazy/Deferred wrappers, and multivariate flags.
 *
 * For Deferred.tsx with a single inner section, the inner section is returned.
 * For Deferred.tsx with multiple inner sections, returns null (falls back to eager).
 */
function resolveSectionShallow(
  section: unknown,
  matcherCtx?: MatcherContext,
): DeferredSection | null {
  if (!section || typeof section !== "object") return null;

  const blocks = loadBlocks();
  let current = section as Record<string, unknown>;
  const MAX_DEPTH = 10;

  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const rt = current.__resolveType as string | undefined;
    if (!rt) return null;

    if (SKIP_RESOLVE_TYPES.has(rt)) return null;

    // Lazy wrapper — unwrap to the inner section
    if (rt === WELL_KNOWN_TYPES.LAZY) {
      const inner = current.section;
      if (!inner || typeof inner !== "object") return null;
      current = inner as Record<string, unknown>;
      continue;
    }

    // Deferred wrapper (legacy) — unwrap if it contains a single section
    if (rt === "website/sections/Rendering/Deferred.tsx") {
      const inner = current.sections;
      if (!inner || typeof inner !== "object") return null;
      if (Array.isArray(inner)) {
        if (inner.length === 1 && inner[0] && typeof inner[0] === "object") {
          current = inner[0] as Record<string, unknown>;
          continue;
        }
        // Multiple inner sections can't be represented as a single DeferredSection
        return null;
      }
      // sections is an object (e.g. a flag) — follow it
      current = inner as Record<string, unknown>;
      continue;
    }

    // Multivariate flags — evaluate matchers and continue with matched variant
    if (rt === WELL_KNOWN_TYPES.MULTIVARIATE || rt === WELL_KNOWN_TYPES.MULTIVARIATE_SECTION) {
      const variants = current.variants as Array<{ value: unknown; rule?: unknown }> | undefined;
      if (!variants?.length) return null;

      let matched: unknown = null;
      for (const variant of variants) {
        const rule = variant.rule as Record<string, unknown> | undefined;
        if (evaluateVariantRule(rule, matcherCtx ?? {})) {
          matched = variant.value;
          break;
        }
      }
      if (!matched || typeof matched !== "object") return null;
      current = matched as Record<string, unknown>;
      continue;
    }

    // Check if this is a registered section — we found it
    if (getSection(rt)) {
      const { __resolveType: _, ...rawProps } = current;
      return {
        component: rt,
        key: rt,
        index: -1,
        propsHash: djb2Hex(JSON.stringify(rawProps)),
        rawProps: rawProps as Record<string, unknown>,
      };
    }

    // Named block reference — follow the chain
    const block = blocks[rt] as Record<string, unknown> | undefined;
    if (block) {
      const { __resolveType: _rtOuter, ...overrides } = current;
      current = { ...block, ...overrides };
      continue;
    }

    return null;
  }

  return null;
}

/**
 * Resolve outer wrappers (flags, block references) around the sections list
 * to get the raw section array without resolving each individual section.
 * This allows the eager/deferred split to happen before section resolution.
 */
export async function resolveSectionsList(
  value: unknown,
  rctx: ResolveContext,
  depth = 0,
): Promise<unknown[]> {
  if (depth > MAX_RESOLVE_DEPTH) return [];
  if (!value || typeof value !== "object") return [];
  if (Array.isArray(value)) return value;

  const obj = value as Record<string, unknown>;
  const rt = obj.__resolveType as string | undefined;

  // Page-level variant wrapper without __resolveType
  // (CMS admin wraps ALL sections in a variant object with { variants: [...] })
  if (!rt && Array.isArray(obj.variants)) {
    const variants = obj.variants as Array<{ value: unknown; rule?: unknown }>;
    for (const variant of variants) {
      const rule = variant.rule as Record<string, unknown> | undefined;
      if (evaluateVariantRule(rule, rctx.matcherCtx)) {
        return resolveSectionsList(variant.value, rctx, depth + 1);
      }
    }
    return [];
  }

  if (!rt) return [];

  // Multivariate flags — evaluate matchers and recurse into matched variant
  if (rt === WELL_KNOWN_TYPES.MULTIVARIATE || rt === WELL_KNOWN_TYPES.MULTIVARIATE_SECTION) {
    const variants = obj.variants as Array<{ value: unknown; rule?: unknown }> | undefined;
    if (!variants?.length) return [];
    for (const variant of variants) {
      const rule = variant.rule as Record<string, unknown> | undefined;
      if (evaluateVariantRule(rule, rctx.matcherCtx)) {
        return resolveSectionsList(variant.value, rctx, depth + 1);
      }
    }
    return [];
  }

  // Named block reference — follow the chain
  const blocks = loadBlocks();
  if (blocks[rt]) {
    const referencedBlock = blocks[rt] as Record<string, unknown>;
    const { __resolveType: _rtOuter, ...restOverrides } = obj;
    return resolveSectionsList({ ...referencedBlock, ...restOverrides }, rctx, depth + 1);
  }

  // Resolved — unwrap
  if (rt === "resolved") {
    const data = obj.data;
    if (Array.isArray(data)) return data;
    return [];
  }

  return [];
}

// ---------------------------------------------------------------------------
// Deferred props (`asResolved`)
// ---------------------------------------------------------------------------

/** A prop deferred with `asResolved(value, true)`: call it to resolve. */
export type Deferred<T> = () => Promise<T>;

/**
 * Mark a prop as already-resolved, or defer its resolution to the section.
 *
 * Use it from a section's `onBeforeResolveProps`, which runs on the RAW CMS
 * props before the resolver walks them:
 *
 * ```ts
 * export const onBeforeResolveProps = (props: Props) => ({
 *   ...props,
 *   // The 404 fallback: only the branch that renders it should pay for it.
 *   notFoundSections: asResolved(props.notFoundSections, true),
 * })
 *
 * export const loader = async (props: Props) => {
 *   if (props.page) return { ...props, notFoundSections: [] }
 *   return { ...props, notFoundSections: await resolveDeferred(props.notFoundSections) }
 * }
 * ```
 *
 * - `asResolved(v)` — hand `v` back untouched; the resolver does not walk it.
 * - `asResolved(v, true)` — the section receives a {@link Deferred} thunk and
 *   decides whether to pay for it.
 *
 * A deferred prop that is never called reaches the client as `undefined`: a
 * thunk cannot be serialized. That is deliberate — it is what keeps the unused
 * branch out of the hydration payload too — but it means you must resolve it on
 * the branch that renders it.
 */
export function asResolved<T>(value: T, defer?: boolean): T {
  return {
    __resolveType: "resolved",
    data: value,
    ...(defer ? { deferred: true } : {}),
  } as unknown as T;
}

/** True when a prop came through as a {@link Deferred} thunk. */
export function isDeferred<T>(value: unknown): value is Deferred<T> {
  return typeof value === "function";
}

/**
 * Resolve a possibly-deferred prop.
 *
 * Tolerant of a plain value, so a section reads the same whether the prop was
 * deferred, marked already-resolved, or left alone — and so the admin preview
 * (which does not run `onBeforeResolveProps`) keeps working.
 */
export async function resolveDeferred<T>(value: Deferred<T> | T): Promise<T> {
  return isDeferred<T>(value) ? await value() : (value as T);
}

// ---------------------------------------------------------------------------
// Page-level SEO — extracted from registered SEO sections after resolution
// ---------------------------------------------------------------------------

export interface PageSeo {
  title?: string;
  description?: string;
  canonical?: string;
  image?: string;
  noIndexing?: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  jsonLDs?: Record<string, any>[];
  /** Open Graph type — "website" (default), "product", etc. */
  type?: string;
}

const seoSectionKeys: Set<string> = G.__deco.seoSections ?? (G.__deco.seoSections = new Set());

/**
 * Register section component keys whose resolved props contribute page-level
 * SEO metadata (title, description, canonical, image, jsonLDs, noIndexing).
 *
 * After section loaders run, the framework scans these sections and extracts
 * their SEO fields into `DecoPageResult.seo`, which `cmsRouteConfig` uses
 * to generate `<head>` metadata (meta tags, OG, canonical, robots).
 *
 * JSON-LD structured data stays in the section props for the section
 * component to render as `<script type="application/ld+json">`.
 */
export function registerSeoSections(keys: string[]): void {
  for (const k of keys) seoSectionKeys.add(k);
}

/** Check if a section key is registered as an SEO section. */
export function isSeoSection(key: string): boolean {
  return seoSectionKeys.has(key);
}

/**
 * Canonical URL from a schema.org BreadcrumbList — the `item` of its
 * highest-position entry. Inlined from `@decocms/apps-commerce/utils/canonical`
 * because `blocks` cannot depend on `apps-commerce` (apps-commerce depends on
 * blocks, so the edge would be circular).
 */
function canonicalFromBreadcrumb(breadcrumb: unknown): string | undefined {
  const items = (
    breadcrumb as { itemListElement?: { position: number; item: string }[] } | undefined
  )?.itemListElement;
  if (!Array.isArray(items) || items.length === 0) return undefined;
  return items.reduce((acc, curr) => (acc.position < curr.position ? curr : acc)).item;
}

/**
 * Shallow-prune a PDP `jsonLD` before emitting it as structured data.
 * Clones only when a prune option is set (the common path emits as-is), so a
 * jsonLD shared with a body section is never mutated out from under it.
 */
function pruneCommerceJsonLD(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  jsonLD: Record<string, any>,
  opts: { omitVariants: boolean },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Record<string, any> {
  if (!opts.omitVariants || !jsonLD.product?.isVariantOf?.hasVariant) return jsonLD;
  const clone = structuredClone(jsonLD);
  clone.product.isVariantOf.hasVariant = [];
  return clone;
}

/**
 * schema.org structured data for a listing page: an `ItemList` of
 * position/url/name (what search engines read on category pages) plus the
 * `BreadcrumbList`. Emitting the resolved ProductListingPage itself is not
 * schema.org (no such type, no `@context`) and inlines every product with
 * variants/specs/images — multiple MB per page, in the HTML *and* in the
 * serialized route data, which pushes Workers past their memory limit.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function plpStructuredData(plp: Record<string, any>): Record<string, unknown>[] {
  // Canonical product URL first: `url` is the SKU URL (`/p?skuId=N`), which
  // canonicalises elsewhere. Items without a URL are dropped (Google requires
  // `url` on summary-page items) before numbering, so positions stay contiguous.
  const itemListElement = (plp.products as any[]) // eslint-disable-line @typescript-eslint/no-explicit-any
    .map((p) => ({ url: p.isVariantOf?.url ?? p.url, name: p.isVariantOf?.name ?? p.name }))
    .filter((item) => item.url)
    .map((item, i) => ({ "@type": "ListItem", position: i + 1, ...item }));
  const out: Record<string, unknown>[] = [
    {
      "@context": "https://schema.org",
      "@type": "ItemList",
      numberOfItems: itemListElement.length,
      itemListElement,
    },
  ];
  if (plp.breadcrumb?.itemListElement?.length) {
    // Loaders emit path-only breadcrumb items (`/a/b`) for in-app links; in
    // structured data make them absolute, using the products' origin.
    const origin = originOf(itemListElement[0]?.url) ?? originOf(plp.seo?.canonical);
    out.push({
      ...plp.breadcrumb,
      "@context": "https://schema.org",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      itemListElement: plp.breadcrumb.itemListElement.map((el: any) =>
        origin && typeof el.item === "string" && /^\/(?!\/)/.test(el.item)
          ? { ...el, item: new URL(el.item, origin).href }
          : el,
      ),
    });
  }
  return out;
}

function originOf(url: unknown): string | undefined {
  try {
    return typeof url === "string" ? new URL(url).origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Derive SEO metadata from a commerce `jsonLD` data source (a resolved
 * ProductListingPage / ProductDetailsPage), mirroring the deco-cx
 * `commerce/sections/Seo/Seo{PLP,PDP}V2.tsx` section loaders.
 *
 * Those legacy sections have no component in @decocms/start (the commerce apps
 * ship loaders/types, not sections), so nothing else runs this transform.
 * Without it, PLP/PDP pages whose `page.seo` points at those types emit a
 * <title>/canonical (from top-level override props) but NO schema.org
 * structured data — the acme.com.br/eletroportateis regression.
 *
 * Manual override fields already read into `seo` always win; this only fills
 * gaps and appends the JSON-LD. The caller guards on `seo.jsonLDs` so a real
 * site SEO section that already computed structured data is never touched.
 */
function deriveCommerceSeoFromJsonLD(
  seo: PageSeo,
  props: Record<string, unknown>,
  isEager: boolean,
): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const jsonLD = props.jsonLD as Record<string, any> | undefined;
  if (!jsonLD) return;
  const type = jsonLD["@type"];
  if (type !== "ProductListingPage" && type !== "ProductDetailsPage") return;

  const jsonLDSeo = jsonLD.seo as
    | { title?: string; description?: string; canonical?: string; noIndexing?: boolean }
    | null
    | undefined;

  if (!seo.title && jsonLDSeo?.title) seo.title = jsonLDSeo.title;
  if (!seo.description && jsonLDSeo?.description) seo.description = jsonLDSeo.description;
  if (!seo.canonical) {
    seo.canonical =
      jsonLDSeo?.canonical ||
      canonicalFromBreadcrumb(
        type === "ProductListingPage" ? jsonLD.breadcrumb : jsonLD.breadcrumbList,
      );
  }
  if (type === "ProductDetailsPage") {
    if (!seo.image) {
      const image = jsonLD.product?.image?.[0]?.url as string | undefined;
      // `optimizeImageForVTEX` on SeoPDPV2: the 1200×1200 crop deco-cx asks
      // VTEX's image server for (`website/components/Image.tsx` optimizeVTEX).
      seo.image =
        image && props.optimizeImageForVTEX === true ? optimizeVtexImage(image, 1200, 1200) : image;
    }
    // SeoPDPV2 renders `<Seo type="product">`: `og:type` product, and the
    // Twitter card becomes `summary_large_image`.
    if (!seo.type) seo.type = "product";
  }

  const isEmpty =
    type === "ProductListingPage"
      ? !Array.isArray(jsonLD.products) || jsonLD.products.length === 0
      : !jsonLD.product;
  if (seo.noIndexing === undefined) {
    seo.noIndexing = isEmpty || jsonLDSeo?.noIndexing || false;
  }

  // Structured data — opt out via `ignoreStructuredData` (top-level on PDP,
  // under `configJsonLD` on PLP). Bot-aware: the toggle suppresses JSON-LD for
  // humans only; crawlers (and the `?__deco_ssr=1` audit override) still get it
  // so indexing/rich results are unaffected. An empty page contributes no
  // ItemList regardless.
  const mode = structuredDataMode(props);
  if (mode === "disable for all" || (mode === "disable for users" && !isEager) || isEmpty) return;

  seo.jsonLDs =
    type === "ProductListingPage"
      ? plpStructuredData(jsonLD)
      : [pruneCommerceJsonLD(jsonLD, { omitVariants: props.omitVariants === true })];
}

/**
 * Pick standard SEO fields from a props object.
 * Works for both framework SEO types (SeoV2) and site SEO sections (SEOPDP).
 */
export function extractSeoFromProps(
  props: Record<string, unknown>,
  opts?: { isEager?: boolean },
): PageSeo {
  const isEager = opts?.isEager ?? false;
  const seo: PageSeo = {};
  if (props.title) seo.title = props.title as string;
  if (props.description) seo.description = props.description as string;
  if (props.canonical) seo.canonical = props.canonical as string;
  if (props.image) seo.image = props.image as string;
  if (props.noIndexing !== undefined) seo.noIndexing = props.noIndexing as boolean;
  if (props.type) seo.type = props.type as string;
  if (Array.isArray(props.jsonLDs) && props.jsonLDs.length) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    seo.jsonLDs = props.jsonLDs as Record<string, any>[];
  }
  // Legacy commerce PLP/PDP sections carry a `jsonLD` data source with no
  // component to turn it into structured data — derive it here (only when a
  // real SEO section hasn't already emitted `jsonLDs`).
  if (!seo.jsonLDs) deriveCommerceSeoFromJsonLD(seo, props, isEager);
  return seo;
}

/**
 * Extract SEO metadata from resolved sections registered via
 * `registerSeoSections`. Later sections override earlier ones
 * (e.g., a PDP SEO section overrides a generic page SEO).
 */
export function extractSeoFromSections(
  sections: ResolvedSection[],
  opts?: { isEager?: boolean },
): PageSeo {
  const seo: PageSeo = {};
  for (const section of sections) {
    if (!seoSectionKeys.has(section.component)) continue;
    const extracted = extractSeoFromProps(section.props, opts);
    if (extracted.jsonLDs) {
      extracted.jsonLDs = [...(seo.jsonLDs ?? []), ...extracted.jsonLDs];
    }
    Object.assign(seo, extracted);
  }
  return seo;
}

export interface DecoPageResult {
  name: string;
  path: string;
  params: Record<string, string>;
  /** CMS block key, e.g. "pages-Lista de cupons [APP]-397629" */
  blockKey?: string;
  resolvedSections: ResolvedSection[];
  deferredSections: DeferredSection[];
  /**
   * Resolved SEO block from the page-level `seo` field in the CMS JSON.
   * Contains the section component key and resolved props (with commerce
   * loader data already fetched). Needs section loader enrichment in
   * cmsRoute before SEO fields can be extracted.
   */
  seoSection?: ResolvedSection | null;
}

export async function resolveDecoPage(
  targetPath: string,
  matcherCtx?: MatcherContext,
): Promise<DecoPageResult | null> {
  const startedAt = performance.now();
  return withTracing(
    "deco.cms.resolvePage",
    async () => {
      const result = await resolveDecoPageImpl(targetPath, matcherCtx);
      try {
        // No path label: resolve duration is a per-service latency signal, and
        // the request path is unbounded cardinality (one histogram series per
        // URL — product pages, search, facets) that made this the single
        // biggest series in ClickHouse. Per-route latency lives on the span
        // below (raw deco.route), which is sampled — the right place for it.
        getMeter()?.histogramRecord?.(
          MetricNames.RESOLVE_DURATION,
          (performance.now() - startedAt) / 1000,
        );
      } catch {
        /* observability never fails the request */
      }
      return result;
    },
    { "deco.route": targetPath },
  );
}

async function resolveDecoPageImpl(
  targetPath: string,
  matcherCtx?: MatcherContext,
): Promise<DecoPageResult | null> {
  ensureInitialized();

  const match = findPageByPath(targetPath);
  if (!match) {
    console.warn(`[CMS] No page found for path: ${targetPath}`);
    return null;
  }

  const { page, params, blockKey } = match;
  const ctx: MatcherContext = { ...matcherCtx, path: targetPath };
  const rctx: ResolveContext = { routeParams: params, matcherCtx: ctx, memo: new Map(), depth: 0 };

  let rawSections: unknown[];
  if (Array.isArray(page.sections)) {
    rawSections = page.sections;
  } else {
    // Resolve outer flag/wrapper to get the section array
    // without recursively resolving each individual section.
    const resolved = await resolveSectionsList(page.sections, rctx);
    rawSections = resolved;
  }

  const isBotReq = isEagerRequest(matcherCtx);
  // Deferral applies identically to SSR documents and SPA navigations. A
  // TanStack route loader is BLOCKING: the router does not commit the
  // transition until the loader promise settles, so resolving every
  // below-the-fold section eagerly on client nav freezes the previous page for
  // as long as the slowest shelf/upstream takes (measured: 2.7s and a 3.4MB
  // payload on a real PDP — worse than a full reload). Deferral's job is
  // decoupling first paint from below-fold data, which matters MORE here, not
  // less.
  //
  // #277 (deferred loaders missing per-request app context) is not a reason to
  // disable deferral on client nav: the deferred second hop is the same
  // `loadDeferredSection` server fn the SSR path has always used, and it runs
  // server-side with matcherCtx rebuilt from the real request
  // (url/path/cookies/request). It may well land in a DIFFERENT isolate — that
  // is exactly why `reExtractRawProps` exists as the rawProps cache-miss path —
  // but per-request state is reconstructed from the request either way, so a
  // client nav is no more exposed than an SSR document already was. A section
  // whose loader genuinely cannot be resolved on a second hop (e.g. a PDP/PLP
  // gate that decides what renders at all) must not be marked ⚡ in the admin;
  // see `shouldDeferSection`.
  //
  // `isClientNavigation` is still load-bearing for `derivePageUrl` (duplicate
  // query params) and for `isProgrammaticFetch` (SPA `Sec-Fetch-Dest: empty`
  // must not be mistaken for an AJAX call) — it just no longer gates deferral.
  const currentAsyncConfig = getAsyncConfig();
  const useAsync = currentAsyncConfig !== null && !isBotReq;

  const eagerResults: (ResolvedSection[] | Promise<ResolvedSection[]>)[] = [];
  const deferredSections: DeferredSection[] = [];
  let flatIndex = 0;

  // A framework SEO section placed in the list (Deco for Fresh rendered it as
  // a section emitting `<Head>`). It renders nothing here; it is resolved as
  // the page's SEO block below, after the body, so the commerce loader it
  // shares with the body (a named `PDP Loader`) is served from the memo.
  // It keeps its slot in `flatIndex`: deferred sections are addressed by
  // their position in the raw list (`reExtractRawProps`).
  let seoInSections: Record<string, unknown> | null = null;

  for (const section of rawSections) {
    const currentFlatIndex = flatIndex;

    const finalKey = resolveFinalSectionKey(section, ctx);
    if (finalKey && FRAMEWORK_SEO_TYPES.has(finalKey)) {
      seoInSections ??= section as Record<string, unknown>;
      flatIndex++;
      continue;
    }

    const shouldDefer =
      useAsync && shouldDeferSection(section, currentFlatIndex, currentAsyncConfig!, isBotReq, ctx);

    if (shouldDefer) {
      let deferredOk = false;
      try {
        const deferred = resolveSectionShallow(section, ctx);
        if (deferred) {
          // Skip sections whose scheduling window has already closed (or
          // hasn't opened yet).  Without this check a LoadingFallback
          // skeleton is rendered and immediately replaced by nothing once
          // the component's own scheduling guard returns null — producing
          // the "skeleton flashes then disappears" effect.
          const sched = deferred.rawProps?.scheduling as
            | { start?: string; end?: string }
            | undefined;
          if (sched) {
            const now = Date.now();
            if (sched.end && now > new Date(sched.end).getTime()) {
              flatIndex++;
              continue;
            }
            if (sched.start && now < new Date(sched.start).getTime()) {
              flatIndex++;
              continue;
            }
          }

          deferred.index = currentFlatIndex;

          // Cache rawProps server-side and strip from the deferred object
          // so they are NOT serialized into the HTML payload.
          if (deferred.rawProps) {
            cacheDeferredRawProps(
              targetPath,
              deferred.component,
              currentFlatIndex,
              deferred.rawProps,
            );
            const fallbackKeys = getFallbackPropKeys(deferred.component);
            if (fallbackKeys?.length) {
              deferred.fallbackProps = pickFallbackProps(deferred.rawProps, fallbackKeys);
            }
            delete deferred.rawProps;
          }

          deferredSections.push(deferred);
          deferredOk = true;
        }
      } catch (e) {
        onResolveError(e, "section", "Deferred section resolution");
      }

      if (!deferredOk) {
        // Shallow resolution failed — fall back to eager resolution
        const idx = currentFlatIndex;
        eagerResults.push(
          // Clone the wrappers before stamping `index` — layout sections may
          // be backed by the shared resolved-layout cache, and mutating
          // `s.index` in place would corrupt that shared object across
          // concurrent requests (causing sections to sort into the wrong
          // position, e.g. the footer jumping above other sections).
          resolveRawSection(section, rctx).then((sections) =>
            sections.map((s) => ({ ...s, index: idx })),
          ),
        );
      }
      flatIndex++;
    } else {
      // Eager: full resolution (existing logic)
      const promise = (async (): Promise<ResolvedSection[]> => {
        try {
          const layoutKey = isRawSectionLayout(section);

          if (layoutKey) {
            const cacheKey = resolvedLayoutCache.key(layoutCacheKey(layoutKey, rctx.matcherCtx));
            const cached = await getCachedResolvedLayout(cacheKey);
            if (cached) return cached;

            return sharedResolvedLayout(cacheKey, () => resolveRawSection(section, rctx));
          }

          return resolveRawSection(section, rctx);
        } catch (e) {
          onResolveError(e, "section", "Section resolution");
          return [];
        }
      })();

      const idx = currentFlatIndex;
      eagerResults.push(
        // Clone the wrappers before stamping `index`. `promise` may resolve to
        // the shared resolved-layout cache array (line ~1491 `return cached`)
        // or the shared in-flight array; mutating `s.index` in place would
        // corrupt that shared object across concurrent requests, scrambling
        // section order (e.g. the footer swapping position with top sections).
        promise.then((sections) => sections.map((s) => ({ ...s, index: idx }))),
      );
      flatIndex++;
    }
  }

  const allResults = await Promise.all(eagerResults);

  // Resolve page-level SEO block (page.seo field) — always eager.
  // Runs after sections to benefit from memoized commerce loader results.
  // `page.seo` is the primary source; a SEO section in the list stands in
  // only when the page has none.
  let seoSection: ResolvedSection | null = null;
  if (page.seo) {
    try {
      seoSection = await resolvePageSeoBlock(page.seo as Record<string, unknown>, rctx);
    } catch (e) {
      onResolveError(e, "page.seo", "Page SEO block resolution");
    }
  } else if (seoInSections) {
    try {
      seoSection = await resolvePageSeoBlock(seoInSections, rctx, { toggleSkipsFetch: false });
    } catch (e) {
      onResolveError(e, "page.sections", "Page SEO section resolution");
    }
  }

  return {
    name: page.name,
    path: page.path || targetPath,
    params,
    blockKey,
    resolvedSections: allResults.flat(),
    deferredSections,
    seoSection,
  };
}

/**
 * Resolve a raw sections array into ResolvedSection[] with the same
 * optimizations as resolveDecoPage: parallel resolution, layout caching,
 * in-flight dedup, and memoization.
 *
 * Unlike resolveDecoPage, this does NOT look up a page by path — the
 * caller provides the raw section array directly. Used by the admin
 * preview renderer where page data comes from the POST body.
 *
 * All sections are resolved eagerly (no deferred/async split) since
 * admin previews need the full rendered output.
 */
export async function resolvePageSections(
  rawSectionsInput: unknown,
  matcherCtx?: MatcherContext,
): Promise<ResolvedSection[]> {
  ensureInitialized();

  const ctx: MatcherContext = matcherCtx ?? {};
  const rctx: ResolveContext = { matcherCtx: ctx, memo: new Map(), depth: 0 };

  let rawSections: unknown[];
  if (Array.isArray(rawSectionsInput)) {
    rawSections = rawSectionsInput;
  } else {
    rawSections = await resolveSectionsList(rawSectionsInput, rctx);
  }

  const eagerResults: Promise<ResolvedSection[]>[] = [];

  for (const section of rawSections) {
    const promise = (async (): Promise<ResolvedSection[]> => {
      try {
        const layoutKey = isRawSectionLayout(section);

        if (layoutKey) {
          const cacheKey = resolvedLayoutCache.key(layoutCacheKey(layoutKey, rctx.matcherCtx));
          const cached = await getCachedResolvedLayout(cacheKey);
          if (cached) return cached;

          return sharedResolvedLayout(cacheKey, () => resolveRawSection(section, rctx));
        }

        return resolveRawSection(section, rctx);
      } catch (e) {
        onResolveError(e, "section", "Preview section resolution");
        return [];
      }
    })();

    eagerResults.push(promise);
  }

  const allResults = await Promise.all(eagerResults);
  return allResults.flat();
}

/**
 * Resolve a single deferred section's raw props into a fully resolved section.
 * Called by the loadDeferredSection server function when a section scrolls into view.
 *
 * This runs the full resolution pipeline on the raw CMS props:
 * - Resolves nested __resolveType references (commerce loaders, block refs, flags)
 * - Normalizes nested sections to { Component, props } shape
 *
 * After this, the section goes through runSingleSectionLoader for final enrichment.
 */
export async function resolveDeferredSection(
  component: string,
  rawProps: Record<string, unknown>,
  pagePath: string,
  matcherCtx?: MatcherContext,
): Promise<ResolvedSection | null> {
  ensureInitialized();

  const ctx: MatcherContext = { ...matcherCtx, path: pagePath };
  // Recover routeParams from the page match so nested `requestToParam`
  // resolvers (e.g. `:slug` on PDPs) return the right value.
  const match = findPageByPath(pagePath);
  const rctx: ResolveContext = {
    routeParams: match?.params,
    matcherCtx: ctx,
    memo: new Map(),
    depth: 0,
  };

  // onBeforeResolveProps: let sections transform raw props before resolution.
  const propsToResolve = await applyOnBeforeResolveProps(component, rawProps);

  const resolvedProps = await resolveProps(propsToResolve, rctx);
  const normalizedProps = normalizeNestedSections(resolvedProps) as Record<string, unknown>;

  return {
    component,
    props: normalizedProps,
    key: component,
  };
}

/**
 * Resolve AND enrich a deferred section in one call.
 * Combines CMS prop resolution (resolveDeferredSection) with section loader
 * enrichment (runSingleSectionLoader) and URL normalization.
 *
 * Used by the route loader to create streaming promises for TanStack's
 * native deferred data pattern — each deferred section becomes an unawaited
 * promise that TanStack streams via SSR.
 */
export async function resolveDeferredSectionFull(
  ds: DeferredSection,
  pagePath: string,
  request: Request,
  matcherCtx?: MatcherContext,
): Promise<ResolvedSection | null> {
  // rawProps may be stripped from the client payload — resolve from cache or page
  const rawProps =
    ds.rawProps ??
    (await readDeferredRawProps(pagePath, ds.component, ds.index)) ??
    (await reExtractRawProps(pagePath, ds.component, ds.index, matcherCtx));

  if (!rawProps) return null;

  const section = await resolveDeferredSection(ds.component, rawProps, pagePath, matcherCtx);
  if (!section) return null;
  section.index = ds.index;
  const enriched = await runSingleSectionLoader(section, request);
  return normalizeUrlsInObject(enriched);
}

/**
 * Fallback for deferred rawProps cache miss: re-resolve the page and extract
 * rawProps for the section at the given index. Expensive but ensures correctness
 * when the in-memory cache has been evicted (different isolate, TTL expired).
 */
export async function reExtractRawProps(
  pagePath: string,
  component: string,
  sectionIndex: number,
  matcherCtx?: MatcherContext,
): Promise<Record<string, unknown> | null> {
  ensureInitialized();

  const match = findPageByPath(pagePath);
  if (!match) return null;

  const { page } = match;
  const ctx: MatcherContext = { ...matcherCtx, path: pagePath };

  let rawSections: unknown[];
  if (Array.isArray(page.sections)) {
    rawSections = page.sections;
  } else {
    const rctx: ResolveContext = { matcherCtx: ctx, memo: new Map(), depth: 0 };
    rawSections = await resolveSectionsList(page.sections, rctx);
  }

  if (sectionIndex < 0 || sectionIndex >= rawSections.length) return null;

  const section = rawSections[sectionIndex];
  const shallow = resolveSectionShallow(section, ctx);
  if (!shallow || shallow.component !== component) return null;

  // Cache for subsequent requests
  if (shallow.rawProps) {
    cacheDeferredRawProps(pagePath, component, sectionIndex, shallow.rawProps);
  }

  return shallow.rawProps ?? null;
}
