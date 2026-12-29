/**
 * `createDecoWorker`: the Cloudflare Worker in front of TanStack Start, the way
 * Deco runs every TanStack storefront. One entry, a few options, one escape
 * hatch (`routes`). What every site gets, with no option:
 *
 * - `/deco/_liveness` answers `OK`; v7's admin paths (`/deco/*`, `/live/*`,
 *   `/.decofile`) answer 404, except a site widget's page: `GET
 *   /deco/widgets/<name>` (a valid name) reaches the app, never a CMS
 *   redirect, `routes` or `pageCache`, and answers `no-store` and `noindex`
 *   with the page's `frame-ancestors` (`@decocms/blocks/widget`).
 * - Versions: the host allowlist (`./drafts.ts`) for a Studio link's version
 *   (a draft, or a published release by its commit SHA, with the preview's
 *   moment and switched tests and campaigns), the draft cookie, the
 *   `x-deco-version` request header the page reads. A preview (any request
 *   with `?__draft=`, `off` included, or the draft cookie) never goes through
 *   `pageCache` and answers `Cache-Control: max-age=0, no-cache,
 *   must-revalidate`, `Vary: Cookie` and `noindex`. A link's cookie is set
 *   only with a response below 500; a link to a draft that can't be read
 *   anymore renders the release, expires the cookie and tells the page
 *   (`draftUnavailable`), never a 500. With `dev`, every host previews.
 * - The CMS redirects, before any route.
 * - No page cache: caching is the site's (`pageCache`, the README's
 *   worker-entry recipe), with the helpers it needs exported here
 *   (`assignmentsKey`, `cacheVersion`, `isCacheable`, …).
 *   The worker calls `pageCache` only for a request `isCacheable` accepts,
 *   never for a preview (any draft signal), and adds the visitor's cookie after it, so a stored
 *   copy never carries one. A page request with `Authorization` is never
 *   handed to it and answers `private, no-cache, no-store`. A response with no
 *   `CDN-Cache-Control` tells the CDN `no-store`, at one exit.
 * - Security headers, and Studio's origins in the CSP (`frame-ancestors`,
 *   `script-src`: the Studio channel's list, `studioOrigins`); immutable fingerprinted
 *   assets; one `Set-Cookie` per cookie; `x-page-status`.
 * - The visitor: on a page or server-function request, `readVisitor` from
 *   `@decocms/blocks/experiments` (the `deco_vid` cookie, or a new
 *   visitor), handed to the app on `x-deco-visitor`; the cookie is sent on a
 *   first visit only, never from a preview.
 * - What the request's content gives it, decided once per request: each test
 *   and campaign on or off (`readAssignments`: `cms.client({ visitor,
 *   version, date, experiments, campaigns })` with the visitor and the Studio
 *   link's version, moment and switched tests and campaigns), handed to the
 *   site's `pageCache` (`page.assignments`, for its key) and to the app on
 *   `x-deco-assignments` (`contentClient` builds
 *   `cms.client({ version, experiments, campaigns })` from it, deciding
 *   nothing again).
 * - `http.server.request.duration` for every request, to the CMS's telemetry
 *   (`recordServerRequest` from `@decocms/blocks/metrics`), labelled with the route's template, the
 *   method, the status class, the cache decision (the `X-Cache` the site's
 *   `pageCache` answered with) and the device; nothing when the CMS has no
 *   telemetry.
 * - Hosted telemetry from the `DECO_SITE_TOKEN` secret the deploy platform
 *   sets on the Worker, when the site's `createCMS` has `site` but no
 *   telemetry destination (`applySiteToken`); never in `dev`.
 */
import { type CMS, type Match, matchRoute, type Redirect, type Route } from "@decocms/blocks";
import { readVisitor, serializeVisitor, type Visitor } from "@decocms/blocks/experiments";
import { recordServerRequest } from "@decocms/blocks/metrics";
import { applySiteToken, reportError } from "@decocms/blocks/telemetry";
import { runInScope } from "@decocms/tanstack/scope";
import { ASSIGNMENTS_HEADER, serializeAssignments } from "../assignments.ts";
import {
  DRAFT_SYNC_PATH,
  draftResponseHeaders,
  RELEASE_CHECK_HEADER,
  VERSION_HEADER,
} from "../draft.ts";
import { PAGE_STATUS_HEADER } from "../shared.ts";
import { studioOrigins } from "../studio.ts";
import { VISITOR_HEADER } from "../visitor.ts";
import { type RequestAssignments, readAssignments } from "./assignments.ts";
import { isCacheable } from "./cache.ts";
import { dedupeSetCookies } from "./cookies.ts";
import { type DraftDecision, decideDraft, hasDraftSignal } from "./drafts.ts";
import {
  createKvRedirects,
  keepRedirectsOutOfWalk,
  type RedirectsKvOptions,
} from "./kvRedirects.ts";
import { type CspOptions, htmlSecurityHeaders } from "./security.ts";
import { type Device, detectDevice } from "./segment.ts";
import { isServerFnPath } from "./serverFn.ts";

export { CSEG_PARAM, DEGRADED_HEADER } from "../shared.ts";
export {
  assignmentsKey,
  liveAssignmentKeys,
  type RequestAssignments,
  readAssignments,
} from "./assignments.ts";
export { cacheVersion, isCacheable, requestVersion } from "./cache.ts";
export type { CspOptions } from "./security.ts";
export { type Device, detectDevice, type Segment, segmentKey, segmentToken } from "./segment.ts";
export { isServerFnPath, serverFnPagePath } from "./serverFn.ts";

/** The part of Cloudflare's `ExecutionContext` the worker uses. */
export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

/**
 * TanStack Start's server entry (`createServerEntry({ fetch: handler.fetch })`). The worker
 * passes it the request, the Worker's env and the execution context.
 */
export interface ServerEntry {
  fetch(request: Request, env?: any, ctx?: any): Response | Promise<Response>;
}

/**
 * A page or server-function request the site's `pageCache` may answer from
 * its own cache: always one `isCacheable` accepts (a GET of the current
 * release, never a preview).
 */
export interface PageRequest<Env = unknown> {
  /** The request as the app gets it: the visitor and the assignments on their headers. */
  request: Request;
  url: URL;
  /** The visitor the worker read (`readVisitor`). */
  visitor: Visitor;
  /**
   * Each test and campaign on or off for this request, as the worker decided
   * them and the page renders them: key the cache on `assignmentsKey(page.assignments)`.
   */
  assignments: RequestAssignments;
  /** The request's device class, from its user agent. */
  device: Device;
  env: Env;
  ctx: ExecutionContextLike;
  /**
   * Renders the page: the app's response, with `x-page-status` applied and
   * without the visitor's cookie (the worker adds it to whatever `pageCache`
   * answers). `csegToken` is the `__cseg` token `DecoDocument` publishes and
   * `decoServerFnFetch` sends back on the page's navigation data.
   */
  render(scope?: { csegToken?: string }): Promise<Response>;
}

/**
 * The site's page cache: answers a page from its own cache, or calls
 * `page.render()`. Set `X-Cache` (`HIT`, `STALE-HIT`, `STALE-ERROR`, `MISS`)
 * on the answer and the request's metric counts it.
 */
export type PageCache<Env = unknown> = (page: PageRequest<Env>) => Promise<Response>;

export interface DecoWorkerOptions<Env = unknown> {
  serverEntry: ServerEntry;
  /** The site's CMS: drafts, the CMS redirects, the page templates of the request metric. */
  cms: CMS;
  /**
   * Local development: `pageCache` is never called, loopback may frame the
   * site, and a Studio link previews on every host (no preview host check).
   * Pass `import.meta.env.DEV`, which the bundler fixes at build time, never a
   * value read at runtime: a deploy must not be able to turn it on.
   */
  dev?: boolean;
  /**
   * The site's Content-Security-Policy. Studio's origins are always added:
   * to `frame-ancestors` (when the site sets none) and to `script-src`.
   */
  csp?: CspOptions;
  /**
   * The Studio origins the CSP allows (`script-src`, `frame-ancestors`),
   * exact origins. Default: `DECO_STUDIO_ORIGIN` (comma-separated), else
   * Studio's production and staging origins (`studioOrigins()` of
   * `@decocms/tanstack`). A site that sets `studioOrigins` on `DecoDocument`
   * sets the same list here; `DECO_STUDIO_ORIGIN` sets both.
   */
  studioOrigins?: readonly string[];
  /**
   * The site's own page cache (the example worker entry the README links), called for
   * every page and server-function request `isCacheable` accepts. Without
   * it nothing is cached: every request renders.
   */
  pageCache?: PageCache<Env>;
  /**
   * `Link: rel=preload` hints on every HTML response the app renders. A
   * `routes` response carries none: it is another origin's page (a proxied
   * checkout, an A/B test's other site), and these are this app's assets.
   */
  preload?: { styles?: readonly string[]; fonts?: readonly string[] };
  /**
   * The escape hatch, after the CMS redirects and before anything else: answer
   * a request yourself (a commerce proxy, a sitemap, an A/B route) or return
   * `null` to let the worker serve it. The request carries the checked draft.
   * Its response leaves like any other (security headers, `CDN-Cache-Control`)
   * but without the `preload` hints.
   */
  routes?: (
    request: Request,
    env: Env,
    ctx: ExecutionContextLike,
  ) => Response | null | undefined | Promise<Response | null | undefined>;
  /**
   * Where the CMS redirects come from: always KV (`DECO_KV`), keyed by the
   * published `Redirects` block's version, written by the redirects sync.
   * The block is never part of a page's prefetch, so a synced site never
   * loads it.
   * `whenMissing` covers a version not synced yet (or no binding): `"block"`
   * (default) reads the block as before, warning once per isolate; `"none"`
   * serves no CMS redirect.
   */
  redirectsKv?: RedirectsKvOptions;
}

export interface DecoWorker<Env> {
  fetch(request: Request, env: Env, ctx: ExecutionContextLike): Promise<Response>;
}

const LIVENESS_PATH = "/deco/_liveness";
/** v7's admin protocol paths: v8 sites serve none of them (a site widget's page aside). */
const REMOVED_ADMIN_PATHS = ["/deco/", "/live/", "/.decofile"];
/**
 * A site widget's page, `/deco/widgets/<name>`: the app renders `WidgetHost`
 * there and the deco Editor frames it. `WIDGET_PATH_PREFIX` and
 * `WIDGET_NAME_PATTERN` of `@decocms/blocks/protocol` (held equal by a test).
 */
const WIDGET_PATH_PREFIX = "/deco/widgets/";
const WIDGET_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const BYPASS_PATHS = ["/_build"];
const STATIC_PATHS = ["/fonts/"];
const FINGERPRINTED_ASSET_RE = /(?:\/_build)?\/assets\/.*-[a-zA-Z0-9_-]{8,}\.\w+$/;
const PRIVATE_NO_CACHE = "private, no-cache, no-store, must-revalidate";
/** Paths the worker (or TanStack Start) serves under a fixed template, for `http.route`. */
const FIXED_ROUTES = [LIVENESS_PATH];
const PREFIX_ROUTES = [
  "/_serverFn/",
  "/_server/",
  "/_build/",
  "/assets/",
  "/fonts/",
  WIDGET_PATH_PREFIX,
];

/** Whether `pathname` is a site widget's page: the prefix, then one valid name. */
function isWidgetPath(pathname: string): boolean {
  return (
    pathname.startsWith(WIDGET_PATH_PREFIX) &&
    WIDGET_NAME_PATTERN.test(pathname.slice(WIDGET_PATH_PREFIX.length))
  );
}

/** The template of a path the worker knows without the content, or `null`. */
function fixedRoute(pathname: string): string | null {
  if (FIXED_ROUTES.includes(pathname)) return pathname;
  const prefix = PREFIX_ROUTES.find((p) => pathname.startsWith(p));
  return prefix ? `${prefix}*` : null;
}

/**
 * `http.route` of a CMS redirect. One value for all of them: a redirect's
 * source is usually one exact URL (a site may carry thousands), so labelling
 * each would make the metric's cardinality the size of the redirect list.
 */
const REDIRECT_ROUTE = "redirect";

/**
 * The cache label of `http.server.request.duration`: `DRAFT` for a preview
 * (any draft signal),
 * otherwise what the site's `pageCache` said in `X-Cache`. A response that
 * never went through it (a redirect, the site's `routes`, an asset, a page
 * without a `pageCache`) is `BYPASS` whatever `X-Cache` an upstream put on it.
 */
function cacheLabel(
  response: Response,
  draft: boolean,
  served: { cached?: true } | undefined,
): "HIT" | "MISS" | "BYPASS" | "DRAFT" {
  if (draft) return "DRAFT";
  if (!served?.cached) return "BYPASS";
  const xCache = response.headers.get("X-Cache");
  if (xCache === "HIT" || xCache === "STALE-HIT" || xCache === "STALE-ERROR") return "HIT";
  return xCache === "MISS" ? "MISS" : "BYPASS";
}

const isHtml = (r: Response) => (r.headers.get("content-type") ?? "").includes("text/html");

/** The origin's response with the page's own status (`x-page-status`) applied. */
function withPageStatus(response: Response): Response {
  const status = Number(response.headers.get(PAGE_STATUS_HEADER));
  if (!status || status < 200 || status > 599) return response;
  const headers = new Headers(response.headers);
  headers.delete(PAGE_STATUS_HEADER);
  return new Response(response.body, { status, headers });
}

/** Adds `value` to the response's `Vary`, keeping what the origin listed. */
function appendVary(headers: Headers, value: string): void {
  const current = headers.get("vary");
  if (!current) headers.set("vary", value);
  else if (!current.split(",").some((v) => v.trim().toLowerCase() === value.toLowerCase())) {
    headers.set("vary", `${current}, ${value}`);
  }
}

function mutable(response: Response): Response {
  return new Response(response.body, response);
}

export function createDecoWorker<Env = unknown>(options: DecoWorkerOptions<Env>): DecoWorker<Env> {
  const { cms, serverEntry } = options;
  const dev = options.dev === true;
  // On the first HTML response, not at creation: the environment is read where
  // the document reads it.
  let securityHeaders: Record<string, string> | undefined;
  const preloadLinks = [
    ...(options.preload?.styles ?? []).map((href) => `<${href}>; rel=preload; as=style`),
    ...(options.preload?.fonts ?? []).map((href) => `<${href}>; rel=preload; as=font; crossorigin`),
  ];

  // CMS redirects come from KV (./kvRedirects.ts). The page the URL routes to
  // is prefetched first, so this client pins the index the page's client
  // pins and the app's later reads find the bodies by hash.
  const kvRedirects = createKvRedirects(options.redirectsKv);

  /**
   * The CMS redirect for a URL: from KV (see ./kvRedirects.ts), or from the
   * redirects block when KV doesn't have this version (or there's no
   * binding): `client.redirects()` reads it on demand. The page's prefetch
   * never includes it: the worker reads redirects itself (KV, or
   * `client.redirects()`, whose own fetch runs in parallel with the page's
   * prefetch), so the block leaves every page's wave before the first
   * client exists, with or without KV.
   */
  async function redirectFor(
    url: URL,
    pointer: string | null,
    releaseCheck: string | undefined,
    env: unknown,
    ctx?: ExecutionContextLike,
  ): Promise<Match<Route> | null> {
    keepRedirectsOutOfWalk(cms);
    const client = pointer ? cms.client({ version: pointer, releaseCheck }) : cms.client();
    const [routes] = await client.routes();
    const match = matchRoute(url, { routes: routes ?? [] });
    if (match.kind === "match") client.prefetch(match.entry.name);
    const fromKv = await kvRedirects.find(url, client, env, ctx);
    if (fromKv.kind === "kv") return fromKv.match;
    const [list] = await client.redirects();
    const redirects: Redirect[] = list ?? [];
    if (!redirects.length) return null;
    return matchRoute(url, { routes: [], redirects });
  }

  // The release's page templates, for `http.route`: the index's routes, read
  // only while telemetry is measuring (`recordServerRequest` calls the route
  // function only then). The same array per revision, so its trie is built once.
  async function routeTemplate(url: URL): Promise<string | undefined> {
    return (await routeEntry(url))?.path;
  }

  async function routeEntry(url: URL): Promise<{ path: string; name: string } | undefined> {
    const [routes] = await cms.forRelease().routes();
    const match = matchRoute(url, { routes: routes ?? [] });
    return match.kind === "match" ? match.entry : undefined;
  }

  interface ErrorCapture {
    rendered: boolean;
    report(
      error: unknown,
      source: "render" | "request" | "action" | "route",
      status?: number,
      routed?: boolean,
    ): void;
  }

  /** One request owns its deduplication: a reused Error can fail later requests too. */
  function errorsFor(request: Request, ctx: ExecutionContextLike): ErrorCapture {
    const reported = new Set<unknown>();
    return {
      rendered: false,
      report(error, source, status, routed = false) {
        if (request.signal.aborted || reported.has(error)) return;
        reported.add(error);
        try {
          ctx.waitUntil(
            reportError(error, {
              framework: "tanstack",
              source,
              route: () => {
                const url = new URL(request.url);
                return fixedRoute(url.pathname) ?? (routed ? undefined : routeTemplate(url));
              },
              method: request.method,
              status,
            }),
          );
        } catch {
          // Reporting never replaces the response or the error being thrown.
        }
      },
    };
  }

  /**
   * Records the request (`http.server.request.duration`). The route is a
   * function, found after the response and only while telemetry measures:
   * with telemetry off `recordServerRequest` resolves without calling it.
   */
  function measure(
    request: Request,
    ctx: ExecutionContextLike,
    seconds: number,
    status: number,
    cache: "HIT" | "MISS" | "BYPASS" | "DRAFT",
    served: Served | undefined,
  ): void {
    try {
      // The CMS page the route function matched, for `deco.page` (asked after the route).
      let page: string | undefined;
      ctx.waitUntil(
        recordServerRequest({
          route: async () => {
            if (served?.redirect) return REDIRECT_ROUTE;
            const url = new URL(request.url);
            const fixed = fixedRoute(url.pathname);
            if (fixed !== null) return fixed;
            // The site's own `routes` answer has no template the worker knows.
            if (served?.routed) return undefined;
            const entry = await routeEntry(url);
            page = entry?.name;
            return entry?.path;
          },
          page: () => page,
          path: request.url,
          method: request.method,
          status,
          cache,
          device: detectDevice(request.headers.get("user-agent") ?? ""),
          seconds,
        }),
      );
    } catch {
      // A metric never breaks a response.
    }
  }

  async function findRedirect(
    url: URL,
    pointer: string | null,
    releaseCheck: string | undefined,
    env: unknown,
    ctx: ExecutionContextLike,
  ): Promise<Response | null> {
    try {
      const match = await redirectFor(url, pointer, releaseCheck, env, ctx);
      if (match?.kind !== "redirect") return null;
      return new Response(null, { status: match.status, headers: { Location: match.location } });
    } catch {
      return null; // a content error never blocks the page
    }
  }

  interface Served {
    response: Response;
    /** Answered by the site's `pageCache`: its `X-Cache` labels the metric. */
    cached?: true;
    /** A fingerprinted or static asset: its own `Cache-Control`, a preview's or not. */
    asset?: true;
    /** Answered by the site's `routes`: not this app's page, so no `preload` hints. */
    routed?: true;
    /** A CMS redirect. */
    redirect?: true;
    /** A site widget's page: private, `no-store`, `noindex`. */
    widget?: true;
    /** The visitor's `deco_vid` cookie, on a first visit to the live site. */
    visitorCookie?: string;
  }

  /**
   * What a page or server-function request reads, decided once: the visitor
   * (`readVisitor`: the `deco_vid` cookie, or a new visitor) on
   * `x-deco-visitor`, each test and campaign on or off for it and the
   * request's version (`readAssignments`) on `x-deco-assignments`, and the
   * cookie to send when the visitor had no id. A preview (a draft, or an old
   * release) sends no cookie: Studio is not a visitor.
   */
  async function withDecisions(
    request: Request,
    draft: DraftDecision,
  ): Promise<{
    request: Request;
    visitor: Visitor | null;
    assignments?: RequestAssignments;
    visitorCookie?: string;
  }> {
    // TanStack Start's own build files render no content.
    if (BYPASS_PATHS.some((p) => new URL(request.url).pathname.startsWith(p))) {
      return { request, visitor: null };
    }
    const { visitor, cookie } = readVisitor(request);
    // A draft's read shares the request's release check (`decideDraft`), never one of its own.
    const releaseCheck = draft.version ? draft.releaseCheck : undefined;
    const assignments = await readAssignments(cms, {
      visitor,
      ...draft.version,
      ...(releaseCheck ? { releaseCheck } : {}),
    });
    const headers = new Headers(request.headers);
    headers.set(VISITOR_HEADER, serializeVisitor(visitor));
    headers.set(ASSIGNMENTS_HEADER, serializeAssignments(assignments));
    const forwarded = new Request(request, { headers });
    if (cookie === null || draft.version !== null) {
      return { request: forwarded, visitor, assignments };
    }
    return { request: forwarded, visitor, assignments, visitorCookie: cookie };
  }

  async function handle(
    request: Request,
    env: Env,
    ctx: ExecutionContextLike,
    decision: DraftDecision,
    preview: boolean,
    errors: ErrorCapture,
  ): Promise<Served> {
    const draft = decision.version?.version ?? null;
    const url = new URL(request.url);
    const method = request.method;
    const readOnly = method === "GET" || method === "HEAD";

    if (url.pathname === LIVENESS_PATH) {
      return {
        response: new Response("OK", {
          headers: {
            "Content-Type": "text/plain",
            "Cache-Control": PRIVATE_NO_CACHE,
          },
        }),
      };
    }
    // The draft cookie alone (`serve` adds it, as to any page): no render.
    if (url.pathname === DRAFT_SYNC_PATH && readOnly) {
      return {
        response: new Response(null, {
          status: 204,
          headers: { "Cache-Control": PRIVATE_NO_CACHE },
        }),
      };
    }
    // A site widget's page: the app's, rendered for the editor alone. No CMS
    // redirect, `routes` or `pageCache`, no visitor and no assignments: it shows
    // no content, only the value the editor posts to it.
    if (readOnly && isWidgetPath(url.pathname)) {
      const render = renderer(
        request,
        env,
        ctx,
        { draft, unavailable: decision.unavailable === true, url },
        errors,
      );
      return { response: await render(), widget: true };
    }
    if (REMOVED_ADMIN_PATHS.some((p) => url.pathname.startsWith(p))) {
      return {
        response: new Response("Not Found", {
          status: 404,
          headers: { "Cache-Control": PRIVATE_NO_CACHE },
        }),
      };
    }
    const asset =
      FINGERPRINTED_ASSET_RE.test(url.pathname) ||
      STATIC_PATHS.some((p) => url.pathname.startsWith(p));

    if (
      readOnly &&
      !asset &&
      !isServerFnPath(url.pathname) &&
      !BYPASS_PATHS.some((p) => url.pathname.startsWith(p))
    ) {
      const redirect = await findRedirect(url, draft, decision.releaseCheck, env, ctx);
      if (redirect) return { response: redirect, redirect: true };
    }

    if (options.routes) {
      const routed = await options.routes(request, env, ctx);
      if (routed) return { response: routed, routed: true };
    }

    if (asset) {
      const origin = await serverEntry.fetch(request, env, ctx);
      if (origin.status !== 200) return { response: origin, asset: true };
      if (isHtml(origin)) {
        return { response: new Response("Not Found", { status: 404 }), asset: true };
      }
      const resp = mutable(origin);
      resp.headers.set("Cache-Control", "public, max-age=31536000, immutable");
      resp.headers.set("Vary", "Accept-Encoding");
      return { response: resp, asset: true };
    }

    const visited = await withDecisions(request, decision);
    const served = await page(
      visited.request,
      env,
      ctx,
      {
        draft,
        preview,
        unavailable: decision.unavailable === true,
        url,
        visitor: visited.visitor,
        assignments: visited.assignments,
      },
      errors,
    );
    return visited.visitorCookie === undefined
      ? served
      : { ...served, visitorCookie: visited.visitorCookie };
  }

  /**
   * Renders `request` with the app, in the request scope (`runInScope`), with
   * `x-page-status` applied and errors reported once.
   */
  function renderer(
    request: Request,
    env: Env,
    ctx: ExecutionContextLike,
    inputs: { draft: string | null; unavailable: boolean; url: URL },
    errors: ErrorCapture,
  ): (scope?: { csegToken?: string }) => Promise<Response> {
    const { draft, unavailable, url } = inputs;
    return async (scope) => {
      const source = isServerFnPath(url.pathname) ? "action" : "render";
      let reported = false;
      const report = (error: unknown, status?: number) => {
        reported = true;
        errors.rendered = true;
        errors.report(error, source, status);
      };
      try {
        const response = withPageStatus(
          await runInScope(
            {
              csegToken: scope?.csegToken,
              draft: draft ?? undefined,
              reportError: report,
              ...(unavailable ? { draftUnavailable: true } : {}),
            },
            () => serverEntry.fetch(request, env, ctx),
          ),
        );
        if (response.status >= 500 && !reported) report(undefined, response.status);
        return response;
      } catch (error) {
        report(error, 500);
        throw error;
      }
    };
  }

  /**
   * A page or server-function request: the site's `pageCache` when it may
   * cache it, else the app. A preview (any draft signal) always renders: its
   * headers are set at the exit (`serve`).
   */
  async function page(
    request: Request,
    env: Env,
    ctx: ExecutionContextLike,
    inputs: {
      draft: string | null;
      preview: boolean;
      unavailable: boolean;
      url: URL;
      visitor: Visitor | null;
      assignments: RequestAssignments | undefined;
    },
    errors: ErrorCapture,
  ): Promise<Served> {
    const { draft, preview, url, visitor, assignments } = inputs;
    const render = renderer(request, env, ctx, inputs, errors);

    if (draft !== null || preview) return { response: await render() };
    // A signed request's page is that caller's: no shared cache may keep it,
    // whatever the app said (RFC 9111 lets one store a `public` answer to it).
    if (request.headers.has("authorization")) {
      const out = mutable(await render());
      out.headers.set("Cache-Control", PRIVATE_NO_CACHE);
      return { response: out };
    }
    if (
      !options.pageCache ||
      visitor === null ||
      assignments === undefined ||
      !isCacheable(request, { version: draft, dev })
    ) {
      return { response: await render() };
    }
    const response = await options.pageCache({
      request,
      url,
      visitor,
      assignments,
      device: detectDevice(request.headers.get("user-agent") ?? ""),
      env,
      ctx,
      render,
    });
    return { response, cached: true };
  }

  async function serve(
    incoming: Request,
    env: Env,
    ctx: ExecutionContextLike,
    errors: ErrorCapture,
  ): Promise<{ response: Response; served: Served; draft: boolean }> {
    // Any draft signal makes the request a preview, whatever the decision.
    const preview = hasDraftSignal(incoming);
    let decision: DraftDecision = { version: null, setCookie: null };
    try {
      decision = await decideDraft(cms, incoming, { dev });
    } catch {
      // The settings didn't load: the request gets the release.
    }
    // The page reads the version, the visitor and the assignments from these
    // headers; a copy from outside never counts.
    let request = incoming;
    const own = [VERSION_HEADER, VISITOR_HEADER, ASSIGNMENTS_HEADER, RELEASE_CHECK_HEADER];
    if (own.some((name) => incoming.headers.has(name)) || decision.version !== null) {
      const headers = new Headers(incoming.headers);
      for (const name of own) headers.delete(name);
      if (decision.version !== null) headers.set(VERSION_HEADER, decision.version.version);
      // The page's draft reads wait for the request's release check, never one of their own.
      if (decision.version !== null && decision.releaseCheck !== undefined) {
        headers.set(RELEASE_CHECK_HEADER, decision.releaseCheck);
      }
      request = new Request(incoming, { headers });
    }

    const served = await handle(request, env, ctx, decision, preview, errors);
    const draft = decision.version !== null || preview;
    let response = served.response;
    // A WebSocket upgrade passes through untouched.
    if (response.status === 101) return { response, served, draft };
    response = mutable(response);

    // CDN-Cache-Control is decided here, at the single exit: a response that
    // names none (the app's, the site's cache's or a route's) tells the CDN
    // no-store, so only what the site chose to share is kept in front of it.
    if (!response.headers.has("CDN-Cache-Control")) {
      response.headers.set("CDN-Cache-Control", "no-store");
    }
    // A site widget's page is the editor's alone: never stored, never indexed,
    // whatever the app said (a preview's headers included).
    if (served.widget) {
      response.headers.set("Cache-Control", PRIVATE_NO_CACHE);
      response.headers.set("CDN-Cache-Control", "no-store");
      response.headers.set("X-Robots-Tag", "noindex");
    } else if (preview && !served.asset) {
      // A preview's response is never answered from a cache: the exact header,
      // whatever the app or a route said. A fingerprinted asset stays immutable.
      for (const [k, v] of Object.entries(draftResponseHeaders(true))) {
        if (k.toLowerCase() !== "vary") response.headers.set(k, v);
        else appendVary(response.headers, v);
      }
      // Nor kept by the CDN, whatever a route said: with the draft in a cookie
      // a preview shares its URL with the published page.
      response.headers.set("CDN-Cache-Control", "no-store");
    }
    // A link's cookie only with a page that rendered: a failed render never
    // pins the preview to it. The cookie that ends a preview always goes.
    const ending = decision.version === null;
    if (decision.setCookie && (ending || response.status < 500)) {
      response.headers.append("Set-Cookie", decision.setCookie);
    }
    if (served.visitorCookie) response.headers.append("Set-Cookie", served.visitorCookie);
    dedupeSetCookies(response);
    if (isHtml(response)) {
      securityHeaders ??= htmlSecurityHeaders(
        options.csp,
        dev,
        studioOrigins(options.studioOrigins),
      );
      for (const [k, v] of Object.entries(securityHeaders)) {
        if (!response.headers.has(k)) response.headers.set(k, v);
      }
      if (!served.routed) {
        for (const link of preloadLinks) response.headers.append("Link", link);
      }
    }

    return { response, served, draft };
  }

  return {
    async fetch(incoming, env, ctx) {
      const clock = performance.now();
      if (!dev) {
        const token = (env as { DECO_SITE_TOKEN?: unknown } | null | undefined)?.DECO_SITE_TOKEN;
        applySiteToken(cms, typeof token === "string" ? token : undefined);
      }
      const errors = errorsFor(incoming, ctx);
      let result: Awaited<ReturnType<typeof serve>>;
      try {
        result = await serve(incoming, env, ctx, errors);
      } catch (error) {
        // The runtime answers a thrown request with a 500.
        measure(incoming, ctx, (performance.now() - clock) / 1000, 500, "BYPASS", undefined);
        errors.report(error, "request", 500);
        throw error;
      }
      const { response, served, draft } = result;
      if (response.status >= 500 && !errors.rendered) {
        errors.report(
          undefined,
          served.routed ? "route" : "request",
          response.status,
          served.routed,
        );
      }
      measure(
        incoming,
        ctx,
        (performance.now() - clock) / 1000,
        response.status,
        cacheLabel(response, draft, served),
        served,
      );
      return response;
    },
  };
}
