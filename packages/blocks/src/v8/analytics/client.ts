/**
 * `@decocms/blocks/analytics/client`: the Deco Analytics client for a v8 site,
 * without the external tag. It runs the same files decocms/analytics bundles
 * into `/_dq/a.js` (core, then each module), so identification, the queue,
 * the transport and the automatic collection have one implementation for both.
 *
 * Importing this module does nothing: no DOM access, safe on the server.
 * `createAnalytics()` (or `startAnalytics()`, its older name) does the work in the
 * browser and never throws or rejects, so a failure is "analytics stopped", never
 * "the page broke".
 */

import { parentTest } from "../nested.ts";
import { siteKeyKind } from "../siteKey.ts";

/** Where a signed public key's events go. A `dq_` key keeps the default: the page's own host. */
const HOSTED_ENDPOINT = "https://analytics.decocms.com/_dq/e";

/** The optional modules, by the names the collector's site config uses. */
export type AnalyticsModule =
  | "click"
  | "commerce"
  | "consent"
  | "deco"
  | "engagement"
  | "errors"
  | "heatmap"
  | "vitals";

export interface AnalyticsClientOptions {
  /** Modules to load after core, in this order. Default none: core alone collects page views. */
  modules?: AnalyticsModule[];
  /**
   * Where events go. Default `/_dq/e` on the page's own host, which is what makes the
   * collector resolve the site from the `Host` header, the only resolution billing trusts.
   * With a signed public key, default `https://analytics.decocms.com/_dq/e`.
   */
  endpoint?: string;
  /**
   * The site's declared key, a signed public key or a `dq_` one, for a host the collector can't
   * resolve. Its events are `tag`-grade. A private key is refused: nothing starts.
   */
  key?: string;
  /** Share of sheddable events to keep, 0 to 1. Core events (`$…`) are always kept. */
  sampling?: number;
  /** 1 lets the consent module keep a stable id once the visitor consents. Default 0. */
  tier?: 0 | 1;
  /** The site routes on `location.hash`, so a hash change is a page view. */
  hash?: boolean;
  /** Collect on a development host too (localhost, private ranges). */
  dev?: boolean;
  /**
   * For an app whose addresses hold ids or names (`/orders/123`): the path to send instead of the
   * page's own, such as `/orders/:id`. Pages then group by it. With it set, nothing else of the
   * address is sent: no query (so no campaign parameters), only the origin of a referrer from
   * another site, no site search term and no heatmap view mode. If it throws, or returns anything
   * but a non-empty string, the path is `/`.
   *
   * It does not cover what is read from the page itself. Leave these out if that is private too:
   * - `errors` and `captureException` (with or without the module): messages, file names and
   *   stacks, which can hold the page's address;
   * - `engagement`: the targets of outbound links and downloads;
   * - `click`: ids and classes of elements;
   * - `heatmap`: ids and names of sections and elements;
   * - `track`: whatever you pass to it.
   *
   * An external tag on the same page starts first and sends its page view with the real address;
   * one from before this option ignores it for good. Use one or the other, not both.
   *
   * If the browser refuses the last request, `sendBeacon` takes it. It can't set a referrer policy,
   * so on a page with `Referrer-Policy: unsafe-url`, or with a collector on the page's own origin,
   * its `Referer` header still carries the address.
   */
  path?: (pathname: string) => string;
  /** Heatmap module: share of page views it samples, 0 to 1. */
  heatmapRate?: number;
  /** Errors module: cross-origin script hosts that count as the site's own. */
  errorHosts?: string[];
  /**
   * The visitor's A/B tests as the page rendered them: each test of the saved `experiments`
   * block on or off, exactly the map that decided the page (on TanStack, what the worker
   * decided, `requestAssignments(request)?.experiments`). Every event then carries each test's
   * arm, `on` or `off`, in `exp`, the first page view included, and the collector stores it as
   * it stores any `exp`. Passing the decision rather than an id keeps what is measured equal to
   * what was shown, a preview's switched tests and a release change included. Leave it unset
   * on a preview, whose switched tests are no visitor's. A test within a test
   * (`plp-optimizer/b`) is sent only while its parent is on, so its `on`/`off` compares the
   * parent's own arms (B against A) and the control carries the parent alone.
   */
  experiments?: Readonly<Record<string, boolean>>;
}

/**
 * The decided tests as the collector's `exp` values, `on` or `off`; non-boolean entries left
 * out, and so is a `<parent>/<child>` test whose parent is off: that visitor never saw either arm.
 */
function armsOf(
  experiments: Readonly<Record<string, boolean>> | undefined,
): Record<string, string> {
  const arms = Object.create(null) as Record<string, string>;
  if (typeof experiments !== "object" || experiments === null) return arms;
  const has = (name: string) => typeof experiments[name] === "boolean";
  for (const name of Object.keys(experiments)) {
    const on = experiments[name];
    if (typeof on !== "boolean") continue;
    const parent = parentTest(name, has);
    if (parent !== undefined && experiments[parent] !== true) continue;
    arms[name] = on ? "on" : "off";
  }
  return arms;
}

/** One loader per file, so a bundler splits each module into its own chunk. */
const MODULES: Record<AnalyticsModule, () => Promise<unknown>> = {
  click: () => import("./runtime/modules/click.ts"),
  commerce: () => import("./runtime/modules/commerce.ts"),
  consent: () => import("./runtime/modules/consent.ts"),
  deco: () => import("./runtime/modules/deco.ts"),
  engagement: () => import("./runtime/modules/engagement.ts"),
  errors: () => import("./runtime/modules/errors.ts"),
  heatmap: () => import("./runtime/modules/heatmap.ts"),
  vitals: () => import("./runtime/modules/vitals.ts"),
};

/** Says why analytics didn't start. Never the key itself: it may be a secret. */
function refuse(why: string): void {
  console.warn(`[decocms/blocks] analytics did not start, and sent nothing: ${why}.`);
}

/**
 * Starts collection in the browser: the page view now and on every client-side
 * navigation, plus whatever the modules collect. Call it once, after the page is
 * interactive; nothing visual should wait on it. Resolves to the client's API
 * (`track`, `pageview`, the modules' helpers such as `addToCart`), or null on the
 * server, when collection is off for this visitor (automation, opt-out, a
 * development host) or when anything failed.
 *
 * If the external tag already booted on this page, it is left alone and its API
 * is returned: one client per page, whichever came first.
 *
 * `createAnalytics({ publicKey })` is its newer name, for a site with a key.
 */
export async function startAnalytics(
  options: AnalyticsClientOptions = {},
): Promise<Record<string, unknown> | null> {
  if (typeof window === "undefined") return null;
  const kind = siteKeyKind(options.key);
  if (kind === "private") {
    refuse(
      "the key is not the site's public key. The private key is a server secret: remove it from " +
        "the browser code and pass it to createCMS({ privateKey }) on the server",
    );
    return null;
  }
  const w = window as unknown as Record<string, any>;
  try {
    const arms = armsOf(options.experiments);
    if (w.__dqBooted) {
      // The tag booted first: its API is the client, so the arms go through it.
      if (typeof w.__dq?.track !== "function") return null;
      if (options.path) {
        if (!w.__dq.path) {
          console.warn(
            "[decocms/blocks] analytics: another tag started first on this page. It sent the real " +
              "address before `path` was set, and an older one ignores `path`: remove that tag.",
          );
        }
        w.__dq.path = options.path;
      }
      for (const name of Object.keys(arms)) w.__dq.setExperiment?.(name, arms[name]);
      return w.__dq;
    }

    // The same fields the collector writes ahead of `/_dq/a.js`, and the same precedence: what
    // the page already set on `window.__dq` wins. `q` is held back and replayed below, once
    // every module has registered: core replays its stub in a microtask, and a module in its
    // own chunk arrives later than that, so a helper queued before boot would be dropped.
    const page = (w.__dq ?? {}) as Record<string, unknown>;
    const queued = Array.isArray(page.q) ? [...page.q] : [];
    w.__dq = Object.assign(
      {
        s: "unknown",
        e: options.endpoint ?? "/_dq/e",
        r: options.sampling ?? 1,
        tier: options.tier ?? 0,
        ...(options.hash ? { hash: 1 } : {}),
        ...(options.dev ? { dev: true } : {}),
        ...(options.key ? { k: options.key } : {}),
        ...(options.heatmapRate !== undefined ? { hr: options.heatmapRate } : {}),
        ...(options.errorHosts?.length ? { er: options.errorHosts } : {}),
      },
      page,
      // A signed key and its collector go together: a field left on the page can't split them.
      kind === "public" ? { k: options.key, e: options.endpoint ?? HOSTED_ENDPOINT } : {},
      options.path ? { path: options.path } : {},
      // The page's own map (another script's tests) is kept; on a name both carry, the arm the
      // page rendered wins. Set before core boots, so the first page view carries it.
      Object.keys(arms).length ? { x: { ...(page.x as object), ...arms } } : {},
      { q: [] },
    );

    await import("./runtime/src/index.ts");
    // Core assigns its API only when it collects; skipped means skipped, modules included.
    if (typeof w.__dq.track !== "function") return null;

    for (const name of new Set(options.modules ?? [])) await MODULES[name]?.();
    // A module may set a test of its own on load: `deco` reads v7's `deco_segment`, which a
    // migrated visitor still carries and v8 never rewrites. The arm the page rendered wins.
    for (const name of Object.keys(arms)) w.__dq.setExperiment?.(name, arms[name]);
    for (const r of queued) w.__dq.q?.push?.(r);
    return w.__dq;
  } catch {
    return null;
  }
}

export interface CreateAnalyticsOptions extends Omit<AnalyticsClientOptions, "key"> {
  /**
   * The site's public key, which may appear in the page. An older `dq_` key works too, and keeps
   * sending where it does today. Never the private key: that one is refused.
   */
  publicKey: string;
}

export interface AnalyticsHandle {
  /** Sends your own event. Called before the client loads, it waits for it. Does nothing on the server. */
  track(name: string, props?: Record<string, string | number | boolean>): void;
  /** What `startAnalytics` resolves to: the whole API with the modules' helpers, or null. */
  ready: Promise<Record<string, unknown> | null>;
}

/**
 * Turns the site's analytics on, in the browser, and returns at once. Nothing calls it for you.
 * Call it once, at module scope in a file the browser loads (your root route or a client
 * component imports it): on the server it does nothing.
 *
 * ```ts
 * export const analytics = createAnalytics({ publicKey });
 * analytics.track("banner_click", { banner: "natal" });
 * ```
 */
export function createAnalytics(options: CreateAnalyticsOptions): AnalyticsHandle {
  const ready = startWithKey(options);
  type Track = AnalyticsHandle["track"];
  // Until the client loads, `track` keeps the calls; then it is the client's own, or nothing.
  const early: Parameters<Track>[] = [];
  let send: Track = (...call) => void early.push(call);
  if (typeof window === "undefined") send = () => {};
  void ready.then((api) => {
    send = (api?.track as Track | undefined) ?? (() => {});
    for (const call of early.splice(0)) send(...call);
  });
  return { track: (name, props) => send(name, props), ready };
}

async function startWithKey(
  options: CreateAnalyticsOptions,
): Promise<Record<string, unknown> | null> {
  if (typeof window === "undefined") return null;
  const { publicKey, ...rest } = options ?? {};
  // Without a key the events would go to the page's own host, which may not be a collector.
  if (siteKeyKind(publicKey) === "other") {
    refuse(
      "createAnalytics needs publicKey, the site's public key, and got none or something else",
    );
    return null;
  }
  return startAnalytics({ ...rest, key: publicKey });
}
