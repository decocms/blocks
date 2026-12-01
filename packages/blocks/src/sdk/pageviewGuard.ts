/**
 * "Is this site sending ANY pageviews?" — the runtime half of the check.
 *
 * A site can ship with no pageview collector at all and nothing says so: no
 * error, no failed request, just a dashboard (and a billing line) that stays
 * at zero. It happens when a TanStack root renders only `DecoRootLayout`:
 * `Stats` renders nothing without a site key / first-party / origin setting,
 * and `OneDollarStats` is only there if the site mounts it (or passes
 * `oneDollarStats` to the layout).
 *
 * This module holds the pieces that decide it, kept framework-free so the
 * layout's one-line check and the tests share them:
 *
 * - {@link resolveStatsTarget} — the exact env gate `Stats` renders behind.
 * - {@link markOneDollarStatsRendered} — set by `OneDollarStats` when it
 *   renders its tag on the server.
 * - {@link warnIfNoPageviews} — one `console.warn` per isolate when neither
 *   rendered, the site did not opt out, and the host is not local.
 *
 * Warning only. Nothing here changes what a page renders.
 *
 * The build-time half lives in `@decocms/tanstack/vite` (`pageviewCheck.js`).
 */

/** The collector's own origin. Re-exported by `Stats` as `DEFAULT_ORIGIN`. */
export const STATS_DEFAULT_ORIGIN = "https://analytics.decocdn.com";

type Env = Record<string, string | undefined>;

function readEnv(): Env {
  // `process` does not exist in a browser unless the bundler provides it.
  return typeof process !== "undefined" && process.env ? (process.env as Env) : {};
}

/**
 * Where `Stats` would load the collector from, or `null` when it renders
 * nothing. This is `Stats`' own gate — it calls this — so the check and the
 * component cannot drift apart.
 */
export function resolveStatsTarget(
  props: { origin?: string; siteKey?: string } = {},
  env: Env = readEnv(),
): { base: string; key: string | undefined } | null {
  if (env.DECO_ANALYTICS_ENABLED === "false") return null;
  const base =
    props.origin ??
    env.DECO_ANALYTICS_ORIGIN ??
    (env.DECO_ANALYTICS_FIRST_PARTY === "true" ? "" : STATS_DEFAULT_ORIGIN);
  const key = props.siteKey ?? env.DECO_ANALYTICS_SITE_KEY;
  if (base === STATS_DEFAULT_ORIGIN && !key) return null;
  return { base, key };
}

let oneDollarStatsRendered = false;
let warned = false;

/** Called by `OneDollarStats` when it renders its tracker tag on the server. */
export function markOneDollarStatsRendered(): void {
  oneDollarStatsRendered = true;
}

/** `localhost`, `*.localhost`, loopback and unspecified addresses. */
export function isLocalHost(host: string | undefined | null): boolean {
  if (!host) return true;
  const h = host
    .toLowerCase()
    .replace(/:\d+$/, "")
    .replace(/^\[|\]$/g, "");
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h === "0.0.0.0" ||
    h === "::1" ||
    h === "::" ||
    h.startsWith("127.")
  );
}

/** The message, or `null` when pageviews flow / the site opted out / the host is local. */
export function noPageviewsMessage(
  host: string | undefined | null,
  env: Env = readEnv(),
): string | null {
  if (env.DECO_ANALYTICS_ENABLED === "false") return null; // explicit opt-out
  if (isLocalHost(host)) return null;
  if (oneDollarStatsRendered) return null;
  if (resolveStatsTarget({}, env)) return null;
  return [
    `[deco] analytics: ${host} is serving pages with NO pageview collector.`,
    "Neither OneDollarStats nor Deco Analytics (Stats) rendered, so no pageviews are recorded",
    "for this site — and pageviews are what deco bills by.",
    "Fix: pass `oneDollarStats` to <DecoRootLayout> (or mount <OneDollarStats /> in __root.tsx),",
    "and/or set DECO_ANALYTICS_SITE_KEY. To opt out deliberately, set DECO_ANALYTICS_ENABLED=false.",
    "(A <OneDollarStats /> imported from an @decocms/apps-website older than this check is not",
    "seen by it; upgrading @decocms/apps-website fixes that.)",
  ].join(" ");
}

/**
 * Warn once per isolate when the site sends no pageviews. Call it on the
 * server after the page's collectors have rendered (the layout renders it
 * last in `<body>`). Returns whether it warned, for tests.
 */
export function warnIfNoPageviews(host: string | undefined | null, env: Env = readEnv()): boolean {
  if (warned) return false;
  const msg = noPageviewsMessage(host, env);
  if (!msg) return false;
  warned = true;
  console.warn(msg);
  return true;
}

/** @internal — reset module state for tests. NEVER call from app code. */
export function __resetPageviewGuardForTests(): void {
  oneDollarStatsRendered = false;
  warned = false;
}
