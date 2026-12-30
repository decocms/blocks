/**
 * Build-time half of the "is this site sending ANY pageviews?" check.
 *
 * A TanStack site whose root renders only `DecoRootLayout` ships with no
 * pageview collector unless it either configures Deco Analytics (`Stats`:
 * `DECO_ANALYTICS_SITE_KEY`, `DECO_ANALYTICS_FIRST_PARTY=true` or
 * `DECO_ANALYTICS_ORIGIN`) or renders OneDollarStats (`<DecoRootLayout
 * oneDollarStats />`, or `<OneDollarStats />` mounted by hand). Nothing fails
 * when it has neither — the dashboard simply stays at zero.
 *
 * What a build can see, and what it cannot:
 *
 * - SOURCE: whether the site's own modules (under the Vite root, outside
 *   node_modules) pass `oneDollarStats` to `DecoRootLayout` or render
 *   `<OneDollarStats`. Read from the files on disk, so plugin order (JSX
 *   already compiled or not) does not matter.
 * - ENV: `process.env` of the build, `.env*` files (Vite `loadEnv`, no prefix
 *   filter) and the `vars` of `wrangler.jsonc` / `wrangler.json` /
 *   `wrangler.toml`. NOT Worker secrets or variables set only in the
 *   Cloudflare dashboard — a site configured that way gets a warning it can
 *   ignore (or silence, below); the runtime check in `DecoRootLayout` is the
 *   one that knows for sure.
 *
 * Outcome: a loud `warn`, never a failure — unless `DECO_ANALYTICS_STRICT=true`,
 * which turns it into a build error. Silenced by an explicit opt-out
 * (`DECO_ANALYTICS_ENABLED=false`) or `decoVitePlugin({ analyticsCheck: false })`.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** Strip `//` and `/* *\/` comments and trailing commas from JSONC, string-aware. */
export function parseJsonc(text) {
  let out = "";
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (inStr) {
      out += c;
      if (c === "\\") {
        out += n ?? "";
        i++;
      } else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === "/" && n === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && n === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/**
 * `vars` declared in the site's wrangler config: top level plus every
 * `env.<name>.vars` (a build cannot know which environment it deploys to, so
 * a value in any of them counts). Best effort — unreadable config → `{}`.
 */
export function readWranglerVars(root) {
  /** @type {Record<string, string>} */
  const vars = {};
  const merge = (v) => {
    if (v && typeof v === "object") {
      for (const [k, val] of Object.entries(v)) {
        if (!(k in vars)) vars[k] = typeof val === "string" ? val : JSON.stringify(val);
      }
    }
  };
  for (const name of ["wrangler.jsonc", "wrangler.json"]) {
    const file = path.join(root, name);
    if (!existsSync(file)) continue;
    try {
      const cfg = parseJsonc(readFileSync(file, "utf8"));
      merge(cfg.vars);
      for (const env of Object.values(cfg.env ?? {})) merge(env?.vars);
    } catch {
      // unreadable — fall through to the other sources
    }
    return vars;
  }
  const toml = path.join(root, "wrangler.toml");
  if (existsSync(toml)) {
    try {
      // Only `KEY = "value"` lines inside a `[vars]` / `[env.x.vars]` table.
      let inVars = false;
      for (const line of readFileSync(toml, "utf8").split("\n")) {
        const t = line.trim();
        if (t.startsWith("[")) {
          inVars = /^\[(env\.[^\]]+\.)?vars\]$/.test(t);
          continue;
        }
        if (!inVars) continue;
        const m = t.match(/^"?([A-Za-z0-9_]+)"?\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+))/);
        if (m && !(m[1] in vars)) vars[m[1]] = m[2] ?? m[3] ?? m[4];
      }
    } catch {
      // ignore
    }
  }
  return vars;
}

/** Mirrors `resolveStatsTarget` in `@decocms/blocks/sdk/pageviewGuard` (env only). */
export function statsConfigured(env) {
  if (env.DECO_ANALYTICS_ENABLED === "false") return false;
  return Boolean(
    env.DECO_ANALYTICS_SITE_KEY ||
      env.DECO_ANALYTICS_ORIGIN !== undefined ||
      env.DECO_ANALYTICS_FIRST_PARTY === "true",
  );
}

const LAYOUT_FLAG_RE = /\boneDollarStats(?!\s*=\s*\{\s*false\s*\})(?=[\s/>={])/;

/** Comments out, so a doc line mentioning the component does not count as mounting it. */
function stripComments(code) {
  return code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

/** What one site source file contributes. */
export function scanSource(rawCode) {
  const code = stripComments(rawCode);
  return {
    layoutFlag: code.includes("<DecoRootLayout") && LAYOUT_FLAG_RE.test(code),
    handMounted: /<OneDollarStats\b/.test(code),
  };
}

const SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?|mdx)$/;

/**
 * Decide from a finished module graph. `moduleIds` are the environment's
 * module ids; `root` is the Vite root. Returns `null` when the graph does not
 * contain `DecoRootLayout` (the site composes its own root; nothing to judge).
 */
export function evaluatePageviewSources({
  moduleIds,
  root,
  env,
  readFile = (f) => readFileSync(f, "utf8"),
}) {
  const ids = [...moduleIds];
  if (!ids.some((id) => /[\\/]DecoRootLayout\.[jt]sx?(\?|$)/.test(id))) return null;

  const rootDir = path.resolve(root) + path.sep;
  let layoutFlag = false;
  let handMounted = false;
  for (const raw of ids) {
    const id = raw.split("?")[0];
    if (
      id.startsWith("\0") ||
      !id.startsWith(rootDir) ||
      id.includes(`${path.sep}node_modules${path.sep}`)
    ) {
      continue;
    }
    if (!SOURCE_EXT_RE.test(id)) continue;
    let code;
    try {
      code = readFile(id);
    } catch {
      continue;
    }
    const r = scanSource(code);
    layoutFlag ||= r.layoutFlag;
    handMounted ||= r.handMounted;
  }

  const optOut = env.DECO_ANALYTICS_ENABLED === "false";
  const stats = statsConfigured(env);
  const odsKilled = env.ONEDOLLAR_ENABLED === "false";
  const ods = (layoutFlag || handMounted) && !odsKilled;
  return { optOut, stats, ods, layoutFlag, handMounted, odsKilled, ok: optOut || stats || ods };
}

export function pageviewWarningMessage(result) {
  const lines = [
    "[deco] analytics: this build has NO pageview collector — pageviews (what deco bills by) will not be recorded.",
    "  • OneDollarStats: " +
      (result.odsKilled && (result.layoutFlag || result.handMounted)
        ? "mounted, but ONEDOLLAR_ENABLED=false"
        : "not mounted (no `oneDollarStats` on <DecoRootLayout>, no <OneDollarStats /> in src)"),
    "  • Deco Analytics: no DECO_ANALYTICS_SITE_KEY / DECO_ANALYTICS_FIRST_PARTY=true / DECO_ANALYTICS_ORIGIN in the build env, .env files or wrangler vars",
    "  Fix: <DecoRootLayout siteName=… oneDollarStats />  (and/or set DECO_ANALYTICS_SITE_KEY)",
    "  If the key is set only as a Worker secret / dashboard variable, this check cannot see it — the server logs a",
    "  one-time warning at runtime if it is really missing. Opt out: DECO_ANALYTICS_ENABLED=false, or",
    "  decoVitePlugin({ analyticsCheck: false }). DECO_ANALYTICS_STRICT=true turns this warning into a build error.",
  ];
  return lines.join("\n");
}

/**
 * The merged env a build can see. Earlier sources win: the process env (CI),
 * then `.env*` files, then wrangler vars.
 */
export async function readBuildEnv({ root, mode, envDir }) {
  /** @type {Record<string, string | undefined>} */
  let fileEnv = {};
  try {
    const { loadEnv } = await import("vite");
    fileEnv = loadEnv(mode ?? "production", envDir ?? root, "");
  } catch {
    // vite unavailable (tests) — process env + wrangler only
  }
  return { ...readWranglerVars(root), ...fileEnv, ...process.env };
}
