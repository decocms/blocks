/**
 * Factory for creating a cache-aware Cloudflare Worker entry.
 *
 * Wraps a TanStack Start server entry with:
 * - Cloudflare Cache API integration (edge caching)
 * - Device-specific cache keys (mobile/desktop split)
 * - Per-URL cache profile detection via detectCacheProfile()
 * - Immutable caching for fingerprinted static assets
 * - Cache purge API endpoint
 * - Protection against accidental caching of private/search paths
 *
 * @example
 * ```ts
 * // src/worker-entry.ts
 * import handler, { createServerEntry } from "@tanstack/react-start/server-entry";
 * import { createDecoWorkerEntry } from "@decocms/start/sdk/workerEntry";
 *
 * const serverEntry = createServerEntry({
 *   async fetch(request) {
 *     return await handler.fetch(request);
 *   },
 * });
 *
 * export default createDecoWorkerEntry(serverEntry);
 * ```
 */

import {
  dateBoundaryCrossed,
  getRevision,
  getSectionOptions,
  globalContentKey,
  isBot,
  loadBlocks,
  type MatcherContext,
  onChange,
  pageContentKeyParts,
  resolveDecoPage,
  resolveDeferredSectionFull,
  runSectionLoaders,
  runSingleSectionLoader,
  serializeRenderJson,
  stringifyWithoutSecrets,
} from "@decocms/blocks/cms";
import { DECO_MATCHERS_OVERRIDE_PARAM } from "@decocms/blocks/matchers/override";
import { clearLoaderCache } from "@decocms/blocks/sdk/cachedLoader";
import {
  type CacheProfileName,
  canonicalizeServerFnPayloadForCacheKey,
  detectCacheProfile,
  edgeCacheConfig,
  getCacheProfile,
  payloadHasTrackingParams,
  serverFnPagePath,
} from "@decocms/blocks/sdk/cacheHeaders";
import {
  bindCacheStorage,
  type CacheStorage,
  createWebCacheStorage,
  getCacheStorageContext,
} from "@decocms/blocks/sdk/cacheStorage";
import { djb2Hex } from "@decocms/blocks/sdk/djb2";
import { isDevMode } from "@decocms/blocks/sdk/env";
import { parseSegmentCookie, SEGMENT_COOKIE, segmentCacheToken } from "@decocms/blocks/sdk/flags";
import { logger } from "@decocms/blocks/sdk/logger";
import { generateNonce, NONCE_BAG_KEY } from "@decocms/blocks/sdk/nonce";
import {
  getActiveSpan,
  logRequest,
  recordCacheMetric,
  recordRequestMetric,
  setSpanAttribute,
  withTracing,
} from "@decocms/blocks/sdk/observability";
import {
  _setDebugSampled,
  _setRequestTraceContext,
  instrumentWorker,
  type OtelOptions,
} from "@decocms/blocks/sdk/otel";
import { getRuntimeEnv, setRuntimeEnv } from "@decocms/blocks/sdk/otelAdapters";
import { parseTraceparent } from "@decocms/blocks/sdk/otelHttpTracer";
import {
  getRedirectSemantics,
  loadRedirects,
  matchExactRedirect,
  matchPatternRedirect,
  type RedirectMap,
  type RedirectSemantics,
  redirectLocation,
  setRedirectSemantics,
} from "@decocms/blocks/sdk/redirects";
import { RequestContext } from "@decocms/blocks/sdk/requestContext";
import {
  createResponseCache,
  type ResponseCachePutResult,
} from "@decocms/blocks/sdk/responseCache";
import { cleanPathForCacheKey, hasTrackingParams } from "@decocms/blocks/sdk/urlUtils";
import { type Device, isMobileUA } from "@decocms/blocks/sdk/useDevice";
import { LIVE_CONTROLS_SCRIPT } from "@decocms/blocks-admin/admin/liveControls";
import { getRenderShellConfig, setMetaAssetFetcher } from "@decocms/blocks-admin/admin/setup";
import { reconfigureAppsOnce } from "@decocms/blocks-admin/apps/autoconfig";
import { buildHtmlShell } from "@decocms/blocks-admin/sdk/htmlShell";
import { getAppMiddleware } from "@decocms/blocks-admin/sdk/setupApps";
import { CSEG_BAG_KEY, CSEG_PARAM, segmentToken } from "./cdnSegment";
import {
  cacheHeadersUntilDateBoundary,
  cdnCacheControlUntilDateBoundary,
  secondsUntilDateBoundary,
} from "./dateBoundaryCache";
import {
  applyDraftCookieAndHeaders,
  bindRequestDraft,
  type DraftDecision,
  installDecoSiteHostFromEnv,
  installPreviewHostsFromBlocks,
  registerDraftOverride,
  requestCarriesDraft,
} from "./draft";
import {
  cacheKeyParts,
  EdgeCacheAttr,
  type EdgeCacheBypassReason,
  type EdgeCacheKind,
  type EdgeCacheStoreDecision,
  fnv1aHex,
  segmentShape,
  unsafeCookieNames,
} from "./edgeCacheTelemetry";
import { ensureBlocksHydrated, getDataCacheVersion, maybePollRevision } from "./kvHydration";
import { lookupExactRedirect } from "./kvRedirects";
import { DECO_POWERED_BY, installDefaultUserAgent } from "./outboundHeaders";
import { type SpeculationRulesConfig, setSpeculationRules } from "./speculationRules";

/**
 * Build-time identifier injected by `decoVitePlugin()` (see
 * `src/vite/plugin.js`). Falls back to `undefined` if the consuming site
 * isn't using the plugin or the symbol wasn't `define`d at bundle time.
 *
 * The runtime `env.BUILD_HASH` (when explicitly set, e.g. via
 * `wrangler deploy --var BUILD_HASH:foo`) takes precedence — see
 * `getBuildHash()` below.
 */
declare const __DECO_BUILD_HASH__: string | undefined;

/**
 * The five canonical cache-decision strings stamped on the `X-Cache`
 * response header (and on the `decision` label of `cache_*_total`
 * metrics). Used by the request-metric label enrichment to keep label
 * cardinality bounded — anything else (e.g. an upstream proxy that sets
 * its own `X-Cache: random-text`) is dropped from the label.
 */
type CacheDecisionString = "HIT" | "STALE-HIT" | "STALE-ERROR" | "MISS" | "BYPASS";

function isCacheDecision(value: string | null): value is CacheDecisionString {
  return (
    value === "HIT" ||
    value === "STALE-HIT" ||
    value === "STALE-ERROR" ||
    value === "MISS" ||
    value === "BYPASS"
  );
}

/**
 * Append Link preload headers for CSS and fonts so the browser starts
 * fetching them before parsing HTML. Only applied to HTML responses.
 */
function appendResourceHints(resp: Response): void {
  const ct = resp.headers.get("content-type");
  if (!ct || !ct.includes("text/html")) return;
  const { cssHref, fontHrefs } = getRenderShellConfig();
  if (cssHref) {
    resp.headers.append("Link", `<${cssHref}>; rel=preload; as=style`);
  }
  for (const href of fontHrefs) {
    resp.headers.append("Link", `<${href}>; rel=preload; as=font; crossorigin`);
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Minimal ExecutionContext interface compatible with Cloudflare Workers.
 * Defined here so blocks doesn't need @cloudflare/workers-types.
 */
interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

interface ServerEntry {
  fetch(
    request: Request,
    env: Record<string, unknown>,
    ctx: WorkerExecutionContext,
  ): Response | Promise<Response>;
}

/**
 * Segment dimensions used to differentiate cache entries.
 *
 * The workerEntry calls `buildSegment` (if provided) to extract these
 * from the request. Two requests with the same SegmentKey share a
 * cache entry; different segments get different cached responses.
 */
export interface SegmentKey {
  /**
   * Device class derived from the request User-Agent.
   *
   * Accepts the full `Device` union (`"mobile" | "desktop" | "tablet"`) so
   * that callers can pass `detectDevice(...)` directly without manual
   * narrowing. Sites that want to share cache entries between mobile and
   * tablet can collapse the value at the call site (e.g.
   * `device === "tablet" ? "mobile" : device`).
   */
  device: Device;
  /** Whether the user is logged in (e.g., has a valid auth cookie). */
  loggedIn?: boolean;
  /** Commerce sales channel / price list. */
  salesChannel?: string;
  /**
   * VTEX region ID for regionalized pricing/availability.
   * When present, cache entries are segmented per region.
   * Sites without regionalization should omit this field
   * to avoid unnecessary cache fragmentation.
   */
  regionId?: string;
  /** Sorted list of active A/B flag names for cache cohort splitting. */
  flags?: string[];
  /**
   * Custom cache dimensions beyond the known fields above (e.g. a
   * store/CEP-based delivery selector). `hashSegment` serializes these
   * automatically — unlike the known fields, there's no dedicated shorthand
   * key, so don't reuse a name already declared above.
   */
  [customField: string]: string | boolean | string[] | undefined;
}

/**
 * Admin route handlers injected by the site's worker-entry.ts.
 * Kept as a runtime option so the imports only exist in the SSR entry
 * (not pulled into the client Vite build).
 */
export interface AdminHandlers {
  handleMeta: (request: Request) => Response | Promise<Response>;
  handleDecofileRead: () => Response;
  handleDecofileReload: (request: Request) => Response | Promise<Response>;
  handleRender: (request: Request) => Response | Promise<Response>;
  corsHeaders: (request: Request) => Record<string, string>;
}

export interface DecoWorkerEntryOptions {
  /** Choose storage once per request using the app's runtime bindings. Null disables shared storage.
   * Omit to retain Web Cache API response caching and memory-only data caches.
   */
  cacheStorage?: (env: Record<string, unknown>, request: Request) => CacheStorage | null;

  /**
   * Admin route handlers (/live/_meta, /.decofile, /live/previews).
   * Pass the handlers from `@decocms/start/admin` here.
   * If not provided, admin routes are not handled.
   */
  admin?: AdminHandlers;

  /**
   * Override the default cache profile detection.
   * Return `null` to fall through to the built-in detector.
   */
  detectProfile?: (url: URL) => CacheProfileName | null;

  /**
   * Whether to create device-specific cache keys (mobile vs desktop).
   * Useful when server-rendered HTML differs by device.
   * @default true
   */
  deviceSpecificKeys?: boolean;

  /**
   * Serve pages as structured per-section JSON on `?renderJson` (the mobile
   * page-as-JSON path). Set to `false` to disable the endpoint site-wide —
   * `?renderJson` then just renders the normal HTML page.
   * @default true
   */
  renderJson?: boolean;

  /**
   * `?renderJson` strips the request-derived keys the section mixins inject
   * (`device`, `isMobile`, `currentSearchParam`) from every section. A section
   * whose own loader returns one of them as content (Fresh: `device:
   * ctx.device`, which production's `?renderJson` carries) can keep it here:
   * resolveType suffix (matched like `renderJson.sectionsToIgnore`) → keys to
   * preserve. Example: `{ "Product/ProductDetails.tsx": ["device"] }`.
   */
  renderJsonKeepKeys?: Record<string, readonly string[]>;

  /**
   * Serve the raw resolved page as JSON on `?asJson` (legacy admin-preview
   * path). Set to `false` to disable it site-wide.
   * @default true
   */
  asJson?: boolean;

  /**
   * Opt-in Speculation Rules API. When set, a `<script type="speculationrules">`
   * is emitted in every page's <head> (via DecoRootLayout, so it's cache-safe)
   * telling the browser to prerender/prefetch the next document on intent.
   *
   * Ships DISABLED (undefined). Only activate on sites whose analytics/pixel
   * loaders are prerender-guarded (see ANALYTICS_SCRIPT / gtmScript in
   * @decocms/blocks/sdk/analytics), otherwise a prerender can double-count.
   * Scope candidates to hard-navigation links via `linkSelector` so client-
   * routed `<Link>`s are excluded.
   * @default undefined (disabled)
   */
  speculationRules?: SpeculationRulesConfig;

  /**
   * Cross-origin access to the `?renderJson` response. It is public page data
   * (secrets + request-derived keys are stripped), so it defaults to open.
   *   - unset (default) / `"*"` → any origin, without credentials (public API).
   *   - `string[]`              → reflect a matching request Origin, *with* credentials.
   *   - `false`                 → no CORS headers (same-origin + native apps only).
   */
  pageJsonCors?: string[] | "*" | false;

  /**
   * Build a full segment key from the incoming request.
   *
   * When provided, the segment key replaces the simple device-only
   * cache key with a richer key that differentiates by login state,
   * sales channel, and A/B flags.
   *
   * Logged-in segments (`loggedIn: true`) automatically bypass the
   * cache (the response is fetched fresh every time).
   *
   * @example
   * ```ts
   * import { extractVtexContext } from "@decocms/apps/vtex/middleware";
   *
   * createDecoWorkerEntry(serverEntry, {
   *   buildSegment: (request) => {
   *     const vtx = extractVtexContext(request);
   *     return {
   *       device: /mobile|android|iphone/i.test(request.headers.get("user-agent") ?? "") ? "mobile" : "desktop",
   *       loggedIn: vtx.isLoggedIn,
   *       salesChannel: vtx.salesChannel,
   *       // Include regionId only if the site uses VTEX regionalization.
   *       // When present, cache entries split by region; omit it for
   *       // non-regionalized sites to maximize cache sharing.
   *       regionId: vtx.regionId ?? undefined,
   *     };
   *   },
   * });
   * ```
   */
  buildSegment?: (request: Request) => SegmentKey;

  /**
   * Environment variable name holding the cache purge token.
   * Set to `false` to disable the purge endpoint.
   * @default "PURGE_TOKEN"
   */
  purgeTokenEnv?: string | false;
  /**
   * Paths that should always bypass the edge cache, even if the
   * profile detector would otherwise cache them.
   * Defaults include `/_build`, `/deco/`, `/live/`, `/.decofile`.
   */
  bypassPaths?: string[];

  /**
   * Additional paths (beyond the defaults) that should bypass caching.
   * Merged with the default bypass paths.
   */
  extraBypassPaths?: string[];

  /**
   * Custom HTML shell for the `/live/previews` iframe page.
   * If not provided, a shell is generated from the render config
   * (theme, CSS, fonts) set via setRenderShell().
   */
  previewShell?: string;

  /**
   * Regex for detecting fingerprinted static assets (content-hashed filenames).
   * Matched paths get `immutable, max-age=31536000`.
   * @default /\/_build\/assets\/.*-[a-zA-Z0-9]{8,}\.\w+$/
   */
  fingerprintedAssetPattern?: RegExp;

  /**
   * Whether to strip UTM and tracking params from cache keys.
   * Two requests differing only in utm_source, fbclid, etc.
   * will share the same cache entry.
   * @default true
   */
  stripTrackingParams?: boolean;

  /**
   * Optional proxy handler for commerce backend routes
   * (checkout, account, API, login, etc.).
   *
   * Called early in the request pipeline — after admin routes and cache
   * purge, but before static assets and edge cache logic. This ensures
   * proxy requests never hit TanStack Start or the React SSR pipeline.
   *
   * Return a `Response` to proxy the request, or `null` to let the
   * normal TanStack Start flow handle it.
   *
   * @example
   * ```ts
   * import { shouldProxyToVtex, proxyToVtex } from "@decocms/apps/vtex/utils/proxy";
   *
   * createDecoWorkerEntry(serverEntry, {
   *   proxyHandler: (request, url) => {
   *     if (shouldProxyToVtex(url.pathname)) {
   *       return proxyToVtex(request);
   *     }
   *     return null;
   *   },
   * });
   * ```
   */
  proxyHandler?: (request: Request, url: URL) => Promise<Response | null> | Response | null;

  /**
   * What a cached page becomes when a CMS publish changed what it renders.
   *
   * Each response-cache entry is tied to its page's content
   * (`pageContentKeyParts`, `@decocms/blocks/cms`): the page's blocks, what
   * they reach, and the global part of the decofile. A publish that doesn't
   * touch a page leaves its entry fresh in both modes. For a page it did touch:
   *
   * - `"miss"` (default): the content is in the storage key, so the entry is
   *   not found and the next request renders the new content.
   * - `"stale"`: only the page is in the storage key and the content is
   *   stamped on the entry. A changed page is found but never served as fresh:
   *   STALE-HIT inside the profile's SWR window while it re-renders in the
   *   background (the first request after the publish gets the previous copy
   *   once), MISS past it. For a store whose publishes mostly touch a block
   *   every page reaches (header, menu), that re-renders pages in the
   *   background instead of on visitors' requests. A change that must show at
   *   once still has `/_cache/purge`.
   *
   * Unset, it follows the `DECO_CACHE_ON_CONTENT_CHANGE` env var (`"stale"`;
   * anything else is `"miss"`), so a site turns it on in `wrangler.jsonc` and off
   * from the Cloudflare dashboard without a deploy. Ignored under the
   * `DECO_RESPONSE_CACHE_KEY=revision` kill switch.
   *
   * @default "miss"
   */
  onContentChange?: "miss" | "stale";

  /**
   * Environment variable name holding a build version string.
   * The value is appended to every cache key so each deploy gets its own
   * cache namespace — old entries become orphaned and expire naturally,
   * preventing stale HTML that references old CSS/JS fingerprinted filenames.
   *
   * Set to `false` to disable. When the env var is missing or empty,
   * cache keys remain unversioned (backward-compatible).
   *
   * @default "BUILD_HASH"
   *
   * @example
   * ```yaml
   * # CI: pass git hash to wrangler
   * - run: npx wrangler deploy --var BUILD_HASH:$(git rev-parse --short HEAD)
   * ```
   */
  cacheVersionEnv?: string | false;

  /**
   * Environment variable choosing what a deploy does to the `createFetchCache`
   * entries (`fetch:*`, raw upstream responses) in shared storage (e.g. KV):
   *
   *   - `"invalidate"` (or unset — the default): keyed by build and CMS revision,
   *     a deploy or publish starts them cold. Today's behaviour.
   *   - `"preserve"`: keyed without build or CMS revision, they survive both.
   *     A raw response doesn't depend on the code or the decofile; the new
   *     code re-transforms it, so a deploy can't serve an old shape.
   *
   * HTML responses, sections and `cachedLoader` results stay per-build in both
   * modes: they hold code output. The one exception: under `"preserve"`, a
   * `cachedLoader` that sets `dataVersion` is keyed like `fetch:*` and survives
   * too. Segment/device and geo stay in every key.
   * Any other value falls back to `"invalidate"`.
   *
   * To drop preserved responses once, set `DECO_DATA_CACHE_PURGE` to a new value
   * (any string, e.g. the date), or write a new `cache:data-version` in DECO_KV.
   *
   * @default "DECO_DATA_CACHE_ON_DEPLOY"
   *
   * @example
   * ```jsonc
   * // wrangler.jsonc
   * "vars": { "DECO_DATA_CACHE_ON_DEPLOY": "preserve" }
   * ```
   */
  dataCacheOnDeployEnv?: string | false;

  /**
   * Security headers appended to every SSR response (HTML pages).
   * Pass `false` to disable entirely.
   *
   * Default headers: X-Content-Type-Options, Referrer-Policy,
   * Permissions-Policy, X-XSS-Protection, HSTS, Cross-Origin-Opener-Policy,
   * and a `Content-Security-Policy: frame-ancestors` directive that lets the
   * deco admin/studio embed the storefront (see DEFAULT_FRAME_ANCESTORS_CSP).
   *
   * Custom entries are merged with defaults (custom values take precedence) —
   * pass `Content-Security-Policy` here to override the default frame-ancestors.
   *
   * @default DEFAULT_SECURITY_HEADERS
   */
  securityHeaders?: Record<string, string> | false;

  /**
   * Content Security Policy directives (report-only by default).
   * Pass an array of directive strings which are joined with "; ".
   * Pass `false` to omit CSP entirely.
   *
   * @example
   * ```ts
   * csp: [
   *   "default-src 'self'",
   *   "script-src 'self' 'unsafe-inline' https://www.googletagmanager.com",
   *   "img-src 'self' data: https:",
   * ]
   * ```
   */
  csp?: string[] | false;

  /**
   * How the `csp` directives are delivered.
   *
   *  - `"report-only"` (default): emitted as `Content-Security-Policy-Report-Only`.
   *    Browsers report violations but never block — backward-compatible, zero risk.
   *  - `"enforce"`: emitted as an enforced `Content-Security-Policy`, but ONLY on
   *    non-cacheable (`CDN-Cache-Control: no-store`) HTML responses. A fresh nonce
   *    is generated per request, threaded into every SSR inline `<script>` (via
   *    `router.options.ssr.nonce` + the deco layout components) and into the
   *    header's `script-src` (which also drops `'unsafe-inline'`). Cacheable
   *    responses stay report-only, because a per-request nonce would desync from a
   *    cached body and block every script. `'unsafe-eval'`, if present in the
   *    site's `script-src`, is left untouched — remove it explicitly in your `csp`.
   *
   * @default "report-only"
   */
  cspMode?: "report-only" | "enforce";

  /**
   * Automatically inject Cloudflare geo data (country, region, city)
   * as internal cookies on every request so location matchers can read
   * them from MatcherContext.cookies. The cookies are only visible
   * within the Worker — they are never sent to the browser.
   *
   * @default true
   */
  autoInjectGeoCookies?: boolean;

  /**
   * Controls how Cloudflare geo data is folded into edge cache keys.
   *
   * - `"auto"` (default): inspects the loaded decofile on every `setBlocks()`
   *   call (startup + fast-deploy swaps). If any block is configured with
   *   `website/matchers/location.ts`, geo keying is activated at `"region"`
   *   granularity (country+state); otherwise it is set to `"off"`. `"region"`
   *   covers VTEX regionalization and most geo matchers without city-level
   *   fragmentation. Sites that need city precision should set `"city"`
   *   explicitly. No manual configuration needed for the common case.
   * - `"city"`: full `country|region|city` key — maximum isolation for sites
   *   with city-level location matchers.
   * - `"region"`: `country|region` — good for region/state matchers (e.g.
   *   VTEX regionalization), avoids city-level fragmentation.
   * - `"country"`: country only.
   * - `"off"`: no `__cf_geo` param is added and the automatic `regionId`
   *   backfill from CF geo is disabled. Use for single-catalog storefronts
   *   that do not vary content by location — recovers the full edge HIT rate.
   *
   * @default "auto"
   */
  geoCacheKey?: "auto" | "off" | "country" | "region" | "city";

  /**
   * Cookie names considered "safe" for caching — these are public/anonymous
   * cookies that do not carry per-user session or auth data.
   *
   * When a response contains ONLY safe cookies, it is still eligible for
   * Cache API storage. The safe cookies are stripped from the cached copy
   * but kept on the response served to the current user.
   *
   * If the response contains ANY cookie NOT in this list, the response
   * bypasses caching entirely (existing behavior).
   *
   * @default DEFAULT_SAFE_COOKIES (vtex_is_session, vtex_is_anonymous, vtex_segment, _deco_bucket)
   *
   * @example
   * ```ts
   * createDecoWorkerEntry(serverEntry, {
   *   safeCookies: [
   *     ...DEFAULT_SAFE_COOKIES,
   *     "my_custom_analytics_cookie",
   *   ],
   * });
   * ```
   */
  safeCookies?: string[];

  /**
   * Additional static paths (beyond fingerprinted assets) that should
   * receive long-lived immutable cache headers.
   *
   * Useful for non-fingerprinted resources like fonts that live at
   * stable URLs (e.g., `/fonts/Lato-Regular.woff2`).
   *
   * @default ["/fonts/"]
   *
   * @example
   * ```ts
   * createDecoWorkerEntry(serverEntry, {
   *   staticPaths: ["/fonts/", "/static/", "/images/icons/"],
   * });
   * ```
   */
  staticPaths?: string[];

  /**
   * CDN-Cache-Control header strategy — i.e. what Cloudflare's own CDN layer is
   * allowed to do, as distinct from the Cache API this Worker manages directly.
   *
   * The default is `"no-store"` because the Worker's cache key is a SYNTHETIC
   * Request carrying `__seg`/`__cf_device`/`__cf_geo`/`__bot`/`__fetch`/`__abf`
   * (see `buildCacheKey`), while the CDN keys on the raw URL and ignores `Vary`
   * beyond `Accept-Encoding`. Letting the CDN cache by URL alone would serve
   * desktop HTML to mobile, one region's to another, or a crawler's eager
   * render to humans.
   *
   * - `"serverfn-segment"` (default): allow CDN caching for `/_serverFn`
   *   requests whose URL carries a verified `__cseg` marker (see
   *   `./cdnSegment` and `decoServerFnFetch`). The marker makes the CDN's key
   *   equivalent to the Worker's. HTML documents keep `no-store` — the initial
   *   navigation is a browser request with no client hook to attach a marker.
   *
   *   This is the default because it is inert until a marker actually arrives:
   *   a client that never sends `__cseg` keeps getting `no-store`, so enabling
   *   it cannot change behaviour on its own. That is what lets a site pick the
   *   feature up from a version bump rather than a per-site change.
   * - `"no-store"`: the CDN never caches; every request invokes the Worker.
   *   Always correct, never fast. Set this to opt OUT.
   * - `"match-profile"`: mirror the profile's `edge.fresh` as a CDN TTL. Sound
   *   ONLY when the cache key is the raw URL — no `buildSegment`,
   *   `deviceSpecificKeys: false`, `geoCacheKey: "off"`. Since
   *   `deviceSpecificKeys` defaults to **true**, this is almost never the case;
   *   when it isn't, the option is ignored with a warning rather than silently
   *   cross-serving segments.
   * - A function: return a CDN-Cache-Control value per profile, or `null` for
   *   no-store. You own the correctness of the key/TTL pairing.
   *
   * Caching HTML is deliberately not covered here. It is not a header change:
   * whatever sits in front of the Worker has to reproduce the key above, and
   * the initial navigation has no client hook to attach a marker to.
   *
   * @default "serverfn-segment"
   */
  cdnCacheControl?:
    | "no-store"
    | "serverfn-segment"
    | "match-profile"
    | ((profile: CacheProfileName) => string | null);

  /**
   * Whether a cacheable GET (a page, or a `/_serverFn` GET) may be answered from
   * a copy past its profile's `fresh` window. Return `false` for data whose age
   * matters more than its latency (e.g. prices and stock read by the browser):
   * the Worker then never answers it STALE-HIT nor STALE-ERROR, stores it for
   * `fresh` only, and its browser `Cache-Control` drops `stale-while-revalidate`
   * and `stale-if-error`. `fresh` itself, the cache key and `CDN-Cache-Control`
   * (which carries no stale directive) are unchanged.
   *
   * Called with the request URL, before the cache lookup.
   *
   * @default () => true
   */
  serveStale?: (url: URL) => boolean;
  /**
   * Auto-instrumentation via `instrumentWorker` is enabled by default. The
   * framework wraps the returned handler so that, when OTel env vars
   * (`DECO_OTEL_*_ENDPOINT`, `DECO_OTEL_TRACES_SAMPLING_RATE`,
   * `DECO_OTEL_LOGS_MIN_LEVEL`) are set on the Worker's `env`, telemetry
   * starts flowing without the site having to touch its worker entry.
   *
   * - Pass an `OtelOptions` object to override defaults (serviceName,
   *   sampling, custom env var names, etc.).
   * - Pass `false` to disable framework-side instrumentation entirely
   *   (e.g., when the site applies its own `instrumentWorker` wrap or
   *   uses a custom transport).
   *
   * When the OTel endpoint env vars are absent the wrap is effectively a
   * no-op — no buffers, no flushes, no network calls.
   */
  observability?: OtelOptions | false;

  /**
   * Edge cache telemetry on the request span (`deco.http.request`): for every
   * document / server-function request that reaches the cache layer, the
   * decision and bypass reason, profile, short cache-key version, colo,
   * segment hash and shape, a hash of the full key, which extra key parts
   * applied (`__abf`, `__bot`, `__fetch`, `__cf_geo`, `__cf_device`) and, on a
   * miss, what happened to the store. Attribute keys are in
   * `EdgeCacheAttr` (`./edgeCacheTelemetry`).
   *
   * Observation only — keys, TTLs and store decisions are identical either
   * way. Rides the existing trace export and its head sampling
   * (`DECO_OTEL_TRACES_SAMPLING_RATE`); adds no span, metric point or log line.
   * No visitor value is recorded: segment values are hashed or reduced to
   * field names, cookies to names. Inert when no tracer is configured.
   *
   * @default true
   */
  edgeCacheTelemetry?: boolean;

  /**
   * Default `User-Agent` for OUTBOUND `fetch` calls (loaders, commerce
   * APIs, proxies). Cloudflare Workers sends no User-Agent at all, and
   * UA-less requests are blocked by common WAF setups (Cloudflare managed
   * rules / Bot Fight Mode) on partner origins. The old Deno runtime
   * implicitly sent `Deno/x.y.z` on every outbound request, so this
   * restores pre-migration behavior with an identifiable value.
   *
   * Applied only when the caller didn't set a User-Agent — app-specific
   * UAs always win.
   *
   * - Pass a string to override the value (e.g. to match a partner's
   *   existing WAF allowlist during migration).
   * - Pass `false` to leave `globalThis.fetch` untouched.
   *
   * @default `Deco/<version> (+https://deco.cx)` — see DECO_USER_AGENT.
   */
  outboundUserAgent?: string | false;

  /**
   * CMS redirects (`website/loaders/redirect(s).ts`, `redirectsFromCsv`): how
   * they match and answer, and which requests check them.
   *
   * @default { semantics: "legacy" }
   */
  redirects?: {
    /**
     * How the rules match and answer — see `@decocms/blocks/sdk/redirects`.
     *
     * - `"legacy"` (default): case- and trailing-slash-insensitive match,
     *   temporary → 302, the request's query dropped from `Location`. What every
     *   `@decocms/*` site has answered so far.
     * - `"fresh"`: what the Fresh site a migration came from answered — source
     *   matched byte for byte (`pathname + search` first), temporary → 307, the
     *   request's query appended to `Location` unless `discardQueryParameters`.
     *
     * Both drop self-redirects and never double-encode `Location`.
     */
    semantics?: RedirectSemantics;

    /**
     * Requests that are never a CMS redirect source — typically the paths
     * `proxyHandler` forwards to the commerce platform. Return `true` and the
     * worker does not check CMS redirects for that request at all: no KV read
     * on a fast-deploy site (a cart path is new on every request, so each one
     * paid a cold read before reaching the proxy), and no in-memory rule
     * either, so the answer for those paths does not depend on the deploy mode.
     *
     * Runs on nearly every request, ahead of `?asJson`, the proxy and the page:
     * keep it a cheap, synchronous test of the URL. Unset, every request is
     * checked. Match whole path segments: a bare `/login` prefix also matches
     * a page such as `/loginpedido.aspx`, whose CMS redirect would then never
     * answer.
     *
     * @example
     * ```ts
     * // What proxyHandler forwards to the commerce platform.
     * const PROXIED = /^\/(?:api|files|arquivos|_v)\/|^\/(?:checkout|account|login)(?:\/|$)/;
     *
     * createDecoWorkerEntry(serverEntry, {
     *   redirects: { skip: (url) => PROXIED.test(url.pathname) },
     * });
     * ```
     */
    skip?: (url: URL, request: Request) => boolean;
  };
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

function buildPreviewShell(): string {
  return buildHtmlShell({ script: LIVE_CONTROLS_SCRIPT });
}

// ---------------------------------------------------------------------------
// Cloudflare geo cookie injection
// ---------------------------------------------------------------------------

/**
 * Inject Cloudflare geo data as cookies so matchers (location.ts) can
 * read them from MatcherContext.cookies without relying on request.cf.
 *
 * Call this on the incoming request before passing it to the worker entry.
 * Only needed in production Cloudflare Workers where `request.cf` is populated.
 *
 * @example
 * ```ts
 * export default {
 *   async fetch(request, env, ctx) {
 *     return handler.fetch(injectGeoCookies(request), env, ctx);
 *   }
 * };
 * ```
 */
/**
 * Returns `true` when the decofile contains at least one block whose
 * `__resolveType` is `website/matchers/location.ts`. Used by
 * `geoCacheKey: "auto"` to decide whether geo cache key fragmentation
 * should be active.
 *
 * Matches only resolver-type references (not arbitrary string values) to
 * avoid false positives from content/label fields that happen to mention
 * the path.
 */
export function detectLocationMatcher(blocks: Record<string, unknown>): boolean {
  // Walk instead of `JSON.stringify(blocks).includes(...)`: stringifying a 10 MB
  // decofile allocated ~21 MB on every isolate boot just to find one resolver.
  // ponytail: no visited set — a decofile is a JSON tree (the old stringify threw on cycles).
  const stack: object[] = [blocks];
  while (stack.length) {
    const value = stack.pop() as Record<string, unknown>;
    if (value.__resolveType === "website/matchers/location.ts" && !Array.isArray(value))
      return true;
    for (const key in value) {
      const child = value[key];
      if (child && typeof child === "object") stack.push(child);
    }
  }
  return false;
}

/**
 * Build the `__cf_geo` cache-key fragment from Cloudflare's `request.cf`
 * object at the requested granularity.
 *
 * Returns `undefined` when `granularity` is `"off"`, `cf` is absent, or no
 * relevant fields are present.
 *
 * @example
 * buildGeoCacheParam({ country: "BR", region: "São Paulo", city: "SP" }, "region")
 * // → "BR|São Paulo"
 */
export function buildGeoCacheParam(
  cf: Record<string, string> | undefined,
  granularity: "off" | "country" | "region" | "city",
): string | undefined {
  if (granularity === "off" || !cf) return undefined;
  const parts: string[] = [];
  if (cf.country) parts.push(cf.country);
  if (granularity !== "country" && cf.region) parts.push(cf.region);
  if (granularity === "city" && cf.city) parts.push(cf.city);
  return parts.length ? parts.join("|") : undefined;
}

export function injectGeoCookies(request: Request): Request {
  const cf = (request as unknown as { cf?: Record<string, string> }).cf;
  if (!cf) return request;

  const parts: string[] = [];
  if (cf.region) parts.push(`__cf_geo_region=${encodeURIComponent(cf.region)}`);
  if (cf.country) parts.push(`__cf_geo_country=${encodeURIComponent(cf.country)}`);
  if (cf.city) parts.push(`__cf_geo_city=${encodeURIComponent(cf.city)}`);
  if (cf.latitude) parts.push(`__cf_geo_lat=${encodeURIComponent(cf.latitude)}`);
  if (cf.longitude) parts.push(`__cf_geo_lng=${encodeURIComponent(cf.longitude)}`);
  if (cf.regionCode) parts.push(`__cf_geo_region_code=${encodeURIComponent(cf.regionCode)}`);

  if (!parts.length) return request;

  const existing = request.headers.get("cookie") ?? "";
  const combined = existing ? `${existing}; ${parts.join("; ")}` : parts.join("; ");

  // Strip CF geo headers that carry non-ASCII values (cf-region: "São Paulo",
  // cf-ipcity: "Brasília", etc.) before building the new Request. The geo
  // data is preserved in the __cf_geo_* cookies we just built, so callers
  // downstream lose no information.
  //
  // Without this strip, the Workers runtime emits a warning on every
  // request because the new Request inherits these UTF-8 headers from the
  // inbound request:
  //
  //   "A header value for "cf-region" contains non-ASCII characters: "..."
  //
  // and the warning is logged once per non-ASCII header — for a Brazilian
  // storefront with cities/states full of accents that means ~2 warns per
  // request × every request that hits the worker.
  const headers = new Headers();
  for (const [key, value] of request.headers.entries()) {
    const lk = key.toLowerCase();
    if (lk === "cf-region" || lk === "cf-ipcity") continue;
    headers.set(key, value);
  }
  headers.set("cookie", combined);

  // Mirror the ASCII-safe geo fields from request.cf into headers so matchers
  // that read `request.headers.get("cf-region-code")` (parity with the
  // upstream deco-cx/apps location matcher) still work even if the inbound
  // request didn't carry them. Non-ASCII fields (region name, city) stay in
  // the cookies above — putting them in headers would re-trigger the
  // non-ASCII warning we strip on the loop above.
  if (cf.country && !headers.has("cf-ipcountry")) headers.set("cf-ipcountry", cf.country);
  if (cf.regionCode && !headers.has("cf-region-code")) headers.set("cf-region-code", cf.regionCode);
  if (cf.latitude && !headers.has("cf-iplatitude")) headers.set("cf-iplatitude", cf.latitude);
  if (cf.longitude && !headers.has("cf-iplongitude")) headers.set("cf-iplongitude", cf.longitude);

  return new Request(request, { headers });
}

const ONE_YEAR = 31536000;

/**
 * Sensible security headers for any production storefront.
 *
 * Framing protection is handled by a default `Content-Security-Policy:
 * frame-ancestors` directive (see DEFAULT_FRAME_ANCESTORS_CSP), NOT
 * `X-Frame-Options`. CSP level 3 `frame-ancestors` supersedes X-Frame-Options
 * in every modern browser, and — unlike the all-or-nothing SAMEORIGIN value —
 * it can allow the deco admin/studio to embed the storefront for live preview
 * while still blocking arbitrary third-party framing (clickjacking).
 *
 * Full CSP (script-src etc.) is intentionally not included here — it's
 * site-specific (third-party script domains) and passed via the `csp` option.
 */
export const DEFAULT_SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "X-XSS-Protection": "1; mode=block",
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
  "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
};

/** `Cache-Control` without `stale-while-revalidate` / `stale-if-error` (see `serveStale`). */
export function withoutStaleDirectives(cacheControl: string): string {
  return cacheControl
    .split(",")
    .map((d) => d.trim())
    .filter((d) => d && !/^stale-(while-revalidate|if-error)\s*=/i.test(d))
    .join(", ");
}

/**
 * Origins allowed to embed the storefront in an iframe. These are the deco
 * studio surfaces that render the live-preview iframe, plus `'self'` so the
 * storefront can frame itself.
 *
 * A site can widen this by passing its own
 * `securityHeaders["Content-Security-Policy"]`, or drop framing protection
 * entirely with `securityHeaders: false`.
 */
export const DECO_ADMIN_FRAME_ANCESTORS: string[] = [
  "'self'",
  "https://studio.decocms.com",
  "https://*.deco.studio",
];

/**
 * Default enforcement CSP shipped on every SSR HTML response. Only the
 * `frame-ancestors` directive is enforced by default; the full site CSP
 * (passed via the `csp` option) is emitted report-only.
 */
export const DEFAULT_FRAME_ANCESTORS_CSP = `frame-ancestors ${DECO_ADMIN_FRAME_ANCESTORS.join(" ")}`;

/**
 * Rewrite a `script-src` directive for nonce enforcement: drop `'unsafe-inline'`
 * (a nonce makes it dead weight — and CSP ignores it once a nonce is present)
 * and add `'nonce-<nonce>'` plus `'inline-speculation-rules'` (so the layout's
 * `<script type="speculationrules">` still runs). `'unsafe-eval'` is left as-is.
 */
function hardenScriptSrc(directive: string, nonce: string): string {
  const tokens = directive.trim().split(/\s+/).slice(1);
  const kept = tokens.filter((t) => t.toLowerCase() !== "'unsafe-inline'");
  for (const extra of [`'nonce-${nonce}'`, "'inline-speculation-rules'"]) {
    if (!kept.includes(extra)) kept.push(extra);
  }
  return `script-src ${kept.join(" ")}`;
}

/**
 * Build the enforced `Content-Security-Policy` value from the site's `csp`
 * directives + the enforced `frame-ancestors`. The `script-src` directive is
 * hardened with the request nonce (added if the site declared none). Any
 * `frame-ancestors` the site put in `csp` is dropped in favour of the canonical
 * enforced one.
 */
export function buildEnforcedCsp(
  directives: string[],
  frameAncestorsCsp: string,
  nonce: string,
): string {
  const out: string[] = [];
  let sawScriptSrc = false;
  for (const directive of directives) {
    const name = directive.trim().split(/\s+/)[0]?.toLowerCase();
    if (name === "script-src") {
      sawScriptSrc = true;
      out.push(hardenScriptSrc(directive, nonce));
    } else if (name === "frame-ancestors") {
      // replaced by the canonical enforced frame-ancestors appended below
    } else {
      out.push(directive.trim());
    }
  }
  if (!sawScriptSrc) {
    out.push(`script-src 'self' 'nonce-${nonce}' 'inline-speculation-rules'`);
  }
  out.push(frameAncestorsCsp.trim());
  return out.join("; ");
}

const DEFAULT_BYPASS_PATHS = ["/_build", "/deco/", "/live/", "/.decofile"];

/**
 * Cookie names that are safe for caching — they carry anonymous/public
 * segment data, not per-user auth tokens.
 *
 * VTEX Intelligent Search sets `vtex_is_session` and `vtex_is_anonymous`
 * on every response. `vtex_segment` encodes the sales channel.
 * `_deco_bucket` is the A/B test cohort cookie.
 */
export const DEFAULT_SAFE_COOKIES: string[] = [
  "vtex_is_session",
  "vtex_is_anonymous",
  "vtex_segment",
  "_deco_bucket",
];

const DEFAULT_STATIC_PATHS = ["/fonts/"];

/**
 * Parse Set-Cookie header values and return cookie names.
 */
function parseCookieNames(response: Response): string[] {
  const names: string[] = [];
  // getSetCookie() returns individual Set-Cookie values (available in Workers runtime)
  const setCookies = (response.headers as any).getSetCookie?.() as string[] | undefined;
  if (setCookies) {
    for (const sc of setCookies) {
      const eqIdx = sc.indexOf("=");
      if (eqIdx > 0) names.push(sc.slice(0, eqIdx).trim());
    }
  } else {
    // Fallback: parse from combined header (less reliable but covers edge cases)
    const combined = response.headers.get("set-cookie") ?? "";
    for (const part of combined.split(",")) {
      const eqIdx = part.indexOf("=");
      if (eqIdx > 0) {
        const name = part.slice(0, eqIdx).trim();
        // Skip attributes like "Expires=..." that appear after semicolons
        if (!name.includes(";") && name.length > 0) names.push(name);
      }
    }
  }
  return names;
}

/**
 * Check if ALL cookies in a response are in the safe list.
 * Returns true if the response has no cookies or only safe cookies.
 *
 * Fail-closed: a response that HAS a `set-cookie` we couldn't parse into names
 * is treated as unsafe. The parser's fallback path (comma-splitting the
 * combined header) is documented as unreliable, and the cost of the two
 * outcomes is not symmetric — guessing "safe" here caches a personalized
 * response into the shared edge entry.
 */
function hasOnlySafeCookies(response: Response, safeCookieSet: Set<string>): boolean {
  if (!response.headers.has("set-cookie")) return true;
  const names = parseCookieNames(response);
  if (names.length === 0) return false;
  return names.every((name) => safeCookieSet.has(name));
}

/**
 * Clone a response, stripping Set-Cookie headers that match the safe list.
 * Uses response.clone() to preserve the original body for the served response.
 * The returned copy is intended for cache storage only.
 */
function stripSafeCookiesForCache(response: Response, safeCookieSet: Set<string>): Response {
  const clone = response.clone();
  const setCookies = (response.headers as any).getSetCookie?.() as string[] | undefined;
  if (!setCookies || setCookies.length === 0) return clone;

  // Remove all Set-Cookie headers, then re-add only unsafe ones
  clone.headers.delete("set-cookie");
  for (const sc of setCookies) {
    const eqIdx = sc.indexOf("=");
    const name = eqIdx > 0 ? sc.slice(0, eqIdx).trim() : "";
    if (name && !safeCookieSet.has(name)) {
      clone.headers.append("set-cookie", sc);
    }
  }
  return clone;
}

/**
 * Identity of a `Set-Cookie` header for deduplication: the browser keys its
 * cookie jar by name + Domain + Path (RFC 6265 §5.3 step 11), so two headers
 * that differ in scope address two different cookies — a clear for the
 * host-only cookie does not touch the `Domain=example.com` one. The domain is
 * case-insensitive and a leading dot is ignored (§5.2.3); the path is
 * compared as sent.
 */
export function setCookieIdentity(setCookie: string): string {
  const [nameValue = "", ...attrs] = setCookie.split(";");
  const eqIdx = nameValue.indexOf("=");
  const name = eqIdx > 0 ? nameValue.slice(0, eqIdx).trim() : nameValue.trim();
  let domain = "";
  let path = "";
  for (const attr of attrs) {
    const sep = attr.indexOf("=");
    const key = (sep >= 0 ? attr.slice(0, sep) : attr).trim().toLowerCase();
    const value = sep >= 0 ? attr.slice(sep + 1).trim() : "";
    if (key === "domain") domain = value.replace(/^\./, "").toLowerCase();
    else if (key === "path") path = value;
  }
  return `${name}\u0000${domain}\u0000${path}`;
}

/**
 * Deduplicate Set-Cookie headers — keep only the LAST occurrence of each
 * cookie identity (name + Domain + Path, see {@link setCookieIdentity}).
 * Multiple layers (VTEX middleware, invoke handlers, etc.) may independently
 * append the same cookie. Keying by name alone collapsed deliberate clears of
 * the same cookie under different scopes (host-only / `Domain=host` /
 * `Domain=parent`) into whichever came last, leaving the other scopes alive.
 */
function deduplicateSetCookies(response: Response): void {
  const setCookies = (response.headers as any).getSetCookie?.() as string[] | undefined;
  if (!setCookies || setCookies.length <= 1) return;

  // Build map: cookie identity → last Set-Cookie value
  const seen = new Map<string, string>();
  for (const sc of setCookies) {
    seen.set(setCookieIdentity(sc), sc);
  }

  // If no duplicates, nothing to do
  if (seen.size === setCookies.length) return;

  response.headers.delete("set-cookie");
  for (const sc of seen.values()) {
    response.headers.append("set-cookie", sc);
  }
}

const FINGERPRINTED_ASSET_RE = /(?:\/_build)?\/assets\/.*-[a-zA-Z0-9_-]{8,}\.\w+$/;

const LIVE_INVOKE_PREFIX = "/live/invoke";

/**
 * Fresh-compat alias: serve `/live/invoke` and `/live/invoke/*` as
 * `/deco/invoke[/*]`. deco-runtime registered both prefixes for the same
 * handler (`runtime/handler.tsx`: `paths: ["/live/invoke", "/deco/invoke"]`),
 * and clients built against a Fresh site — the mobile app, partner
 * integrations — still call `/live/invoke/...`. Here that path fell through
 * to the CMS router and answered a 404 HTML page.
 *
 * Returns the same Request when the path is not a `/live/invoke` one, so the
 * common path allocates nothing. The rewritten Request keeps method, headers,
 * body and `cf` (the `new Request(url, request)` form does not reliably carry
 * `cf` across runtimes — see `revalidationRequest`).
 */
export function aliasLiveInvoke(request: Request): Request {
  const url = new URL(request.url);
  const { pathname } = url;
  if (pathname !== LIVE_INVOKE_PREFIX && !pathname.startsWith(`${LIVE_INVOKE_PREFIX}/`)) {
    return request;
  }
  url.pathname = `/deco/invoke${pathname.slice(LIVE_INVOKE_PREFIX.length)}`;
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const cf = (request as unknown as { cf?: unknown }).cf;
  const aliased = new Request(url.toString(), {
    method: request.method,
    headers: request.headers,
    redirect: request.redirect,
    signal: request.signal,
    ...(hasBody ? { body: request.body, duplex: "half" } : {}),
    ...(cf ? { cf } : {}),
  } as RequestInit);
  // Runtimes other than workerd ignore the `cf` init field; re-attach it so a
  // location matcher downstream never reads a dropped `cf`.
  if (cf !== undefined && (aliased as unknown as { cf?: unknown }).cf === undefined) {
    Object.defineProperty(aliased, "cf", { value: cf, configurable: true });
  }
  return aliased;
}

// ---------------------------------------------------------------------------
// Auto geo-key detection (module-level singleton)
// ---------------------------------------------------------------------------
// Registered once so that multiple createDecoWorkerEntry calls in the same
// isolate (e.g. integration tests) don't accumulate listeners. Uses "region"
// (country+state) as the auto granularity — covers VTEX regionalization and
// most geo matchers without the city-level fragmentation (~hundreds of buckets).
// Sites that need city precision should set geoCacheKey: "city" explicitly.

let _autoGeoKey: "off" | "region" = "off";
/**
 * Whether `_autoGeoKey` is an answer or still the pre-hydration default. It
 * starts `"off"` and only becomes `"region"` once a decofile carrying a
 * location matcher loads, so anything that *reports* on `"off"` (rather than
 * just keying on it) has to wait for a non-empty decofile first. Recomputed on
 * every change rather than latched, so a reset back to an empty decofile
 * un-settles it.
 */
let _autoGeoSettled = false;
let _autoGeoListenerInstalled = false;

function installAutoGeoListener(): void {
  if (_autoGeoListenerInstalled) return;
  _autoGeoListenerInstalled = true;
  const update = (blocks: Record<string, unknown>) => {
    _autoGeoKey = detectLocationMatcher(blocks) ? "region" : "off";
    _autoGeoSettled = Object.keys(blocks).length > 0;
  };
  onChange(update);
  update(loadBlocks());
}

let _draftPreviewInstalled = false;

/**
 * Wire draft preview once: register the request-scoped draft getter with the
 * runtime and keep the `previewHosts` allowlist in sync with the base decofile.
 * Registered unconditionally (idempotent), but the feature stays fully inert
 * until an allowlist names the request's host — see `./draft`.
 */
function installDraftPreviewListener(): void {
  if (_draftPreviewInstalled) return;
  _draftPreviewInstalled = true;
  registerDraftOverride();
  onChange((blocks) => installPreviewHostsFromBlocks(blocks));
  installPreviewHostsFromBlocks(loadBlocks());
}

const IMMUTABLE_HEADERS: Record<string, string> = {
  "Cache-Control": `public, max-age=${ONE_YEAR}, immutable`,
  Vary: "Accept-Encoding",
};

/** SHA-256 hex hash of a string — used for POST body cache keys. */
async function hashText(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// ---------------------------------------------------------------------------
// CMS redirect cache — keyed by revision so cross-bundle setBlocks() calls
// (Vite server-function split) are detected via globalThis.__deco.revision.
// ---------------------------------------------------------------------------

let _redirectMap: RedirectMap | null = null;
let _redirectMapRevision: string | null = null;

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * CORS headers for the `?renderJson` response, from
 * {@link DecoWorkerEntryOptions.pageJsonCors}. `?renderJson` is public page data
 * (secrets + request-derived keys are stripped), so the default is `"*"` — any
 * origin, no credentials (the standard public-API CORS). `false` turns it off;
 * a list reflects an allow-listed request Origin *with* credentials.
 */
function pageJsonCorsHeaders(
  request: Request,
  cors: string[] | "*" | false | undefined,
): Record<string, string> {
  if (cors === false) return {}; // explicitly disabled
  const effective = cors ?? "*"; // default: any origin (no credentials)
  const base = {
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, If-None-Match, Authorization",
    "Access-Control-Expose-Headers": "ETag",
  };
  if (effective === "*") {
    return { ...base, "Access-Control-Allow-Origin": "*" };
  }
  const origin = request.headers.get("origin");
  if (origin && effective.includes(origin)) {
    return {
      ...base,
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Credentials": "true",
      Vary: "Origin",
    };
  }
  return {}; // origin not allow-listed → no CORS headers
}

// ---------------------------------------------------------------------------
// Stale-while-revalidate: one background render per entry, after the stale body
// ---------------------------------------------------------------------------

/**
 * How long a claimed revalidation blocks the next one for the same entry. A
 * render that neither settles nor fails (its I/O cancelled under it) must not
 * pin the entry stale for the rest of the SWR window.
 */
const REVALIDATION_CLAIM_MS = 30_000;

/**
 * Claims the background revalidation of a cache entry in this isolate: the
 * returned function hands back a `release`, or `null` when one is already
 * running. Every STALE-HIT used to start its own full re-render: a stale page
 * that several visitors asked for at once was rendered once per visitor, on the
 * same single-threaded isolate, so each of them waited on all of those renders.
 * One refresh per entry is what deco's own loader cache does
 * (`revalidationLocker` + `bgFlights`).
 */
function createRevalidationClaims(
  claimMs = REVALIDATION_CLAIM_MS,
): (key: string) => (() => void) | null {
  const claims = new Map<string, number>();
  return (key) => {
    const now = Date.now();
    const since = claims.get(key);
    if (since !== undefined && now - since < claimMs) return null;
    claims.set(key, now);
    return () => {
      if (claims.get(key) === now) claims.delete(key);
    };
  };
}

/**
 * Runs `start` once `resp`'s body has been fully handed to the client (or the
 * client went away). The re-render runs on the same isolate: started before the
 * return, its SSR (hundreds of ms of CPU) interleaves with delivering the stale
 * response, so the visitor the stale entry was meant to serve fast waits on the
 * render anyway. Kept alive with `waitUntil`, so `start` may itself call it.
 */
function afterBodySent(
  resp: Response,
  start: () => void,
  waitUntil: (promise: Promise<unknown>) => void,
): Response {
  if (!resp.body) {
    start();
    return resp;
  }
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  waitUntil(
    resp.body
      .pipeTo(writable)
      .catch(() => {
        // Client disconnected — still refresh the entry.
      })
      .finally(start),
  );
  return new Response(readable, resp);
}

/** Kill switch for the content keys (see `keyedOnRevision`). */
const RESPONSE_CACHE_KEY_ENV = "DECO_RESPONSE_CACHE_KEY";
/** A response's content key in two parts (`pageContentKeyParts`, `@decocms/blocks/cms`). */
type ContentKeyParts = { slot: string; content: string | null };
/** Stamped on a response-cache entry under `onContentChange: "stale"`: the content it rendered. */
const CONTENT_HEADER = "X-Deco-Content";
/** Set on a cached copy whose content changed since it was stored: served as stale, never fresh. */
const CONTENT_STALE_HEADER = "X-Cache-Content-Stale";
/** Env var choosing `onContentChange` when the option is unset. */
const ON_CONTENT_CHANGE_ENV = "DECO_CACHE_ON_CONTENT_CHANGE";

/**
 * Creates a Cloudflare Worker fetch handler that wraps a TanStack Start
 * server entry with intelligent edge caching.
 */
const CLIENT_ERROR_MAX_BYTES = 16_000;
const CLIENT_ERROR_KEYS = [
  "error.name",
  "error.message",
  "error.stack",
  "error.cause",
  "page.url",
  "page.referrer",
  "page.ms_since_load",
  "page.nav_type",
  "page.history_length",
  "page.visibility",
  "client.ua",
  "client.viewport",
  "client.online",
  "client.connection",
  "client.ts",
] as const;

/** Reads a body up to `max` bytes; returns null (and cancels) past the cap. */
async function readCapped(
  body: ReadableStream<Uint8Array> | null,
  max: number,
): Promise<string | null> {
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(buf);
}

export function createDecoWorkerEntry(
  serverEntry: ServerEntry,
  options: DecoWorkerEntryOptions = {},
): {
  fetch(
    request: Request,
    env: Record<string, unknown>,
    ctx: WorkerExecutionContext,
  ): Promise<Response>;
} {
  const claimRevalidation = createRevalidationClaims();
  // `/live/_meta` reads the admin schema from the `ASSETS` binding when the
  // build published it as a static asset (`decoVitePlugin({ metaAsset: true })`).
  // Registered here so no site has to remember a setup call; inert for builds
  // that keep the schema in the bundle, since they never ask for the asset.
  setMetaAssetFetcher((assetPath) => {
    const assets = getRuntimeEnv()?.ASSETS as
      | { fetch(req: Request): Promise<Response> }
      | undefined;
    // Only the path matters to the binding; the host is a placeholder.
    return assets ? assets.fetch(new Request(new URL(assetPath, "https://assets.invalid"))) : null;
  });

  const {
    admin,
    detectProfile: customDetect,
    deviceSpecificKeys = true,
    buildSegment: rawBuildSegment,
    purgeTokenEnv = "PURGE_TOKEN",
    bypassPaths,
    extraBypassPaths = [],
    fingerprintedAssetPattern = FINGERPRINTED_ASSET_RE,
    stripTrackingParams: shouldStripTracking = true,
    redirects: redirectsOpt,
    previewShell: customPreviewShell,
    cacheVersionEnv = "BUILD_HASH",
    onContentChange: onContentChangeOpt,
    dataCacheOnDeployEnv = "DECO_DATA_CACHE_ON_DEPLOY",
    securityHeaders: securityHeadersOpt,
    csp: cspOpt,
    cspMode = "report-only",
    autoInjectGeoCookies: geoOpt = true,
    geoCacheKey: geoCacheKeyOpt = "auto",
    safeCookies: safeCookiesOpt = DEFAULT_SAFE_COOKIES,
    staticPaths: staticPathsOpt = DEFAULT_STATIC_PATHS,
    cdnCacheControl: cdnCacheControlOpt = "serverfn-segment",
    serveStale: serveStaleOpt,
    observability: observabilityOpt,
    edgeCacheTelemetry: edgeCacheTelemetryOpt = true,
    outboundUserAgent: outboundUserAgentOpt,
    speculationRules: speculationRulesOpt,
  } = options;

  // Before the first request builds the redirect map — the map keys its rules
  // for the semantics in force when it is built.
  setRedirectSemantics(redirectsOpt?.semantics ?? "legacy");
  const skipCmsRedirects = redirectsOpt?.skip;

  // Speculation Rules — store the site-wide config in the shared singleton so
  // DecoRootLayout (SSR) emits the tag in <head>. Inert unless the site opts in.
  setSpeculationRules(speculationRulesOpt);

  // Patch global fetch once so every outbound request — apps calling
  // `fetch` directly, RequestContext.fetch, instrumentedFetch — carries a
  // User-Agent. Workers sends none by default, which WAFs on partner
  // origins read as bot traffic. Set-if-absent: callers that set their
  // own UA are untouched.
  if (outboundUserAgentOpt !== false) {
    installDefaultUserAgent(outboundUserAgentOpt);
  }

  // When geoCacheKey is "auto", install the module-level listener that watches
  // the decofile for website/matchers/location.ts. The listener is registered
  // only once regardless of how many times this factory is called, so there is
  // no listener accumulation in tests or dynamic worker-composition scenarios.
  if (geoCacheKeyOpt === "auto") {
    installAutoGeoListener();
  }

  // Draft preview (pull-based): getter DI + previewHosts sync. Inert unless
  // the site opts in via `previewHosts` / DECO_ALLOWED_PREVIEW_HOSTS.
  installDraftPreviewListener();

  /** Resolve the effective geo granularity for the current request. */
  function effectiveGeoKey(): "off" | "country" | "region" | "city" {
    return geoCacheKeyOpt === "auto" ? _autoGeoKey : geoCacheKeyOpt;
  }

  // Backfill `regionId` from Cloudflare geo when the consumer's buildSegment
  // doesn't set one. Without this, sites using website/matchers/location.ts
  // get a single cached response per device that leaks across regions: the
  // first visitor's resolved variant gets served to everyone. With this,
  // existing sites get region-segmented cache "for free" on bump — no
  // worker-entry.ts edit required.
  function readRegionFromRequest(request: Request): string | undefined {
    // Trust the Cloudflare-injected `request.cf` first — it can't be spoofed
    // by clients. Fall back to the `cf-region-code` header for environments
    // that surface geo only via headers (e.g. tests, non-CF proxies).
    const cf = (request as unknown as { cf?: { regionCode?: string } }).cf;
    if (cf?.regionCode) return cf.regionCode;
    const fromHeader = request.headers.get("cf-region-code");
    return fromHeader || undefined;
  }

  // Sites generated by older migration templates set `regionId` from the
  // Cloudflare state on every request, which splits every page's cache ~27x
  // (one copy per BR state) even when no content varies by location. The
  // framework already does this backfill below, and only when a location
  // matcher exists — so flag the redundant, unconditional version once.
  let warnedGeoSegment = false;
  /**
   * Whether `effectiveGeoKey() === "off"` is a real answer or just the
   * pre-hydration default. Under `geoCacheKey: "auto"` a request that lands
   * before the decofile loads would otherwise latch the warning below and tell
   * the team to delete a geo fallback its location matcher actually needs. An
   * explicit `geoCacheKey` has no such race.
   */
  function geoKeySettled(): boolean {
    return geoCacheKeyOpt !== "auto" || _autoGeoSettled;
  }
  const buildSegment = rawBuildSegment
    ? (request: Request): SegmentKey => {
        const seg = rawBuildSegment(request);
        if (
          !warnedGeoSegment &&
          seg.regionId &&
          effectiveGeoKey() === "off" &&
          geoKeySettled() &&
          seg.regionId === readRegionFromRequest(request)
        ) {
          warnedGeoSegment = true;
          console.warn(
            `[deco] buildSegment sets regionId to the Cloudflare region ("${seg.regionId}") ` +
              "but no website/matchers/location.ts block exists, so every page's edge cache " +
              "is split per region for nothing. Return only the VTEX regionId from buildSegment " +
              'and let geoCacheKey: "auto" backfill the region when a location matcher is added.',
          );
        }
        if (seg.regionId) return seg;
        if (effectiveGeoKey() === "off") return seg;
        const region = readRegionFromRequest(request);
        return region ? { ...seg, regionId: region } : seg;
      }
    : undefined;

  const safeCookieSet = new Set(safeCookiesOpt);

  // One warning per worker instance, not per request — same pattern as
  // `warnedLongMaxAge` in @decocms/blocks/sdk/cachedLoader.
  let warnedMatchProfile = false;

  // Build the final security headers map (merged defaults + custom + CSP)
  const secHeaders: Record<string, string> | null = (() => {
    if (securityHeadersOpt === false) return null;
    const base = { ...DEFAULT_SECURITY_HEADERS };
    // Ship an enforcement `frame-ancestors` CSP by default so the deco
    // admin/studio can embed the storefront for live preview without every
    // site copy-pasting the directive into its worker entry. A site can
    // override the whole header via securityHeaders["Content-Security-Policy"]
    // (the merge loop below wins) or disable all security headers with `false`.
    base["Content-Security-Policy"] = DEFAULT_FRAME_ANCESTORS_CSP;
    if (securityHeadersOpt) {
      for (const [k, v] of Object.entries(securityHeadersOpt)) base[k] = v;
    }
    if (cspOpt && cspOpt.length > 0) {
      base["Content-Security-Policy-Report-Only"] = cspOpt.join("; ");
    }
    return base;
  })();

  // The enforced frame-ancestors value that ends up on `Content-Security-Policy`
  // (site override wins, else the deco default). Reused when we build the
  // enforced nonce CSP so framing protection is preserved.
  const frameAncestorsCsp = secHeaders?.["Content-Security-Policy"] ?? DEFAULT_FRAME_ANCESTORS_CSP;

  function applySecurityHeaders(resp: Response, nonce?: string): Response {
    if (!secHeaders) return resp;
    const ct = resp.headers.get("content-type") ?? "";
    if (!ct.includes("text/html")) return resp;
    const out = new Response(resp.body, resp);
    for (const [k, v] of Object.entries(secHeaders)) {
      if (!out.headers.has(k)) out.headers.set(k, v);
    }
    // Enforced nonce CSP: enforce mode + a real nonce + a non-cacheable
    // response only. On a cacheable response a per-request nonce baked into the
    // (cached) body would desync from the header on the next HIT and block every
    // script, so those stay report-only. `CDN-Cache-Control` is decided at the
    // single response exit just before this call, so `no-store` is reliable here.
    if (
      cspMode === "enforce" &&
      nonce &&
      cspOpt &&
      cspOpt.length > 0 &&
      (out.headers.get("CDN-Cache-Control") ?? "").includes("no-store")
    ) {
      out.headers.delete("Content-Security-Policy-Report-Only");
      out.headers.set(
        "Content-Security-Policy",
        buildEnforcedCsp(cspOpt, frameAncestorsCsp, nonce),
      );
    }
    return out;
  }

  // DEFAULT_BYPASS_PATHS is always included, even when a site passes its own
  // `bypassPaths`. It used to be replaced, so a site adding one path silently
  // lost `/deco/`, `/live/` and `/.decofile` — framework routes that must never
  // be cached. Cache configuration from a site can tighten, never loosen.
  const allBypassPaths = [
    ...new Set([...DEFAULT_BYPASS_PATHS, ...(bypassPaths ?? []), ...extraBypassPaths]),
  ];

  // The logged-in bypass below reads `segment.loggedIn`, which only ever exists
  // when the site supplies `buildSegment`. Without it, authenticated and
  // anonymous visitors share one edge entry.
  if (!rawBuildSegment) {
    console.warn(
      "[deco] createDecoWorkerEntry: no `buildSegment` configured — logged-in " +
        "visitors share the anonymous edge cache entry. Required before enabling " +
        "CDN caching.",
    );
  }

  // -- Helpers ----------------------------------------------------------------

  function isBypassPath(pathname: string): boolean {
    return allBypassPaths.some((bp) => pathname.startsWith(bp));
  }

  function isStaticAsset(pathname: string): boolean {
    if (fingerprintedAssetPattern.test(pathname)) return true;
    // Non-fingerprinted static paths (e.g., /fonts/)
    return staticPathsOpt.some((sp) => pathname.startsWith(sp));
  }

  /** Why a request skips the edge cache, or `null` when it is cacheable. */
  function nonCacheableReason(request: Request, url: URL): EdgeCacheBypassReason | null {
    if (request.method !== "GET") return `method:${request.method}`;
    if (isBypassPath(url.pathname)) return "bypass-path";
    // Draft preview: never cache a request in draft mode. Keys on the real
    // `?__draft=` param OR the navigation cookie (SPA nav after entry), gated
    // on an allowed preview host — see requestCarriesDraft.
    if (requestCarriesDraft(request, url)) return "draft-preview";
    if (url.searchParams.has("__deco_preview")) return "preview";
    if (url.searchParams.has("pathTemplate")) return "path-template";
    // Forced matcher results must never be served from (or stored in) the
    // shared edge cache.
    if (url.searchParams.has(DECO_MATCHERS_OVERRIDE_PARAM)) return "matchers-override";
    if (request.headers.has(DECO_MATCHERS_OVERRIDE_PARAM)) return "matchers-override";
    return null;
  }

  // -- Edge cache telemetry (observation only, see ./edgeCacheTelemetry) ------

  function requestColo(request: Request): string | undefined {
    const colo = (request as unknown as { cf?: { colo?: unknown } }).cf?.colo;
    return typeof colo === "string" && colo ? colo : undefined;
  }

  /**
   * Stamp edge-cache attributes on the active span (the request root span).
   * Skipped entirely — no hashing — when disabled or when there is no span.
   * Never throws: observability must not fail the request.
   */
  function stampEdgeCache(build: () => Record<string, string | undefined>): void {
    if (!edgeCacheTelemetryOpt || !getActiveSpan()) return;
    try {
      for (const [k, v] of Object.entries(build())) {
        if (v !== undefined) setSpanAttribute(k, v);
      }
    } catch {
      /* swallow — observability must never fail the request */
    }
  }

  /** The dimensions of the key a request was looked up under. */
  function stampEdgeCacheKey(
    request: Request,
    env: Record<string, unknown>,
    kind: EdgeCacheKind,
    profile: string,
    keyUrl: string,
    segment: SegmentKey | undefined,
  ): void {
    stampEdgeCache(() => {
      const serialized = segment ? hashSegment(segment) : undefined;
      return {
        [EdgeCacheAttr.KIND]: kind,
        [EdgeCacheAttr.PROFILE]: profile,
        [EdgeCacheAttr.VERSION]: getBuildHash(env).slice(0, 8) || undefined,
        [EdgeCacheAttr.COLO]: requestColo(request),
        [EdgeCacheAttr.SEGMENT_HASH]: serialized !== undefined ? fnv1aHex(serialized) : undefined,
        [EdgeCacheAttr.SEGMENT_SHAPE]:
          serialized !== undefined ? segmentShape(serialized) : undefined,
        [EdgeCacheAttr.KEY_HASH]: fnv1aHex(keyUrl),
        [EdgeCacheAttr.KEY_PARTS]: cacheKeyParts(keyUrl),
      };
    });
  }

  function stampEdgeCacheBypass(
    request: Request,
    kind: EdgeCacheKind,
    reason: EdgeCacheBypassReason,
    profile?: string,
  ): void {
    stampEdgeCache(() => ({
      [EdgeCacheAttr.STATUS]: "BYPASS",
      [EdgeCacheAttr.BYPASS_REASON]: reason,
      [EdgeCacheAttr.KIND]: kind,
      [EdgeCacheAttr.PROFILE]: profile,
      [EdgeCacheAttr.COLO]: requestColo(request),
    }));
  }

  function stampEdgeCacheStore(decision: EdgeCacheStoreDecision, unsafeCookies?: string): void {
    stampEdgeCache(() => ({
      [EdgeCacheAttr.STORE]: decision,
      [EdgeCacheAttr.STORE_UNSAFE_COOKIES]: unsafeCookies,
    }));
  }

  /**
   * `cache.put` inside the `deco.cache.store` span, with what the put did on
   * that span (`stored`, `skipped:too-large`, `error`, …). It runs in
   * `waitUntil`, after the root span has ended, so the outcome cannot go on the
   * root — the child shares its trace id. Returns what `put` returned.
   */
  async function putWithOutcome(
    put: () => Promise<ResponseCachePutResult>,
  ): Promise<ResponseCachePutResult> {
    try {
      const result = await put();
      if (edgeCacheTelemetryOpt) setSpanAttribute(EdgeCacheAttr.STORE_OUTCOME, result);
      return result;
    } catch (err) {
      // Not expected: `put` swallows adapter errors itself.
      if (edgeCacheTelemetryOpt) setSpanAttribute(EdgeCacheAttr.STORE_OUTCOME, "error");
      throw err;
    }
  }

  function getProfile(url: URL): CacheProfileName {
    // For TanStack GET server-fn requests, resolve the page path embedded in
    // the payload so the data request inherits the PAGE's profile (product /
    // search / static) instead of the generic "listing" derived from the
    // `/_serverFn/...` pathname. This is what makes SPA-navigation data
    // requests cache as long as their HTML documents (e.g. PDP 5min) and hit
    // the edge like full reloads do. Falls back to the request URL when no
    // embedded path is found.
    const pagePath = serverFnPagePath(url);
    const target = pagePath ? new URL(pagePath, url.origin) : url;
    if (customDetect) {
      const custom = customDetect(target);
      if (custom !== null) return custom;
    }
    return detectCacheProfile(target);
  }

  const KNOWN_SEGMENT_FIELDS = new Set(["device", "loggedIn", "salesChannel", "regionId", "flags"]);

  function hashSegment(seg: SegmentKey): string {
    const parts: string[] = [seg.device];
    if (seg.loggedIn) parts.push("auth");
    if (seg.salesChannel) parts.push(`sc=${seg.salesChannel}`);
    if (seg.regionId) parts.push(`r=${seg.regionId}`);
    if (seg.flags?.length) parts.push(`f=${seg.flags.sort().join(",")}`);
    // Custom dimensions (anything beyond the known fields above) are
    // serialized generically so they aren't silently dropped from the
    // cache key — see #284.
    const customKeys = Object.keys(seg)
      .filter((k) => !KNOWN_SEGMENT_FIELDS.has(k) && seg[k] !== undefined)
      .sort();
    for (const k of customKeys) {
      const v = seg[k];
      if (v === "" || v === false || (Array.isArray(v) && v.length === 0)) {
        continue;
      }
      const serialized = Array.isArray(v) ? [...v].sort().join(",") : v === true ? "" : String(v);
      parts.push(serialized ? `${k}=${serialized}` : k);
    }
    return parts.join("|");
  }

  /**
   * Resolve the per-deploy cache-key version with this priority:
   *   1. `env[cacheVersionEnv]` — explicit override (e.g. `wrangler
   *      deploy --var BUILD_HASH:foo`). Wins so callers can always
   *      force a specific value.
   *   2. `__DECO_BUILD_HASH__` — build-time constant injected by
   *      `decoVitePlugin()` from WORKERS_CI_COMMIT_SHA / git rev-parse.
   *      This is the production path on Cloudflare Workers Builds.
   *   3. Empty string — versioning disabled (legacy pre-plugin sites).
   */
  function getBuildHash(env: Record<string, unknown>): string {
    if (cacheVersionEnv === false) return "";
    const fromEnv = (env[cacheVersionEnv] as string) || "";
    if (fromEnv) return fromEnv;
    return typeof __DECO_BUILD_HASH__ !== "undefined" ? __DECO_BUILD_HASH__ : "";
  }

  function readRequestCookie(request: Request, name: string): string | undefined {
    for (const pair of (request.headers.get("cookie") ?? "").split(";")) {
      const idx = pair.indexOf("=");
      if (idx <= 0) continue;
      if (pair.slice(0, idx).trim() !== name) continue;
      const raw = pair.slice(idx + 1).trim();
      // Decode once so this matches TanStack's getCookies() used during SSR
      // (see cms/resolve.ts) — otherwise the worker's cache key and the render
      // could disagree on the cohort. The deco_segment value is raw base64 (no
      // percent-escapes), so decoding is a no-op for it and safe in general.
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
    return undefined;
  }

  function isServerFnPathname(pathname: string): boolean {
    return pathname.startsWith("/_serverFn/") || pathname.startsWith("/_server/");
  }

  /**
   * Whether this `/_serverFn` request may be cached by Cloudflare's CDN.
   *
   * True only when the URL carries a `__cseg` marker (put there by
   * `decoServerFnFetch` on the client) AND recomputing the segment from this
   * request produces the same token. When it matches, the CDN's key — the raw
   * URL — is equivalent to the Worker's synthetic key, so serving from the CDN
   * cannot cross segments.
   *
   * Fail-closed on every axis: no marker (bot, curl, old client), diverging
   * marker, forged marker, stale build, logged-in / region / sales channel, a
   * custom segment dimension, a bot UA, or an A/B cohort cookie all keep
   * today's `no-store`. The worst case is not caching — never a wrong response.
   *
   * `isBot` and the A/B cookie are checked HERE rather than inside
   * `segmentToken` because they are request-only: the client cannot observe
   * them, and they are exactly the two dimensions the original site-level
   * version missed. They must use the same `isBot` / `segmentCacheToken` that
   * `buildCacheKey` uses — keying and releasing off different predicates is how
   * the two silently diverge.
   */
  function cdnCacheableServerFn(request: Request, url: URL, env: Record<string, unknown>): boolean {
    if (!isServerFnPathname(url.pathname)) return false;

    const marker = url.searchParams.get(CSEG_PARAM);
    if (!marker) return false;

    // Without buildSegment the logged-in bypass is inert (see the boot warning),
    // so there is nothing reliable to verify the marker against.
    if (!buildSegment) return false;

    // `__bot=1` in buildCacheKey: bots render every section eagerly (~10x
    // payload). Letting the CDN share one entry would serve that to humans, or
    // the deferred one to crawlers.
    if (isBot(request.headers.get("user-agent") ?? undefined)) return false;

    // `__abf` in buildCacheKey: an A/B visitor must not get another cohort's
    // cached variant.
    if (segmentCacheToken(parseSegmentCookie(readRequestCookie(request, SEGMENT_COOKIE)))) {
      return false;
    }

    // `__cf_geo` in buildCacheKey is a dimension the segment descriptor does not
    // carry: it comes from `buildGeoCacheParam` (country/region/city) rather
    // than from `buildSegment`. Fold it in so two visitors keyed differently by
    // the Worker can never share a URL.
    const expected = segmentToken(
      requestSegmentDescriptor(request),
      buildSegment(request).loggedIn === true,
      getBuildHash(env),
    );
    return expected !== null && marker === expected;
  }

  /**
   * The full set of dimensions the Worker keys this request on, as one string.
   *
   * MUST stay in step with `buildCacheKey` — it is the same question ("what
   * makes this response different from another visitor's?") asked in a form
   * that fits in a URL. A dimension present there and missing here is a
   * cross-visitor leak, which is why both read the same helpers rather than
   * re-deriving anything.
   */
  function requestSegmentDescriptor(request: Request): string {
    if (!buildSegment) return "";
    const parts = [hashSegment(buildSegment(request))];

    const geo = buildGeoCacheParam(
      (request as unknown as { cf?: Record<string, string> }).cf,
      effectiveGeoKey(),
    );
    if (geo) parts.push(`geo=${geo}`);

    return parts.join("|");
  }

  function requestCarriesTracking(url: URL): boolean {
    if (hasTrackingParams(url.toString())) return true;
    if (url.pathname.startsWith("/_serverFn/") || url.pathname.startsWith("/_server/")) {
      const payload = url.searchParams.get("payload");
      return !!payload && payloadHasTrackingParams(payload);
    }
    return false;
  }

  function buildCacheKey(
    request: Request,
    env: Record<string, unknown>,
  ): { key: Request; segment?: SegmentKey } {
    const url = new URL(request.url);

    if (shouldStripTracking) {
      const cleanPath = cleanPathForCacheKey(url.toString());
      const cleanUrl = new URL(cleanPath, url.origin);
      url.search = cleanUrl.search;
    }

    // For GET server-fn requests (SPA navigation data), the page being loaded
    // is encoded in the `payload` arg. Canonicalize it and strip variant params
    // (skuId/idsku) that the loader ignores — otherwise `/p?skuId=X` and `/p`
    // get distinct keys and every variant-carrying PDP→PDP nav MISSes, even
    // though the resolved response is identical. Keeps PLP filter params intact.
    if (url.pathname.startsWith("/_serverFn/") || url.pathname.startsWith("/_server/")) {
      const payload = url.searchParams.get("payload");
      if (payload) {
        url.searchParams.set("payload", canonicalizeServerFnPayloadForCacheKey(payload));
      }
    }

    const version = getBuildHash(env);
    if (version) {
      url.searchParams.set("__v", version);
    }

    // Include CF geo data in cache key so location matcher results don't leak
    // across different geos. Granularity is controlled by `geoCacheKey`:
    // "city" (default) → country|region|city, "region" → country|region,
    // "country" → country only, "off" → omitted entirely.
    const geoParam = buildGeoCacheParam(
      (request as unknown as { cf?: Record<string, string> }).cf,
      effectiveGeoKey(),
    );
    if (geoParam) url.searchParams.set("__cf_geo", geoParam);

    // Bots render every section eagerly (shouldDeferSection short-circuits in
    // resolve.ts), producing a ~10x larger HTML payload (all eager-section
    // props serialized into the SSR hydration blob). Key bots into a SEPARATE
    // bucket so a crawler / Lighthouse / PageSpeed request can never poison the
    // shared human cache entry (and vice-versa). This MUST use the same `isBot`
    // predicate that gates shouldDeferSection — keying off a different bot
    // regex (e.g. requestContext's BOT_RE, which misses Lighthouse/Semrush)
    // would let the key and render decisions diverge and re-introduce poisoning.
    if (isBot(request.headers.get("user-agent") ?? undefined)) {
      url.searchParams.set("__bot", "1");
    }

    // Programmatic, non-navigation fetches (the PLP "Ver mais"/load-more AJAX,
    // embeds, server-to-server) read the static SSR HTML and can't run the
    // client-side deferred-section resolution, so the origin renders every
    // section eagerly for them (isProgrammaticFetch in cms/resolve.ts) — the
    // same ~10x larger payload as bots. Key them into a SEPARATE `__fetch=1`
    // bucket so a fetch-triggered eager response never poisons the navigation
    // (deferred) entry, and vice-versa. MUST use the same `Sec-Fetch-Dest:
    // empty` signal as isProgrammaticFetch so the key and render decisions can't
    // diverge. `/_serverFn` (SPA-nav data) is excluded: it sends the same
    // `Sec-Fetch-Dest: empty` but is NOT a programmatic fetch — it renders
    // through DecoPageRenderer and so keeps the same deferred split as the
    // document (isProgrammaticFetch bails on isClientNavigation for the same
    // reason). It needs no bucket of its own here: its cache key is the
    // `/_serverFn/...` pathname + canonicalized payload, which can never
    // collide with a document entry.
    const secFetchDest = request.headers.get("sec-fetch-dest");
    const isServerFnPath =
      url.pathname.startsWith("/_serverFn/") || url.pathname.startsWith("/_server/");
    if (!isServerFnPath && secFetchDest === "empty") {
      url.searchParams.set("__fetch", "1");
    }

    // A/B cohort split: fold the sticky `deco_segment` cookie into the cache
    // key so each variant keeps its own cached HTML. The cookie carries the
    // traffic fingerprint (see sdk/flags.ts), so a `traffic` change lands
    // cohorts in fresh buckets. Empty for non-A/B visitors (no cookie) → they
    // keep sharing one entry. A freshly-assigned visitor sets the cookie on the
    // response, which is not a "safe" cookie, so that one response bypasses the
    // cache and never poisons the shared entry.
    const flagToken = segmentCacheToken(
      parseSegmentCookie(readRequestCookie(request, SEGMENT_COOKIE)),
    );
    if (flagToken) {
      url.searchParams.set("__abf", flagToken);
    }

    if (buildSegment) {
      const segment = buildSegment(request);
      url.searchParams.set("__seg", hashSegment(segment));
      return { key: new Request(url.toString(), { method: "GET" }), segment };
    }

    if (deviceSpecificKeys) {
      const device = isMobileUA(request.headers.get("user-agent") ?? "") ? "mobile" : "desktop";
      url.searchParams.set("__cf_device", device);
    }

    return { key: new Request(url.toString(), { method: "GET" }) };
  }

  // -- Purge handler ----------------------------------------------------------

  interface PurgeRequestBody {
    paths?: string[];
    countries?: string[];
    /** Sales channels to include in segment combos. Defaults to ["1"]. */
    salesChannels?: string[];
    /** Region IDs to include in segment combos. Each ID generates additional entries. */
    regionIds?: string[];
  }

  function buildPurgeSegments(body: PurgeRequestBody): SegmentKey[] {
    const devices: Array<"mobile" | "desktop"> = ["mobile", "desktop"];
    const channels = body.salesChannels ?? ["1"];
    const regions: Array<string | undefined> = [undefined, ...(body.regionIds ?? [])];

    const segments: SegmentKey[] = [];
    for (const device of devices) {
      for (const salesChannel of channels) {
        for (const regionId of regions) {
          segments.push({ device, salesChannel, regionId });
        }
      }
      segments.push({ device });
    }
    return segments;
  }

  // Constant-time string compare — avoids a byte-wise timing side-channel on the
  // purge token. Length is not secret here, so a fast length-mismatch reject is fine.
  function timingSafeEqualStr(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
  }

  // Shared auth for the cache purge endpoints. Returns a Response when the request
  // is unauthorized or purge is disabled, or null when authorized. Single source
  // of truth so /_cache/purge and /_cache/purge-loaders can't drift.
  function authorizePurge(request: Request, env: Record<string, unknown>): Response | null {
    if (purgeTokenEnv === false) {
      return new Response("Purge disabled", { status: 404 });
    }
    const token = (env[purgeTokenEnv] as string) || "";
    const auth = request.headers.get("Authorization") ?? "";
    if (!token || !timingSafeEqualStr(auth, `Bearer ${token}`)) {
      return new Response("Unauthorized", { status: 401 });
    }
    return null;
  }

  async function handlePurge(request: Request, env: Record<string, unknown>): Promise<Response> {
    const denied = authorizePurge(request, env);
    if (denied) return denied;

    let body: PurgeRequestBody;
    try {
      body = await request.json();
    } catch {
      return new Response("Invalid JSON body", { status: 400 });
    }

    const paths = body.paths;
    if (!Array.isArray(paths) || paths.length === 0) {
      return new Response('Body must include "paths": ["/", "/page"]', { status: 400 });
    }

    const geoVariants = body.countries ?? [];

    const cache = responseCache(request, env);

    if (!cache) {
      return Response.json({ purged: [], total: 0, note: "Cache storage unavailable" });
    }

    const baseUrl = new URL(request.url).origin;
    const purged: string[] = [];

    const geoKeys: (string | null)[] = [null, ...geoVariants];

    // Bots (`__bot=1`) and programmatic fetches (`__fetch=1`) are each keyed
    // into a separate bucket (see buildCacheKey), so purge every combination.
    // The param-set order below MUST mirror buildCacheKey exactly (__v,
    // __cf_geo, __bot, __fetch, then __seg/__cf_device) so the purge key
    // byte-matches the stored key.
    const botVariants = [false, true] as const;
    const fetchVariants = [false, true] as const;

    for (const p of paths) {
      if (buildSegment) {
        const segments = buildPurgeSegments(body);
        for (const seg of segments) {
          for (const cc of geoKeys) {
            for (const bot of botVariants) {
              for (const fetchReq of fetchVariants) {
                const url = new URL(p, baseUrl);
                const purgeVersion = getBuildHash(env);
                if (purgeVersion) url.searchParams.set("__v", purgeVersion);
                if (cc) url.searchParams.set("__cf_geo", cc);
                if (bot) url.searchParams.set("__bot", "1");
                if (fetchReq) url.searchParams.set("__fetch", "1");
                url.searchParams.set("__seg", hashSegment(seg));
                const key = new Request(url.toString(), { method: "GET" });
                try {
                  if (await cache.delete(key)) {
                    const tags = [
                      hashSegment(seg),
                      cc,
                      bot ? "bot" : null,
                      fetchReq ? "fetch" : null,
                    ]
                      .filter(Boolean)
                      .join(", ");
                    purged.push(`${p} (${tags})`);
                  }
                } catch {
                  /* ignore */
                }
              }
            }
          }
        }
      } else {
        const devices = deviceSpecificKeys ? (["mobile", "desktop"] as const) : ([null] as const);

        for (const device of devices) {
          for (const cc of geoKeys) {
            for (const bot of botVariants) {
              for (const fetchReq of fetchVariants) {
                const url = new URL(p, baseUrl);
                const purgeVersion = getBuildHash(env);
                if (purgeVersion) url.searchParams.set("__v", purgeVersion);
                if (cc) url.searchParams.set("__cf_geo", cc);
                if (bot) url.searchParams.set("__bot", "1");
                if (fetchReq) url.searchParams.set("__fetch", "1");
                if (device) url.searchParams.set("__cf_device", device);
                const key = new Request(url.toString(), { method: "GET" });
                try {
                  if (await cache.delete(key)) {
                    const parts = [device, cc, bot ? "bot" : null, fetchReq ? "fetch" : null]
                      .filter(Boolean)
                      .join(", ");
                    purged.push(parts ? `${p} (${parts})` : p);
                  }
                } catch {
                  /* ignore */
                }
              }
            }
          }
        }
      }
    }

    return Response.json({ purged, total: purged.length });
  }

  // Purge the in-memory loader/commerce cache for THIS isolate. Same auth as
  // handlePurge (Bearer `purgeTokenEnv`). Per-isolate by nature — the isolate
  // that serves this request clears its cache; other live isolates keep theirs
  // until they're recycled or hit too. For a guaranteed global flush, redeploy
  // (loader cache keys are build-hash versioned; preserved `fetch:*` entries are
  // not — see `dataCacheOnDeployEnv`).
  async function handlePurgeLoaders(
    request: Request,
    env: Record<string, unknown>,
  ): Promise<Response> {
    const denied = authorizePurge(request, env);
    if (denied) return denied;
    clearLoaderCache();
    return Response.json({
      cleared: true,
      scope: "isolate",
      ...(options.cacheStorage
        ? { sharedStorage: "Entries expire by TTL; this endpoint clears memory only." }
        : {}),
    });
  }

  function responseCache(request: Request, env: Record<string, unknown>) {
    if (isDevMode()) return null;
    const context = getCacheStorageContext();
    if (context?.disabled && new URL(request.url).pathname !== "/_cache/purge") return null;
    let storage = context?.storage;
    // Purge is authenticated before this helper runs, and needs storage even though
    // ordinary Authorization-bearing requests bypass every shared cache.
    if (options.cacheStorage && new URL(request.url).pathname === "/_cache/purge") {
      try {
        storage = options.cacheStorage(env, request);
      } catch {
        return null;
      }
    }
    if (!options.cacheStorage) {
      const native =
        typeof caches !== "undefined"
          ? (caches as unknown as { default?: Cache }).default
          : undefined;
      storage = native ? createWebCacheStorage(native, new URL(request.url).origin) : null;
    }
    if (!storage) return null;
    const origin = new URL(request.url).origin;
    const build = getBuildHash(env);
    // Kill switch: every page keyed on the whole revision, as before.
    if (keyedOnRevision(env)) {
      return createResponseCache(storage, JSON.stringify([origin, build, getRevision()]));
    }
    // Each entry is keyed on the content of the page it renders, not on the
    // whole CMS revision: a publish re-renders the pages it changed, on their
    // next request and with the new content, and the others stay cached
    // (`pageContentKey`, `@decocms/blocks/cms`).
    //
    // The content key is fixed the first time this request uses a cache key
    // (the lookup, before the render), and the write goes under that same key.
    // A publish that lands while the page renders (another request's poll calls
    // `setBlocks` in this isolate) may leave the body with either content, so
    // the write is dropped: storing it under the new key would serve the old
    // content as fresh for the whole TTL.
    //
    // Under `onContentChange: "stale"` only the slot (which page) is in the
    // storage key and the content is stamped on the entry: a publish that
    // changed the page finds the entry flagged (`CONTENT_STALE_HEADER`), and the
    // callers serve it as stale, never as fresh.
    const staleOnChange = onContentChange(env) === "stale";
    const fixed = new Map<string, ContentKeyParts>();
    const contentKeyFor = (key: Request) => {
      let contentKey = fixed.get(key.url);
      if (contentKey === undefined) {
        contentKey = responseContentKeyParts(key);
        fixed.set(key.url, contentKey);
      }
      return contentKey;
    };
    const storageKey = ({ slot, content }: ContentKeyParts) =>
      staleOnChange || content === null ? slot : `${slot}:${content}`;
    const forKey = (key: Request) =>
      createResponseCache(storage, JSON.stringify([origin, build, storageKey(contentKeyFor(key))]));
    return {
      match: async (key: Request): Promise<Response | undefined> => {
        const { content } = contentKeyFor(key);
        const hit = await forKey(key).match(key);
        if (
          hit &&
          staleOnChange &&
          content !== null &&
          hit.headers.get(CONTENT_HEADER) !== content
        ) {
          hit.headers.set(CONTENT_STALE_HEADER, "content");
        }
        return hit;
      },
      put: async (key: Request, response: Response): Promise<ResponseCachePutResult> => {
        const cache = forKey(key);
        const atLookup = contentKeyFor(key);
        const now = responseContentKeyParts(key);
        if (now.slot !== atLookup.slot || now.content !== atLookup.content) {
          // Not awaited: the body is often one branch of a tee, whose cancel
          // settles only once the other branch is done too.
          void response.body?.cancel().catch(() => {});
          return "skipped:content-changed";
        }
        if (!staleOnChange || atLookup.content === null) return cache.put(key, response);
        const stamped = new Response(response.body, response);
        stamped.headers.set(CONTENT_HEADER, atLookup.content);
        stamped.headers.delete(CONTENT_STALE_HEADER);
        return cache.put(key, stamped);
      },
      delete: (key: Request) => forKey(key).delete(key),
    };
  }

  /** `onContentChange`, or the env var when the option is unset. */
  function onContentChange(env: Record<string, unknown>): "miss" | "stale" {
    if (onContentChangeOpt !== undefined) return onContentChangeOpt;
    const raw = env[ON_CONTENT_CHANGE_ENV];
    return typeof raw === "string" && raw.trim().toLowerCase() === "stale" ? "stale" : "miss";
  }

  /**
   * `DECO_RESPONSE_CACHE_KEY=revision`: the kill switch. The response cache keys
   * every page on the whole CMS revision and the loaders take the revision too,
   * as before the content keys. Set it in the Cloudflare dashboard to roll back
   * without a deploy.
   */
  function keyedOnRevision(env: Record<string, unknown>): boolean {
    const raw = env[RESPONSE_CACHE_KEY_ENV];
    return typeof raw === "string" && raw.trim().toLowerCase() === "revision";
  }

  /**
   * The content a cached response depends on: its page's `pageContentKeyParts`.
   * A GET server function is its page's navigation data, so it takes its
   * page's key; any other server function (a POST, whose page isn't in the
   * key) stays on the whole revision.
   */
  function responseContentKeyParts(key: Request): ContentKeyParts {
    const url = new URL(key.url);
    if (url.pathname.startsWith("/_serverFn") || url.pathname.startsWith("/_server/")) {
      const pagePath = serverFnPagePath(url);
      if (key.method !== "GET" || !pagePath) {
        return { slot: `rev:${getRevision() ?? ""}`, content: null };
      }
      return pageContentKeyParts(new URL(pagePath, url.origin).pathname);
    }
    return pageContentKeyParts(url.pathname);
  }

  // -- Admin route handler ---------------------------------------------------

  const ADMIN_NO_CACHE: Record<string, string> = {
    "Cache-Control": "no-store, no-cache, must-revalidate",
    "CDN-Cache-Control": "no-store",
    "Surrogate-Control": "no-store",
  };

  function addCors(response: Response, request: Request): Response {
    if (!admin) return response;
    const cors = admin.corsHeaders(request);
    const resp = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: new Headers(response.headers),
    });
    for (const [k, v] of Object.entries({ ...cors, ...ADMIN_NO_CACHE })) {
      resp.headers.set(k, v);
    }
    return resp;
  }

  async function handleClientErrorReport(request: Request): Promise<Response> {
    const done = () =>
      new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
    // Cap BEFORE buffering: the endpoint is unauthenticated, and `request.text()`
    // on a 100 MB upload would OOM the isolate. Chunked bodies carry no
    // content-length, so the stream is counted too.
    if (Number(request.headers.get("content-length") ?? 0) > CLIENT_ERROR_MAX_BYTES) return done();
    // Client aborting mid-upload makes `read()` throw — still a 204, not a 500.
    const raw = await readCapped(request.body, CLIENT_ERROR_MAX_BYTES).catch(() => null);
    if (raw === null) return done();

    // Allowlisted keys only, primitives only, namespaced under `report.` so a
    // forged body can never override trace/request ids or the attribute floor.
    const attrs: Record<string, string | number | boolean> = {};
    try {
      const parsed = JSON.parse(raw);
      for (const key of CLIENT_ERROR_KEYS) {
        const v = parsed?.[key];
        if (typeof v === "string") attrs[`report.${key}`] = v.slice(0, 6000);
        else if (typeof v === "number" || typeof v === "boolean") attrs[`report.${key}`] = v;
      }
    } catch {
      attrs["report.invalid"] = true;
    }
    const cf = (request as unknown as { cf?: Record<string, unknown> }).cf;
    logger.error("cms.error_fallback", {
      ...attrs,
      "error.side": "client",
      "client.colo": String(cf?.colo ?? ""),
      "client.country": String(cf?.country ?? ""),
      "client.asn": Number(cf?.asn ?? 0),
    });
    return done();
  }

  async function tryAdminRoute(request: Request): Promise<Response | null> {
    if (!admin) return null;

    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method;

    if (pathname === "/live/_meta") {
      if (method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: { ...admin.corsHeaders(request), ...ADMIN_NO_CACHE },
        });
      }
      const resp = await withTracing("deco.admin.meta", async () => admin.handleMeta(request));
      return addCors(resp, request);
    }

    if (pathname === "/.decofile") {
      if (method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: { ...admin.corsHeaders(request), ...ADMIN_NO_CACHE },
        });
      }
      if (method === "POST") {
        const resp = await withTracing("deco.admin.decofile.reload", () =>
          Promise.resolve(admin.handleDecofileReload(request)),
        );
        return addCors(resp, request);
      }
      const resp = await withTracing("deco.admin.decofile.read", async () =>
        admin.handleDecofileRead(),
      );
      return addCors(resp, request);
    }

    if (pathname === "/deco/_liveness") {
      return new Response("OK", {
        status: 200,
        headers: { "Content-Type": "text/plain", ...ADMIN_NO_CACHE },
      });
    }

    if ((pathname === "/live/previews" || pathname === "/live/previews/") && method === "GET") {
      const shell = customPreviewShell ?? buildPreviewShell();
      return new Response(shell, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          ...admin.corsHeaders(request),
          ...ADMIN_NO_CACHE,
        },
      });
    }

    if (pathname.startsWith("/live/previews/") && pathname !== "/live/previews/") {
      if (method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: { ...admin.corsHeaders(request), ...ADMIN_NO_CACHE },
        });
      }
      const pathComponent = pathname.slice("/live/previews/".length);
      const resp = await withTracing(
        "deco.admin.render",
        () => Promise.resolve(admin.handleRender(request)),
        { "cms.component": pathComponent || "(page)" },
      );
      return addCors(resp, request);
    }

    return null;
  }

  // -- Main fetch handler -----------------------------------------------------

  const handler = {
    async fetch(
      request: Request,
      env: Record<string, unknown>,
      ctx: WorkerExecutionContext,
    ): Promise<Response> {
      const startedAt = performance.now();
      const reqUrl = new URL(request.url);
      const method = request.method;

      // Deco-hosted preview hosts (`<site>.deco.site`,
      // `<site>.deco-cx.workers.dev`) inferred from the DECO_SITE_NAME
      // binding. Installed before any draft
      // gate runs (requestCarriesDraft participates in the cacheability
      // decision below). The binding is deploy-constant, so this is an
      // idempotent write.
      installDecoSiteHostFromEnv(env);

      // Inject CF geo data as cookies for location matchers (before anything reads cookies)
      if (geoOpt) {
        request = injectGeoCookies(request);
      }

      // Captured inside the withTracing scope so the outer post-response
      // path (response headers, metric labels, log attrs) can stamp the
      // trace ID without re-entering AsyncLocalStorage. The closure
      // captures whatever the framework span saw; if the bridge tracer
      // is a no-op, both stay empty strings and the header writes below
      // become no-ops.
      const identity = { requestId: "", traceId: "" };

      // Draft-preview decision — resolved inside RequestContext.run (below) so
      // the resolved decofile binds to the request bag before the render, then
      // lifted here so the cookie + no-store/noindex headers can be stamped on
      // the final response. Inert on non-preview builds/hosts.
      let draftDecision: DraftDecision = { previewing: false, setCookie: null, clearCookie: false };

      // Per-request CSP nonce (enforce mode only). Generated inside the
      // RequestContext.run below — before the render — so SSR components and the
      // router can read it from the bag, then lifted here so the enforced CSP
      // header built after the render carries the same value.
      let cspNonce: string | undefined;

      // Wrap the entire request in a RequestContext so that all code
      // in the call stack (loaders, invoke handlers, vtexFetchWithCookies)
      // can access the request and write response headers.
      const response = await RequestContext.run(request, async () => {
        // Stash env so request-scoped adapters (Workers Analytics Engine,
        // future binding-driven destinations) can resolve their bindings
        // via getRuntimeEnv() in sdk/otelAdapters.ts.
        setRuntimeEnv(env);

        // Fast-deploy: hydrate the in-memory decofile from KV on the first
        // request per isolate (awaited, ~10-30ms once), then opportunistically
        // poll for content changes (non-blocking, via ctx.waitUntil). No-op
        // unless the DECO_KV binding + DECO_FAST_DEPLOY are present —
        // non-migrated sites are unaffected.
        //
        // MUST come before reconfigureAppsOnce() and bindRequestDraft() below.
        // Both read the decofile, and both are one-shot/latching:
        //   - reconfigureAppsOnce() configures apps from the blocks it sees and
        //     latches `reinitPromise` forever. Running it first means a
        //     fastDeploy build (whose bundled decofile is `{}`) configures ZERO
        //     apps, and the only recovery is setBlocks()'s onChange listener,
        //     whose promise setBlocks drops unawaited — so the request would
        //     proceed with no app loaders registered.
        //   - bindRequestDraft() composes draft overrides into loadBlocks().
        await ensureBlocksHydrated(env, ctx);
        maybePollRevision(env, ctx);

        // First-request re-configuration of apps. autoconfigApps() runs at
        // module init (setup.ts), before `env` — and thus DECO_CRYPTO_KEY —
        // is available, so encrypted app credentials (VTEX appKey/appToken,
        // etc.) decrypt to null at startup. Now that env is in the ALS,
        // getEnvVar() can reach the key; re-run configure once so apps pick up
        // real credentials. No-op on every request after the first.
        await reconfigureAppsOnce();

        // RequestContext.run already resolved request.id from the
        // inbound headers (precedence: x-request-id → cf-ray → UUID).
        // Lift it into the closure so the response-write path below has
        // access without going back through ALS.
        identity.requestId = RequestContext.requestId ?? "";

        // W3C tracecontext propagation — parse the inbound `traceparent`
        // header so the OTLP trace exporter creates root spans under
        // the caller's trace ID. No-op when the header is absent or
        // malformed; the exporter falls back to a fresh trace ID.
        const incomingTraceparent = request.headers.get("traceparent");
        const remoteTrace = parseTraceparent(incomingTraceparent);
        if (remoteTrace) _setRequestTraceContext(remoteTrace);

        // Debug sampling: ?__d=<any> forces this request to be fully sampled
        // regardless of headSamplingRate. Lets operators trace a specific
        // production request without changing global sampling rates.
        if (new URL(request.url).searchParams.has("__d")) _setDebugSampled();

        // Resolve + bind any draft preview BEFORE the render, so every
        // loadBlocks() in the call stack sees the merged draft decofile via
        // the request bag. Cheap no-op unless the site opts in.
        draftDecision = await bindRequestDraft(request);

        // Wrap inner handler in a single root span carrying our normalized
        // path/method attributes. The framework span flows BOTH ways:
        //  - via the OTLP direct-POST tracer (when DECO_OTEL_TRACES_ENDPOINT
        //    is set) → ClickHouse `otel_traces`,
        //  - via the @opentelemetry/api bridge → CF Workers Observability
        //    when `observability.traces.enabled = true` in wrangler.jsonc.
        // See `configureTracerStack` in `otel.ts` for the composition.
        return withTracing(
          "deco.http.request",
          async () => {
            // Stamp identity on the root span so every child span +
            // every log emitted under the same active span carries
            // them. Done inside the span scope so getActiveSpan()
            // returns the right span. Cheap no-op for any of these
            // when no tracer is configured.
            if (identity.requestId) {
              setSpanAttribute("request.id", identity.requestId);
            }
            const spanCtx = getActiveSpan()?.spanContext?.();
            if (spanCtx?.traceId) {
              identity.traceId = spanCtx.traceId;
            }

            // Run app middleware (injects app state into RequestContext.bag,
            // runs registered middleware like VTEX cookie forwarding).
            // Publish the segment token so the SSR can hand it to the browser
            // (see sdk/cdnSegment). Only the server can compute this: region
            // comes from `request.cf`, which the client never sees. Per-request
            // via the RequestContext bag — a module-level global here would be
            // the layout-cache race all over again.
            if (buildSegment && cdnCacheControlOpt === "serverfn-segment") {
              const token = segmentToken(
                requestSegmentDescriptor(request),
                buildSegment(request).loggedIn === true,
                getBuildHash(env),
              );
              if (token) RequestContext.setBag(CSEG_BAG_KEY, token);
            }

            // CSP nonce (enforce mode only): produce it before the render and
            // publish it in the bag so `createDecoRouter` (router.options.ssr.nonce)
            // and the deco layout components pick it up while rendering. Lifted to
            // `cspNonce` so applySecurityHeaders below stamps the matching header.
            if (cspMode === "enforce") {
              cspNonce = generateNonce();
              RequestContext.setBag(NONCE_BAG_KEY, cspNonce);
            }

            const appMw = getAppMiddleware();
            const innerResponse = appMw
              ? await appMw(request, () => handleRequest(request, env, ctx))
              : await handleRequest(request, env, ctx);

            // Access log at debug — no-op in prod (default warn minLevel),
            // visible in dev with DECO_OTEL_LOGS_MIN_LEVEL=debug.
            // Must run inside the span so getSpan() returns the active root
            // span and trace_id is stamped on the log record.
            try {
              logRequest(request, innerResponse.status, performance.now() - startedAt, {
                ...(identity.requestId ? { "request.id": identity.requestId } : {}),
                ...(identity.traceId ? { "trace.id": identity.traceId } : {}),
              });
            } catch {
              /* swallow — observability must never fail the request */
            }

            return innerResponse;
          },
          {
            "http.method": method,
            "url.path": reqUrl.pathname,
          },
        );
      });

      // Deduplicate Set-Cookie headers — multiple layers (VTEX middleware,
      // invoke handlers, etc.) may independently append the same cookie.
      deduplicateSetCookies(response);

      // `CDN-Cache-Control` is decided here, at the single response exit, so no
      // branch can forget it. Two cases:
      //
      //  - `X-Cache: BYPASS` — the worker deliberately declined to cache, so
      //    the CDN must not either. A dozen call sites set this; some deleted
      //    the header, some didn't, and several still emitted the profile's
      //    public `Cache-Control` (`public, s-maxage=900`) on the way out.
      //  - header absent — a branch that returned before `dressResponse` and
      //    expressed no opinion. `?asJson`, `?renderJson`, proxied responses and
      //    the redirect paths all land here. Defaulting these to `no-store` is
      //    what makes the invariant hold: an early return can only ever be
      //    MORE restrictive than the cache layer, never accidentally public.
      //
      // A value already set by `dressResponse` (the cacheable path) is left
      // alone — that is the one branch that has actually reasoned about whether
      // the CDN key matches the worker key.
      const bypassed = response.headers.get("X-Cache") === "BYPASS";
      if (bypassed || !response.headers.has("CDN-Cache-Control")) {
        response.headers.set("CDN-Cache-Control", "no-store");
      }

      // A server function never answers a page: HTML there is a forged response
      // (CVE-2026-102989: TanStack Start ≤1.168.59 returned a client-injected
      // `result`, which h3 accepts as a response by its constructor's name). A
      // sandboxed opaque origin runs no script and reads no cookie, and the CDN
      // keeps no copy. Not covered by `securityHeaders: false` on purpose.
      if (
        isServerFnPathname(new URL(request.url).pathname) &&
        (response.headers.get("content-type") ?? "").includes("text/html")
      ) {
        response.headers.set("Content-Security-Policy", "sandbox");
        response.headers.set("CDN-Cache-Control", "no-store");
      }

      let finalResponse = applySecurityHeaders(response, cspNonce);

      // Echo request.id + trace.id back to the client / tail worker.
      // The CF tail worker reads these headers off the response to
      // stamp `request.id` / `trace.id` on tail rows — they're the
      // join key against direct-POST logs/metrics (which carry the
      // same values via the logger + span attributes).
      //
      // Headers are written defensively: if a downstream component
      // already set them (e.g. a proxy upstream), the existing value
      // wins. That's intentional — a load-balancer-supplied request.id
      // is more useful for cross-system correlation than ours.
      if (identity.requestId || identity.traceId) {
        // applySecurityHeaders may return either the original Response
        // (HTML path, fresh Headers) or the same Response (non-HTML
        // path). Either way Response.headers is mutable on Workers, so
        // we can set on it directly.
        if (identity.requestId && !finalResponse.headers.has("x-request-id")) {
          try {
            finalResponse.headers.set("x-request-id", identity.requestId);
          } catch {
            // Some intermediaries seal response headers (e.g. cached
            // responses replayed from the Cache API). Fall back to
            // building a new Response.
            const headers = new Headers(finalResponse.headers);
            if (identity.requestId) headers.set("x-request-id", identity.requestId);
            if (identity.traceId) headers.set("x-trace-id", identity.traceId);
            finalResponse = new Response(finalResponse.body, {
              status: finalResponse.status,
              statusText: finalResponse.statusText,
              headers,
            });
          }
        }
        if (identity.traceId && !finalResponse.headers.has("x-trace-id")) {
          try {
            finalResponse.headers.set("x-trace-id", identity.traceId);
          } catch {
            /* see above — sealed header case already handled */
          }
        }
      }

      // Old-runtime parity: deco-cx/deco stamped `x-powered-by: deco@<ver>`
      // on every response (utils/http.ts defaultHeaders); partner-side logs
      // and ops tooling use it to identify deco traffic. Set-if-absent so
      // an upstream origin's own value wins.
      if (!finalResponse.headers.has("x-powered-by")) {
        try {
          finalResponse.headers.set("x-powered-by", DECO_POWERED_BY);
        } catch {
          /* sealed headers (cached replay) — identification is best-effort */
        }
      }

      // Draft preview: persist/clear the navigation cookie and stamp the
      // no-store/noindex headers so a drafted response is never cached under
      // its shared (cookie-only) URL. No-op when not previewing.
      applyDraftCookieAndHeaders(finalResponse, draftDecision);

      // Metrics + structured request log. Done after security headers so
      // the recorded status reflects what the client actually receives.
      // Both calls are no-ops when no meter / logger is configured.
      const durationMs = performance.now() - startedAt;
      try {
        // Phase 2 / D-11 canonical labels — lift the cache decision +
        // profile + region off the response we just built so dashboards
        // can answer "cache hit rate per route" from
        // `http.server.request.duration` alone, no join to a cache counter
        // required.
        const xCacheRaw = finalResponse.headers.get("X-Cache");
        const cacheDecision = isCacheDecision(xCacheRaw) ? xCacheRaw : undefined;
        const colo = (request as unknown as { cf?: { colo?: string } }).cf?.colo;
        // NOTE: `request.id` and `trace.id` are intentionally NOT stamped
        // on the metric. They are per-request identifiers and would
        // collapse aggregation (every request → its own histogram data
        // point). They are stamped on the span; use traces for
        // request-level correlation.
        recordRequestMetric(method, reqUrl.pathname, finalResponse.status, durationMs, {
          ...(cacheDecision ? { cache_decision: cacheDecision } : {}),
          ...(cacheDecision ? { cache_layer: "edge" as const } : {}),
          ...(typeof colo === "string" && colo.length > 0 ? { region: colo } : {}),
        });
      } catch {
        /* swallow — observability must never fail the request */
      }
      return finalResponse;
    },
  };

  // Auto-instrument with `instrumentWorker` unless explicitly opted out.
  // When `observabilityOpt === false` the site is taking control of its own
  // OTel wiring; otherwise the framework wraps the handler so that, when
  // `DECO_OTEL_*_ENDPOINT` env vars are configured, telemetry flows
  // without any change to the site's worker-entry. When the env vars are
  // absent the wrap is a no-op (no exporters created, no flush calls).
  return observabilityOpt === false
    ? handler
    : instrumentWorker(handler, (observabilityOpt as OtelOptions | undefined) ?? {});

  async function handleRequest(
    incomingRequest: Request,
    env: Record<string, unknown>,
    ctx: WorkerExecutionContext,
  ): Promise<Response> {
    // Fresh-compat `/live/invoke` → `/deco/invoke`, before anything reads
    // the path (admin routes, bypass paths, the site's `/deco/invoke/$` route).
    const request = aliasLiveInvoke(incomingRequest);
    const url = new URL(request.url);

    // NOTE: fast-deploy hydration does NOT run here. It must happen before
    // `reconfigureAppsOnce()` and `bindRequestDraft()`, both of which run in
    // the outer fetch above — see the `ensureBlocksHydrated` call there.

    {
      const segment = buildSegment?.(request);
      const privateRequest =
        requestCarriesDraft(request, url) ||
        segment?.loggedIn === true ||
        request.headers.has("authorization") ||
        url.searchParams.has("__deco_preview") ||
        url.searchParams.has(DECO_MATCHERS_OVERRIDE_PARAM) ||
        request.headers.has(DECO_MATCHERS_OVERRIDE_PARAM) ||
        url.pathname.startsWith("/live/previews") ||
        url.pathname.startsWith("/deco/render");
      let storage: CacheStorage | null = null;
      try {
        storage =
          privateRequest || isDevMode() ? null : (options.cacheStorage?.(env, request) ?? null);
      } catch {
        /* Missing storage is a cache miss, never a storefront failure. */
      }
      const preserveData = !!dataCacheOnDeployEnv && env[dataCacheOnDeployEnv] === "preserve";
      // Purge without a deploy: bump `cache:data-version` in DECO_KV.
      const kvDataVersion = preserveData && storage ? await getDataCacheVersion(env, ctx) : "";
      // Everything but the version is shared by the build and data scopes.
      // Revision is left out of `variant`: build-scoped stores add it below, while
      // preserved fetch data skips it — a raw upstream response does not depend on
      // the decofile (a publish that changes props changes the URL, hence the key).
      const variant = [
        segment
          ? hashSegment(segment)
          : isMobileUA(request.headers.get("user-agent") ?? "")
            ? "mobile"
            : "desktop",
        buildGeoCacheParam(
          (request as unknown as { cf?: Record<string, string> }).cf,
          effectiveGeoKey(),
        ),
        privateRequest ? crypto.randomUUID() : null,
      ];
      const scopeFor = (version: string, revision: string | null = getRevision()) =>
        JSON.stringify([url.origin, version, revision, ...variant]);
      bindCacheStorage({
        storage,
        disabled: privateRequest || isDevMode(),
        scope: scopeFor(getBuildHash(env)),
        // Only `createFetchCache` (`fetch:*`) uses dataScope. Preserve keys it without
        // build or CMS revision; invalidate keeps today's per-build key.
        dataScope: preserveData
          ? scopeFor(`data:${(env.DECO_DATA_CACHE_PURGE as string) ?? ""}:${kvDataVersion}`, null)
          : undefined,
        // Loader results carry their props in the key, so a page edit leaves them
        // valid: they are keyed on the global part of the decofile instead of the
        // revision, which still runs them again when an app's config changes
        // (read by the loader's setup, not its props). The kill switch puts the
        // revision back.
        loaderScope: keyedOnRevision(env)
          ? undefined
          : scopeFor(getBuildHash(env), globalContentKey()),
        waitUntil: (work) => ctx.waitUntil(work),
      });
    }

    // Admin routes (/_meta, /.decofile, /live/previews) — always handled first
    const adminResponse = await tryAdminRoute(request);
    if (adminResponse) return adminResponse;

    // Purge endpoint
    if (url.pathname === "/_cache/purge" && request.method === "POST") {
      return handlePurge(request, env);
    }

    // Loader/commerce cache purge (in-memory, this isolate only). Escape hatch
    // to invalidate loader results immediately after an out-of-band upstream
    // change (e.g. a Magento catalog sync) without waiting out the TTL. A
    // redeploy is the global lever for loaders keyed by build hash; one with
    // `dataVersion` under DECO_DATA_CACHE_ON_DEPLOY=preserve survives it (bump
    // its `dataVersion`, or use DECO_DATA_CACHE_PURGE).
    if (url.pathname === "/_cache/purge-loaders" && request.method === "POST") {
      return handlePurgeLoaders(request, env);
    }

    // Beacon from `CmsPageErrorFallback`: the "instability" screen was shown
    // in a browser. Logged here so client-only failures (render/commit throw,
    // SPA-navigation loader throw) leave a trace. Body capped at 16 KB.
    if (url.pathname === "/deco/_client-error" && request.method === "POST") {
      return handleClientErrorReport(request);
    }

    // CMS redirects (website/loaders/redirect.ts blocks) — checked before
    // ?asJson and commerce proxy so every request path respects redirects,
    // except requests the site's `redirects.skip` marks as never a redirect
    // source (typically its proxied paths).
    if (!skipCmsRedirects?.(url, request)) {
      // Revision-keyed so cross-bundle setBlocks() calls are detected even when
      // onChange listeners don't fire across Vite split-bundle module instances.
      // The semantics are part of the key: a map keys its rules for the
      // semantics in force when it is built.
      const currentRevision = `${getRevision()}:${getRedirectSemantics()}`;
      if (_redirectMapRevision !== currentRevision) {
        _redirectMap = loadRedirects(loadBlocks());
        _redirectMapRevision = currentRevision;
      }
      // Exact before glob, across BOTH sources. On a fast-deploy site the exact
      // rules live under their own `redirect:<id>:<path>` KV keys and are absent
      // from the decofile, so the in-memory exact hit is the non-fast-deploy
      // case. Going straight to `matchRedirect` and only then to KV would let a
      // glob win over an exact rule, inverting the precedence.
      // Query-scoped rules (`/x?map=ft`) live in memory only, so the KV lookup
      // stays one read, keyed by pathname.
      // That precedence holds for navigations (GET/HEAD) only: other methods
      // skip the KV read (see `lookupExactRedirect`), so for a POST a glob can
      // answer where a KV-only exact rule would have.
      const cmsRedirect =
        matchExactRedirect(url.pathname, _redirectMap!, url.search) ??
        (await lookupExactRedirect(
          env as Record<string, unknown>,
          url.pathname,
          request.method,
          ctx,
        )) ??
        matchPatternRedirect(url.pathname, _redirectMap!);
      if (cmsRedirect) {
        return new Response(null, {
          status: cmsRedirect.status,
          headers: { Location: redirectLocation(cmsRedirect, url.search) },
        });
      }
    }

    // ?renderJson — structured JSON of the page for the mobile app. Lean shape
    // ({ name, path, sections:[{ component, props }] }), each section projected
    // through its `renderJson` export. Wins over ?asJson when both are present.
    // CORS preflight for ?renderJson (only emits headers when pageJsonCors is set).
    if (
      options.renderJson !== false &&
      request.method === "OPTIONS" &&
      url.searchParams.has("renderJson")
    ) {
      return new Response(null, {
        status: 204,
        headers: pageJsonCorsHeaders(request, options.pageJsonCors),
      });
    }

    if (
      options.renderJson !== false &&
      url.searchParams.has("renderJson") &&
      request.method === "GET"
    ) {
      const basePath = url.pathname;
      const cookies: Record<string, string> = {};
      for (const pair of (request.headers.get("cookie") ?? "").split(";")) {
        const [k, ...v] = pair.split("=");
        if (k?.trim()) cookies[k.trim()] = v.join("=").trim();
      }
      const matcherCtx: MatcherContext = {
        userAgent: request.headers.get("user-agent") ?? "",
        url: url.toString(),
        path: basePath,
        cookies,
        request,
      };

      // CORS for ?renderJson — off unless the site allow-lists origins via
      // options.pageJsonCors (native apps need none; browsers get same-origin).
      const corsHeaders = pageJsonCorsHeaders(request, options.pageJsonCors);

      const page = await resolveDecoPage(basePath, matcherCtx);
      if (!page) {
        // Stable error envelope — the app gets a predictable "not found".
        return Response.json(
          { status: 404, notFound: true },
          { status: 404, headers: corsHeaders },
        );
      }

      // Drop web-only / app-owned sections BEFORE running their loaders so a
      // dropped section never triggers its (expensive) VTEX call. Dual-sourced:
      //   - the section's own `export const renderJson = false`
      //   - the website app's renderJson.sectionsToIgnore (resolveType suffix)
      const rjBlocks = loadBlocks();
      const rjSite = rjBlocks["Site"] as Record<string, unknown> | undefined;
      const rawIgnore = (rjSite?.renderJson as { sectionsToIgnore?: unknown })?.sectionsToIgnore;
      const ignoreSuffixes = (Array.isArray(rawIgnore) ? rawIgnore : [])
        .filter((s): s is string => typeof s === "string")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      const isDropped = (component: string) =>
        getSectionOptions(component)?.renderJson === false ||
        ignoreSuffixes.some((suffix) => component.endsWith(suffix));
      const getSectionModule = (component: string) => ({
        renderJson: getSectionOptions(component)?.renderJson,
      });
      const keepEntries = Object.entries(options.renderJsonKeepKeys ?? {});
      const keepInjectedKeys =
        keepEntries.length === 0
          ? undefined
          : (component: string) => {
              const keys = keepEntries.flatMap(([suffix, k]) =>
                component.endsWith(suffix) ? k : [],
              );
              return keys.length > 0 ? keys : undefined;
            };

      const jsonHeaders = {
        ...corsHeaders,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=0, must-revalidate",
      };
      const withEtag = (body: string): Response => {
        // Contract-stable ETag over the serialized body: identical → 304.
        const etag = `"rj-${djb2Hex(body)}"`;
        if (request.headers.get("if-none-match") === etag) {
          return new Response(null, { status: 304, headers: { ...corsHeaders, ETag: etag } });
        }
        return new Response(body, { headers: { ...jsonHeaders, ETag: etag } });
      };

      // Lazy single-section fetch: `?renderJson&__section=<index>` resolves ONE
      // deferred section (the placeholder the whole-page envelope emitted) and
      // returns its serialized `{ component, props }`.
      const sectionParam = url.searchParams.get("__section");
      if (sectionParam !== null) {
        const sectionIndex = Number(sectionParam);
        const ds = page.deferredSections.find((d) => d.index === sectionIndex);
        if (!ds || isDropped(ds.component)) {
          return Response.json(
            { status: 404, notFound: true },
            { status: 404, headers: corsHeaders },
          );
        }
        const resolved = await resolveDeferredSectionFull(ds, basePath, request, matcherCtx);
        if (!resolved) {
          return Response.json(
            { status: 404, notFound: true },
            { status: 404, headers: corsHeaders },
          );
        }
        const [serialized] = serializeRenderJson(
          [{ component: resolved.component, props: resolved.props }],
          { getSectionModule, sectionsToIgnore: ignoreSuffixes, keepInjectedKeys },
        );
        if (!serialized) {
          return Response.json(
            { status: 404, notFound: true },
            { status: 404, headers: corsHeaders },
          );
        }
        return withEtag(stringifyWithoutSecrets(serialized));
      }

      // Whole page: eager sections are resolved + projected inline; deferred
      // sections become `{ component, lazyUrl }` placeholders the app fetches on
      // demand (interleaved by their position in the page).
      const keptSections = page.resolvedSections.filter((s) => !isDropped(s.component));
      const enrichedSections = await runSectionLoaders(keptSections, request);
      const lazyUrlFor = (ref: { index: number }): string => {
        const u = new URL(url.toString());
        u.searchParams.set("__section", String(ref.index));
        return u.pathname + u.search;
      };

      const sections = serializeRenderJson(
        enrichedSections.map((s) => ({ component: s.component, props: s.props, index: s.index })),
        {
          getSectionModule,
          // Belt-and-suspenders: keptSections already dropped these, but the
          // serializer re-checks so a section that slipped through is still cut.
          sectionsToIgnore: ignoreSuffixes,
          deferred: page.deferredSections.map((d) => ({ component: d.component, index: d.index })),
          lazyUrlFor,
          keepInjectedKeys,
        },
      );

      return withEtag(stringifyWithoutSecrets({ name: page.name, path: page.path, sections }));
    }

    // ?asJson — return resolved page data as JSON (legacy deco compat)
    if (options.asJson !== false && url.searchParams.has("asJson") && request.method === "GET") {
      const basePath = url.pathname;
      const cookies: Record<string, string> = {};
      for (const pair of (request.headers.get("cookie") ?? "").split(";")) {
        const [k, ...v] = pair.split("=");
        if (k?.trim()) cookies[k.trim()] = v.join("=").trim();
      }
      const matcherCtx: MatcherContext = {
        userAgent: request.headers.get("user-agent") ?? "",
        url: url.toString(),
        path: basePath,
        cookies,
        request,
      };
      const page = await resolveDecoPage(basePath, matcherCtx);
      if (!page) {
        return Response.json(null, {
          status: 404,
          headers: { "Access-Control-Allow-Origin": "*" },
        });
      }
      const enrichedSections = await runSectionLoaders(page.resolvedSections, request);

      // Run SEO section loader if registered
      let seoResult = page.seoSection;
      if (seoResult) {
        try {
          seoResult = await runSingleSectionLoader(seoResult, request);
        } catch {
          // use unloaded seoSection
        }
      }

      // Merge site-wide SEO defaults into seo props
      const blocks = loadBlocks();
      const site = (blocks["Site"] ?? blocks["site"]) as Record<string, unknown> | undefined;
      const fullSiteSeo = (site?.seo as Record<string, unknown>) ?? {};

      // When SeoV2 loader ran, use its output as base (preserves key order)
      // and only fill in missing fields from the site-wide SEO config.
      const loaderProps = seoResult?.props ?? {};
      const seoProps: Record<string, unknown> = { ...loaderProps };
      for (const [k, v] of Object.entries(fullSiteSeo)) {
        if (!(k in seoProps)) seoProps[k] = v;
      }
      // Strip internal template fields
      delete seoProps.titleTemplate;
      delete seoProps.descriptionTemplate;

      // Build resolveChain statically to match legacy deco-cx/deco format.
      type FieldResolver = { type: string; value: string | number };
      const rawKey = page.blockKey ?? `pages-${page.name}`;
      const encodedKey = rawKey.replace(
        /^(pages-)(.+)$/,
        (_m, prefix, rest) => prefix + encodeURIComponent(rest),
      );
      const pageChain: FieldResolver[] = [
        { type: "resolver", value: "website/handlers/fresh.ts" },
        { type: "prop", value: "page" },
        { type: "resolver", value: "resolved" },
        { type: "resolvable", value: encodedKey },
        { type: "resolver", value: "website/pages/Page.tsx" },
      ];

      const seoChain: FieldResolver[] = [
        ...pageChain,
        { type: "prop", value: "seo" },
        { type: "resolver", value: seoResult?.component ?? "website/sections/Seo/SeoV2.tsx" },
      ];

      const result = {
        props: {
          name: page.name,
          path: page.path,
          seo: {
            props: seoProps,
            metadata: {
              resolveChain: seoChain,
              component: seoResult?.component ?? "website/sections/Seo/SeoV2.tsx",
            },
          },
          sections: enrichedSections.map((s, i) => ({
            props: s.props,
            metadata: {
              resolveChain: [
                ...pageChain,
                { type: "prop", value: "sections" },
                { type: "prop", value: String(i) },
                { type: "resolver", value: s.component },
              ],
              component: s.component,
            },
          })),
          devMode: false,
          unindexedDomain: false,
        },
        metadata: {
          resolveChain: pageChain,
          component: "website/pages/Page.tsx",
        },
      };
      return Response.json(result, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
        },
      });
    }

    // Commerce proxy (checkout, account, API, etc.)
    if (options.proxyHandler) {
      const proxyResponse = await options.proxyHandler(request, url);
      if (proxyResponse) return proxyResponse;
    }

    // Static fingerprinted assets — serve from origin with immutable headers
    if (isStaticAsset(url.pathname)) {
      const origin = await serverEntry.fetch(request, env, ctx);
      if (origin.status === 200) {
        const ct = origin.headers.get("content-type") ?? "";
        if (ct.includes("text/html")) {
          return new Response("Not Found", { status: 404 });
        }
        const resp = new Response(origin.body, origin);
        for (const [k, v] of Object.entries(IMMUTABLE_HEADERS)) {
          resp.headers.set(k, v);
        }
        return resp;
      }
      return origin;
    }

    // -----------------------------------------------------------------
    // POST _serverFn — edge-cacheable using body-hash as cache key.
    // These carry public CMS section data (shelves, deferred sections)
    // that benefits from edge caching despite being POST requests.
    // -----------------------------------------------------------------
    if (
      request.method === "POST" &&
      (url.pathname.startsWith("/_serverFn/") || url.pathname.startsWith("/_server/"))
    ) {
      const serverFnCache = responseCache(request, env);

      // Draft preview: a drafted SPA navigation fetches its section data via
      // this POST, carrying the draft cookie. The draft is already bound to the
      // request bag (bindRequestDraft, above), so origin renders it — but the
      // body-hash cache key does not vary on the cookie, so it must bypass the
      // shared cache entirely or it would leak drafts / serve stale published.
      if (requestCarriesDraft(request, url)) {
        stampEdgeCacheBypass(request, "serverFn", "draft-preview");
        const origin = await serverEntry.fetch(request, env, ctx);
        const resp = new Response(origin.body, origin);
        resp.headers.set("Cache-Control", "no-store, private");
        resp.headers.set("X-Cache", "BYPASS");
        resp.headers.set("X-Cache-Reason", "draft-preview");
        return resp;
      }

      // Build segment once — used for logged-in check and cache key
      const sfnSegment = buildSegment ? buildSegment(request) : undefined;

      // Logged-in users always bypass — personalized content must not leak
      if (sfnSegment?.loggedIn) {
        stampEdgeCacheBypass(request, "serverFn", "logged-in");
        const origin = await serverEntry.fetch(request, env, ctx);
        const resp = new Response(origin.body, origin);
        resp.headers.set("Cache-Control", "private, no-cache, no-store, must-revalidate");
        resp.headers.set("X-Cache", "BYPASS");
        resp.headers.set("X-Cache-Reason", "logged-in");
        return resp;
      }

      // Matcher overrides via header don't vary the body-hash cache key —
      // bypass so forced variants are neither stored nor served from cache.
      // (QS overrides travel inside the payload's pageUrl, so they already
      // produce a distinct body hash.)
      if (request.headers.has(DECO_MATCHERS_OVERRIDE_PARAM)) {
        stampEdgeCacheBypass(request, "serverFn", "matchers-override");
        const origin = await serverEntry.fetch(request, env, ctx);
        const resp = new Response(origin.body, origin);
        resp.headers.set("Cache-Control", "private, no-cache, no-store, must-revalidate");
        resp.headers.set("X-Cache", "BYPASS");
        resp.headers.set("X-Cache-Reason", "matchers-override");
        return resp;
      }

      // Clone request before consuming body — the clone goes to origin
      // untouched so TanStack Start internals (cookie passthrough, etc.)
      // work correctly. We only read the body for the cache key hash.
      const originClone = request.clone();
      const body = await request.text();
      // Key on the body with tracking params stripped (a deferred section's
      // `pageUrl` carries the landing URL, so `?gclid=…` otherwise mints one
      // entry per ad click), but never *store* a response rendered from a
      // tracked body: it embeds that URL, and every later visitor would get it.
      const sfnCarriesTracking = shouldStripTracking && payloadHasTrackingParams(body);
      const bodyHash = await hashText(
        shouldStripTracking ? canonicalizeServerFnPayloadForCacheKey(body, []) : body,
      );

      // Build a synthetic GET cache key from the URL + body hash + segment
      // Includes device, salesChannel, regionId, flags — so users in
      // different regions or channels get separate cache entries.
      const cacheKeyUrl = new URL(request.url);
      cacheKeyUrl.searchParams.set("__body", bodyHash);
      const sfnVersion = getBuildHash(env);
      if (sfnVersion) cacheKeyUrl.searchParams.set("__v", sfnVersion);
      if (sfnSegment) {
        cacheKeyUrl.searchParams.set("__seg", hashSegment(sfnSegment));
      } else if (deviceSpecificKeys) {
        const device = isMobileUA(request.headers.get("user-agent") ?? "") ? "mobile" : "desktop";
        cacheKeyUrl.searchParams.set("__cf_device", device);
      }
      // Include CF geo data so location-based content doesn't leak across geos.
      // Uses the same effectiveGeoKey() as the GET path so geoCacheKey config
      // is respected consistently for both HTML and server-fn responses.
      const sfnGeoParam = buildGeoCacheParam(
        (request as unknown as { cf?: Record<string, string> }).cf,
        effectiveGeoKey(),
      );
      if (sfnGeoParam) cacheKeyUrl.searchParams.set("__cf_geo", sfnGeoParam);
      const sfnCacheKey = new Request(cacheKeyUrl.toString(), { method: "GET" });

      // Use "listing" profile for server function responses
      const sfnProfile: CacheProfileName = "listing";
      const sfnEdge = edgeCacheConfig(sfnProfile);
      stampEdgeCacheKey(request, env, "serverFn", sfnProfile, sfnCacheKey.url, sfnSegment);

      // Check edge cache
      let sfnCached: Response | undefined;
      if (serverFnCache) {
        try {
          sfnCached = await withTracing(
            "deco.cache.lookup",
            async () => (await serverFnCache.match(sfnCacheKey)) ?? undefined,
            { "cache.profile": sfnProfile, "cache.kind": "serverFn" },
          );
        } catch {
          /* Cache API unavailable */
        }
      }

      // A copy rendered before a date-matcher boundary that has since passed may
      // carry a variant that is no longer live (a campaign that ended at 23:59):
      // neither fresh nor stale, it is a MISS. See dateBoundaries.ts.
      const sfnStoredAt = Number(sfnCached?.headers.get("X-Deco-Stored-At") || "0");
      const sfnCrossed = sfnStoredAt > 0 && dateBoundaryCrossed(sfnStoredAt, Date.now());
      if (sfnCached && sfnEdge.fresh > 0 && !sfnCrossed) {
        const storedAt = sfnStoredAt;
        const ageSec = storedAt > 0 ? (Date.now() - storedAt) / 1000 : Infinity;

        // A copy whose content changed since it was stored is never fresh (`onContentChange`).
        if (ageSec < sfnEdge.fresh && !sfnCached.headers.has(CONTENT_STALE_HEADER)) {
          recordCacheMetric(true, sfnProfile, "HIT", "edge");
          const out = new Response(sfnCached.body, sfnCached);
          const hdrs = cacheHeadersUntilDateBoundary(sfnProfile, sfnStoredAt);
          for (const [k, v] of Object.entries(hdrs)) out.headers.set(k, v);
          out.headers.set("X-Cache", "HIT");
          out.headers.set("X-Cache-Profile", sfnProfile);
          return out;
        }

        if (ageSec < sfnEdge.fresh + sfnEdge.swr) {
          recordCacheMetric(true, sfnProfile, "STALE-HIT", "edge");
          // Stale-while-revalidate: serve stale, refresh in background — once
          // per entry, after the stale body went out (see `afterBodySent`).
          // Client-side navigation reaches every page through here.
          const revalidate = (release: () => void) =>
            ctx.waitUntil(
              (async () => {
                try {
                  // Revalidate from the canonical body, for the same reason the
                  // HTML path revalidates from the clean URL: the entry is keyed
                  // on it, and a render from the tracked body embeds that landing
                  // URL. Rendering the tracked body would only be discarded,
                  // leaving the entry stale for the rest of the SWR window.
                  const bgBody = sfnCarriesTracking
                    ? canonicalizeServerFnPayloadForCacheKey(body, [])
                    : body;
                  const bgReq = new Request(request, { body: bgBody, method: "POST" });
                  const bgStartedAt = Date.now();
                  const bgOrigin = await serverEntry.fetch(bgReq, env, ctx);
                  if (
                    bgOrigin.status === 200 &&
                    bgOrigin.headers.get("X-Deco-Cacheable") === "true" &&
                    !bgOrigin.headers.has("set-cookie") &&
                    serverFnCache
                  ) {
                    const ttl = sfnEdge.fresh + Math.max(sfnEdge.swr, sfnEdge.sie);
                    const toStore = bgOrigin.clone();
                    toStore.headers.set("Cache-Control", `public, max-age=${ttl}`);
                    // When the render STARTED: its matchers saw that instant.
                    toStore.headers.set("X-Deco-Stored-At", String(bgStartedAt));
                    toStore.headers.delete("CDN-Cache-Control");
                    toStore.headers.delete("X-Deco-Cacheable");
                    await serverFnCache.put(sfnCacheKey, toStore);
                  }
                } catch {
                  /* background revalidation failed */
                }
              })().finally(release),
            );
          const out = new Response(sfnCached.body, sfnCached);
          const hdrs = cacheHeadersUntilDateBoundary(sfnProfile, sfnStoredAt);
          for (const [k, v] of Object.entries(hdrs)) out.headers.set(k, v);
          out.headers.set("X-Cache", "STALE-HIT");
          out.headers.set("X-Cache-Profile", sfnProfile);
          out.headers.set("X-Cache-Age", String(Math.round(ageSec)));
          const release = claimRevalidation(sfnCacheKey.url);
          if (!release) return out;
          return afterBodySent(
            out,
            () => revalidate(release),
            (p) => ctx.waitUntil(p),
          );
        }
      }

      // Cache MISS — fetch origin with the body we already read
      recordCacheMetric(false, sfnProfile, "MISS", "edge");
      const sfnStartedAt = Date.now();
      const origin = await serverEntry.fetch(originClone, env, ctx);

      // Only cache responses explicitly marked as cacheable by the handler
      // (loadDeferredSection sets X-Deco-Cacheable: true). Checkout actions,
      // invoke mutations, and other server functions are passed through.
      const isCacheableResponse =
        origin.headers.get("X-Deco-Cacheable") === "true" &&
        !origin.headers.has("set-cookie") &&
        origin.status === 200;

      if (!isCacheableResponse) {
        // Same precedence as the X-Cache-Reason below. This path refuses ANY
        // Set-Cookie, so every name is listed.
        if (origin.headers.has("set-cookie")) {
          stampEdgeCacheStore("skipped:set-cookie", unsafeCookieNames(origin, new Set()));
        } else {
          stampEdgeCacheStore(origin.status !== 200 ? "skipped:non-200" : "skipped:not-cacheable");
        }
        const resp = new Response(origin.body, origin);
        resp.headers.delete("X-Deco-Cacheable");
        resp.headers.set("X-Cache", "BYPASS");
        resp.headers.set(
          "X-Cache-Reason",
          origin.headers.has("set-cookie") ? "set-cookie" : "not-cacheable",
        );
        return resp;
      }

      // Store in edge cache (see sfnCarriesTracking above)
      stampEdgeCacheStore(
        sfnCarriesTracking ? "skipped:tracking" : serverFnCache ? "put" : "skipped:no-cache",
      );
      if (serverFnCache && !sfnCarriesTracking) {
        try {
          const ttl = sfnEdge.fresh + Math.max(sfnEdge.swr, sfnEdge.sie);
          const toStore = origin.clone();
          toStore.headers.set("Cache-Control", `public, max-age=${ttl}`);
          toStore.headers.set("X-Deco-Stored-At", String(sfnStartedAt));
          toStore.headers.delete("CDN-Cache-Control");
          toStore.headers.delete("X-Deco-Cacheable");
          ctx.waitUntil(
            withTracing(
              "deco.cache.store",
              () => putWithOutcome(() => serverFnCache.put(sfnCacheKey, toStore)),
              {
                "cache.profile": sfnProfile,
                "cache.kind": "serverFn",
              },
            ),
          );
        } catch {
          /* Cache API unavailable */
        }
      }

      const resp = new Response(origin.body, origin);
      resp.headers.delete("X-Deco-Cacheable");
      const hdrs = cacheHeadersUntilDateBoundary(sfnProfile, sfnStartedAt);
      for (const [k, v] of Object.entries(hdrs)) resp.headers.set(k, v);
      resp.headers.set("X-Cache", "MISS");
      resp.headers.set("X-Cache-Profile", sfnProfile);
      if (sfnCrossed) resp.headers.set("X-Cache-Reason", "date-boundary");
      // Same label the HTML path emits, so the documented probe works on a
      // deferred section too.
      if (sfnCarriesTracking) resp.headers.set("X-Cache-Store", "skipped-tracking");
      return resp;
    }

    // Non-cacheable requests — pass through but protect against accidental caching
    const bypassReason = nonCacheableReason(request, url);
    if (bypassReason !== null) {
      const origin = await serverEntry.fetch(request, env, ctx);
      const profile = getProfile(url);
      stampEdgeCacheBypass(
        request,
        isServerFnPathname(url.pathname) ? "serverFn" : "html",
        bypassReason,
        profile,
      );

      if (profile === "private" || profile === "none" || profile === "cart") {
        const resp = new Response(origin.body, origin);
        resp.headers.set("Cache-Control", "private, no-cache, no-store, must-revalidate");
        resp.headers.delete("CDN-Cache-Control");
        resp.headers.set("X-Cache", "BYPASS");
        resp.headers.set("X-Cache-Reason", `non-cacheable:${profile}`);
        return resp;
      }

      const resp = new Response(origin.body, origin);

      // Responses with private Set-Cookie headers carry per-user tokens —
      // never expose them with public cache headers.
      // Safe/public cookies (e.g., vtex_is_session) are allowed through.
      if (origin.headers.has("set-cookie") && !hasOnlySafeCookies(origin, safeCookieSet)) {
        resp.headers.set("Cache-Control", "private, no-cache, no-store, must-revalidate");
        resp.headers.delete("CDN-Cache-Control");
        resp.headers.set("X-Cache", "BYPASS");
        resp.headers.set("X-Cache-Reason", "private-set-cookie");
        return resp;
      }

      // Set cache headers from the detected profile so the response
      // is explicit about cacheability (avoids ambiguous empty header).
      const hdrsNc = cacheHeadersUntilDateBoundary(profile);
      for (const [k, v] of Object.entries(hdrsNc)) resp.headers.set(k, v);

      const reason = request.method !== "GET" ? `method:${request.method}` : "bypass-path";
      resp.headers.set("X-Cache", "BYPASS");
      resp.headers.set("X-Cache-Profile", profile);
      resp.headers.set("X-Cache-Reason", reason);
      return resp;
    }

    // Cacheable request — build segment-aware cache key
    const { key: cacheKey, segment } = buildCacheKey(request, env);

    // The key drops tracking params, but the renderer sees the raw URL and
    // embeds it (page URL, router match id, analytics payloads, pagination
    // base URLs). Storing that response under the clean key served one ad
    // visitor's `gclid` to everyone. Tracked requests still READ the clean
    // entry; only clean requests WRITE it.
    const skipStoreTracking = shouldStripTracking && requestCarriesTracking(url);

    // Logged-in users always bypass the cache (personalized content)
    if (segment?.loggedIn) {
      stampEdgeCacheBypass(request, "html", "logged-in", getProfile(url));
      const origin = await serverEntry.fetch(request, env, ctx);
      const resp = new Response(origin.body, origin);
      resp.headers.set("Cache-Control", "private, no-cache, no-store, must-revalidate");
      resp.headers.set("X-Cache", "BYPASS");
      resp.headers.set("X-Cache-Reason", "logged-in");
      return resp;
    }

    // Check Cache API — disabled in local dev to avoid stale responses
    const cache = responseCache(request, env);

    const profile = getProfile(url);
    // No stale answer for this request (`serveStale`): the windows past `fresh`
    // are closed, here and in the browser header below.
    const staleAllowed = serveStaleOpt ? serveStaleOpt(url) !== false : true;
    const edgeConfig = staleAllowed
      ? edgeCacheConfig(profile)
      : { ...edgeCacheConfig(profile), swr: 0, sie: 0 };
    // A GET server fn (SPA navigation data) is keyed and profiled as its page.
    stampEdgeCacheKey(request, env, "html", profile, cacheKey.url, segment);

    // Helper: dress a response with proper client-facing headers
    //
    // `contentAt` is when the body was rendered (the render start for a MISS,
    // `X-Deco-Stored-At` for a cached copy): downstream caches are cut at the
    // next date-matcher boundary after it, so a STALE-ERROR copy from before a
    // boundary, or a render that straddled one, gets no browser/CDN window.
    function dressResponse(
      resp: Response,
      xCache: string,
      extra: Record<string, string> | undefined,
      contentAt: number,
    ): Response {
      const out = new Response(resp.body, resp);
      const hdrs = cacheHeadersUntilDateBoundary(profile, contentAt);
      for (const [k, v] of Object.entries(hdrs)) out.headers.set(k, v);
      if (!staleAllowed) {
        const cc = out.headers.get("Cache-Control");
        if (cc) out.headers.set("Cache-Control", withoutStaleDirectives(cc));
      }

      // CDN-Cache-Control: controls Cloudflare's automatic CDN layer
      // (separate from Cache API which the worker manages directly).
      const cdnPublic = cdnCacheControlUntilDateBoundary(edgeConfig.fresh, contentAt);
      const cdnCacheable = edgeConfig.isPublic && edgeConfig.fresh > 0;

      if (cdnCacheControlOpt === "serverfn-segment") {
        // Only `/_serverFn` requests whose URL carries a verified segment
        // marker. Everything else — including every HTML document, which has no
        // client hook to attach a marker on the initial navigation — keeps
        // `no-store`.
        out.headers.set(
          "CDN-Cache-Control",
          cdnCacheable && cdnCacheableServerFn(request, url, env) ? cdnPublic : "no-store",
        );
      } else if (cdnCacheControlOpt === "match-profile") {
        // `match-profile` is only sound when the Worker's cache key is the raw
        // URL. It almost never is: `deviceSpecificKeys` defaults to true, so
        // every site keys on `__cf_device` even without a `buildSegment`, and a
        // location matcher adds `__cf_geo`. Honoring the option under those
        // conditions would serve desktop HTML to mobile, or one region's to
        // another — silently. Refuse, and say why once.
        const keyed =
          buildSegment !== undefined || deviceSpecificKeys || effectiveGeoKey() !== "off";
        if (keyed) {
          if (!warnedMatchProfile) {
            warnedMatchProfile = true;
            console.warn(
              '[deco] cdnCacheControl: "match-profile" ignored — the edge cache key is ' +
                "segmented (buildSegment / deviceSpecificKeys / geoCacheKey), which the CDN " +
                "cannot reproduce from the URL alone. Keeping CDN-Cache-Control: no-store.",
            );
          }
          out.headers.set("CDN-Cache-Control", "no-store");
        } else {
          out.headers.set("CDN-Cache-Control", cdnCacheable ? cdnPublic : "no-store");
        }
      } else if (typeof cdnCacheControlOpt === "function") {
        const val = cdnCacheControlOpt(profile);
        // The site's TTL, cut at the next date-matcher boundary like ours.
        const secs = secondsUntilDateBoundary(contentAt);
        const bounded =
          val && secs !== Number.POSITIVE_INFINITY
            ? secs === 0
              ? "no-store"
              : val.replace(/max-age=(\d+)/i, (_, n) => `max-age=${Math.min(Number(n), secs)}`)
            : val;
        out.headers.set("CDN-Cache-Control", bounded ?? "no-store");
      } else {
        out.headers.set("CDN-Cache-Control", "no-store");
      }

      out.headers.set("X-Cache", xCache);
      out.headers.set("X-Cache-Profile", profile);
      if (segment) out.headers.set("X-Cache-Segment", hashSegment(segment));
      const headerVersion = getBuildHash(env);
      if (headerVersion) out.headers.set("X-Cache-Version", headerVersion);
      if (extra) for (const [k, v] of Object.entries(extra)) out.headers.set(k, v);
      appendResourceHints(out);
      return out;
    }

    // Helper: store a response in Cache API with the full retention window.
    // Callers own the tracking decision: a response is storable iff it was
    // rendered from the clean URL this `cacheKey` represents.
    //
    // `renderedAt` is when the render STARTED: its matchers saw that instant, so
    // a render straddling a date-matcher boundary is aged (and recognized as
    // pre-boundary by `dateBoundaryCrossed`) from before it.
    function storeInCache(resp: Response, renderedAt: number): Promise<unknown> | undefined {
      if (!cache) return;
      try {
        const storageTtl = edgeConfig.fresh + Math.max(edgeConfig.swr, edgeConfig.sie);
        const toStore = resp.clone();
        toStore.headers.set("Cache-Control", `public, max-age=${storageTtl}`);
        toStore.headers.set("X-Deco-Stored-At", String(renderedAt));
        toStore.headers.delete("CDN-Cache-Control");
        const stored = withTracing(
          "deco.cache.store",
          () => putWithOutcome(() => cache.put(cacheKey, toStore)),
          {
            "cache.profile": profile,
            "cache.kind": "html",
          },
        );
        ctx.waitUntil(stored);
        return stored;
      } catch {
        // Cache API unavailable
      }
    }

    // A tracked request must revalidate from the CLEAN URL. The renderer
    // embeds the URL it was given, and the entry being refreshed is keyed
    // clean — so rendering the tracked URL here is either poisoning (what this
    // used to do) or dead weight (`storeInCache` drops it), which would leave
    // the entry stale for the whole SWR window while every ad visitor pays a
    // full SSR that refreshes nothing. Rendering clean costs the same fetch
    // and actually warms the entry, so paid traffic keeps the cache alive.
    function revalidationRequest(): Request {
      if (!skipStoreTracking) return request;
      const clean = new URL(cleanPathForCacheKey(url.toString()), url.origin);
      // A GET server fn can carry the tracking inside `payload` (the page it
      // loads), not in its own query — strip it there too, or this renders and
      // stores the tracked page under the clean key.
      const payload = clean.searchParams.get("payload");
      if (
        payload &&
        (clean.pathname.startsWith("/_serverFn/") || clean.pathname.startsWith("/_server/"))
      ) {
        clean.searchParams.set("payload", canonicalizeServerFnPayloadForCacheKey(payload, []));
      }
      // Build the init field by field instead of passing `request` as init:
      // whether the `new Request(url, request)` form carries `cf` over is
      // runtime-dependent, and a location matcher reading a dropped `cf` would
      // store a wrong-region render under a region-keyed entry. No body — this
      // path is GET-only (every other method bypasses the cache above) — and
      // no `signal`, so a client disconnecting mid-revalidation doesn't abort
      // the refresh that the next visitor is going to read.
      const cf = (request as unknown as { cf?: unknown }).cf;
      return new Request(clean.toString(), {
        method: request.method,
        headers: request.headers,
        redirect: request.redirect,
        ...(cf ? { cf } : {}),
      } as RequestInit);
    }

    // Helper: background revalidation (fetch origin, store result)
    function revalidateInBackground(release: () => void) {
      const startedAt = Date.now();
      ctx.waitUntil(
        Promise.resolve(serverEntry.fetch(revalidationRequest(), env, ctx))
          .then((origin) => {
            // Never overwrite a good entry with a degraded 200 (a critical
            // section failed) — that would poison the cache. Leave the stale
            // entry in place until a healthy revalidation succeeds.
            if (origin.status === 200 && origin.headers.get("X-Deco-Degraded") !== "true") {
              // Only cache if response has no cookies or only safe cookies.
              // Strip safe cookies from the cached copy.
              if (hasOnlySafeCookies(origin, safeCookieSet)) {
                const cleanOrigin = origin.headers.has("set-cookie")
                  ? stripSafeCookiesForCache(origin, safeCookieSet)
                  : origin;
                return storeInCache(cleanOrigin, startedAt);
              }
            }
          })
          .catch(() => {
            // Background revalidation failed — stale entry stays until SIE expires
          })
          .finally(release),
      );
    }

    // --- Edge cache check with SWR + SIE ---
    let cached: Response | undefined;
    if (cache) {
      try {
        cached = await withTracing(
          "deco.cache.lookup",
          async () => (await cache.match(cacheKey)) ?? undefined,
          { "cache.profile": profile, "cache.kind": "html" },
        );
      } catch {
        // Cache API unavailable
      }
    }

    // A copy rendered before a date-matcher boundary that has since passed may
    // show a variant that is no longer live (a campaign that ended at 23:59), so
    // it is neither fresh nor stale: MISS. It still backs stale-if-error below —
    // the old campaign beats an error page. See dateBoundaries.ts.
    const cachedStoredAt = Number(cached?.headers.get("X-Deco-Stored-At") || "0");
    const boundaryCrossed = cachedStoredAt > 0 && dateBoundaryCrossed(cachedStoredAt, Date.now());
    // When the cached body was rendered; a copy without the stamp (older
    // format) is dated "now" rather than given no downstream window at all.
    const cachedContentAt = cachedStoredAt > 0 ? cachedStoredAt : Date.now();
    if (cached && edgeConfig.isPublic && edgeConfig.fresh > 0 && !boundaryCrossed) {
      const storedAt = cachedStoredAt;
      const ageMs = storedAt > 0 ? Date.now() - storedAt : Infinity;
      const ageSec = ageMs / 1000;

      // A copy whose content changed since it was stored is never fresh (`onContentChange`).
      if (ageSec < edgeConfig.fresh && !cached.headers.has(CONTENT_STALE_HEADER)) {
        // FRESH HIT — serve immediately
        recordCacheMetric(true, profile, "HIT", "edge");
        return dressResponse(cached, "HIT", undefined, cachedContentAt);
      }

      if (ageSec < edgeConfig.fresh + edgeConfig.swr) {
        // STALE-HIT within SWR window — serve stale, revalidate in background
        recordCacheMetric(true, profile, "STALE-HIT", "edge");
        const stale = dressResponse(
          cached,
          "STALE-HIT",
          { "X-Cache-Age": String(Math.round(ageSec)) },
          cachedContentAt,
        );
        const release = claimRevalidation(cacheKey.url);
        // Already refreshing in this isolate: serve stale and leave it be.
        if (!release) return stale;
        return afterBodySent(
          stale,
          () => revalidateInBackground(release),
          (p) => ctx.waitUntil(p),
        );
      }

      // Past SWR window but still in cache (within SIE window) — keep reference
      // for potential error fallback below
    }

    // Cache MISS or past SWR window — fetch from origin
    recordCacheMetric(false, profile, "MISS", "edge");
    const renderStartedAt = Date.now();
    let origin: Response;
    try {
      origin = await serverEntry.fetch(request, env, ctx);
    } catch (err) {
      // Origin fetch threw — SIE fallback if we have a stale entry
      if (cached && edgeConfig.sie > 0) {
        const storedAtStr = cached.headers.get("X-Deco-Stored-At");
        const storedAt = storedAtStr ? Number(storedAtStr) : 0;
        const ageSec = storedAt > 0 ? (Date.now() - storedAt) / 1000 : Infinity;
        if (ageSec < edgeConfig.fresh + edgeConfig.sie) {
          console.warn(
            `[edge-cache] Origin threw, serving stale (age=${Math.round(ageSec)}s, sie=${edgeConfig.sie}s)`,
          );
          recordCacheMetric(true, profile, "STALE-ERROR", "edge");
          return dressResponse(
            cached,
            "STALE-ERROR",
            {
              "X-Cache-Age": String(Math.round(ageSec)),
            },
            cachedContentAt,
          );
        }
      }
      throw err;
    }

    if (origin.status !== 200) {
      stampEdgeCacheStore("skipped:non-200");
      // Non-200 origin — SIE fallback on 5xx/429
      if (origin.status >= 500 || origin.status === 429) {
        if (cached && edgeConfig.sie > 0) {
          const storedAtStr = cached.headers.get("X-Deco-Stored-At");
          const storedAt = storedAtStr ? Number(storedAtStr) : 0;
          const ageSec = storedAt > 0 ? (Date.now() - storedAt) / 1000 : Infinity;
          if (ageSec < edgeConfig.fresh + edgeConfig.sie) {
            console.warn(
              `[edge-cache] Origin ${origin.status}, serving stale (age=${Math.round(ageSec)}s)`,
            );
            recordCacheMetric(true, profile, "STALE-ERROR", "edge");
            return dressResponse(
              cached,
              "STALE-ERROR",
              {
                "X-Cache-Age": String(Math.round(ageSec)),
                "X-Cache-Origin-Status": String(origin.status),
              },
              cachedContentAt,
            );
          }
        }
      }
      const resp = new Response(origin.body, origin);
      resp.headers.set("X-Cache", "BYPASS");
      resp.headers.set("X-Cache-Reason", `status:${origin.status}`);
      appendResourceHints(resp);
      return resp;
    }

    // Responses with private Set-Cookie headers must never be cached —
    // they carry per-user session/auth tokens that would leak to other users.
    // Safe/public cookies (IS session, segment, etc.) are stripped from the
    // cached copy but kept on the response served to the current user.
    if (origin.headers.has("set-cookie") && !hasOnlySafeCookies(origin, safeCookieSet)) {
      // Looked up as a MISS; the response says BYPASS. The span keeps the
      // MISS and records why nothing was stored.
      stampEdgeCacheStore("skipped:unsafe-cookie", unsafeCookieNames(origin, safeCookieSet));
      const resp = new Response(origin.body, origin);
      resp.headers.set("Cache-Control", "private, no-cache, no-store, must-revalidate");
      resp.headers.delete("CDN-Cache-Control");
      resp.headers.set("X-Cache", "BYPASS");
      resp.headers.set("X-Cache-Reason", "private-set-cookie");
      appendResourceHints(resp);
      return resp;
    }

    // Degraded origin — a critical section loader failed, so this 200 carries
    // raw/empty data (e.g. an empty product shelf during a VTEX outage). Treat
    // it like a 5xx for caching: prefer a warm stale entry (STALE-ERROR) and
    // NEVER store it. Without this, the broken page would be cached as healthy
    // for the full retention window and stale-if-error would never fire —
    // turning a seconds-long blip into hours of empty pages.
    if (origin.headers.get("X-Deco-Degraded") === "true") {
      stampEdgeCacheStore("skipped:degraded");
      if (cached && edgeConfig.sie > 0) {
        const storedAtStr = cached.headers.get("X-Deco-Stored-At");
        const storedAt = storedAtStr ? Number(storedAtStr) : 0;
        const ageSec = storedAt > 0 ? (Date.now() - storedAt) / 1000 : Infinity;
        if (ageSec < edgeConfig.fresh + edgeConfig.sie) {
          console.warn(
            `[edge-cache] Origin degraded, serving stale (age=${Math.round(ageSec)}s, sie=${edgeConfig.sie}s)`,
          );
          recordCacheMetric(true, profile, "STALE-ERROR", "edge");
          return dressResponse(
            cached,
            "STALE-ERROR",
            {
              "X-Cache-Age": String(Math.round(ageSec)),
              "X-Cache-Reason": "degraded",
            },
            cachedContentAt,
          );
        }
      }
      // Cold cache — serve the degraded page but never persist it.
      const resp = new Response(origin.body, origin);
      resp.headers.set("Cache-Control", "private, no-cache, no-store, must-revalidate");
      resp.headers.delete("CDN-Cache-Control");
      resp.headers.set("X-Cache", "BYPASS");
      resp.headers.set("X-Cache-Reason", "degraded");
      appendResourceHints(resp);
      return resp;
    }

    const profileConfig = getCacheProfile(profile);

    if (!profileConfig.isPublic || profileConfig.edge.fresh === 0) {
      stampEdgeCacheStore("skipped:profile");
      const resp = new Response(origin.body, origin);
      resp.headers.set("Cache-Control", "private, no-cache, no-store, must-revalidate");
      resp.headers.set("X-Cache", "BYPASS");
      resp.headers.set("X-Cache-Reason", `profile:${profile}`);
      appendResourceHints(resp);
      return resp;
    }

    // Clone for cache BEFORE dressResponse consumes the body stream.
    // dressResponse() calls new Response(resp.body, resp) which locks
    // the ReadableStream. Calling clone() on a locked body corrupts
    // the stream in Workers runtime, causing Error 1101.
    // Strip safe cookies from the cached copy so they don't leak
    // to other users, but the current user still gets them.
    const cacheOrigin = origin.headers.has("set-cookie")
      ? stripSafeCookiesForCache(origin, safeCookieSet)
      : origin;
    // This render saw the tracked URL and embedded it — never store it under
    // the clean key. The next clean visitor fills the entry.
    // (Stamped here, not in storeInCache: background revalidation also stores,
    // after this request's span has ended.)
    if (skipStoreTracking) {
      stampEdgeCacheStore("skipped:tracking");
    } else {
      stampEdgeCacheStore(cache ? "put" : "skipped:no-cache");
      storeInCache(cacheOrigin, renderStartedAt);
    }
    const missExtra: Record<string, string> = {};
    if (skipStoreTracking) missExtra["X-Cache-Store"] = "skipped-tracking";
    if (boundaryCrossed) missExtra["X-Cache-Reason"] = "date-boundary";
    return dressResponse(
      origin,
      "MISS",
      Object.keys(missExtra).length ? missExtra : undefined,
      renderStartedAt,
    );
  }
}
