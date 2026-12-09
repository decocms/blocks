/**
 * `@decocms/blocks/metrics`: the site's own request metric, for the framework
 * bindings (`createDecoWorker` in `@decocms/tanstack`, `register` from
 * `@decocms/nextjs/instrumentation`). Sites don't import it: a binding records
 * every request it serves. See /next/telemetry.
 *
 * One function, `recordServerRequest`, records one served request as
 * `http.server.request.duration` (seconds, OpenTelemetry's recommended
 * buckets, the same as the upstream clients' `http.client.request.duration`)
 * in the CMS's telemetry in the same process, labelled `http.route`,
 * `http.request.method`, `status_class`, `cache` and, when the binding knows
 * it, `device`. Every label is normalized to a short list of values so the
 * metric stays low-cardinality whatever the binding passes.
 *
 * `deco.page` (8.24) is the one label that says what was served: the CMS
 * page's block name when a CMS page rendered (`page`), otherwise
 * `route:<template>` (APIs, loaders, assets, 404s, redirects). Distinct
 * page names are capped per isolate ({@link MAX_PAGES}; beyond it
 * `page:_other`). `http.route` stays, unchanged, for the queries that group
 * by it.
 *
 * The request's own path (`path`) never becomes a label. It is normalized
 * (`normalizePath`: no query, ids as `:id`, ≤ 120 chars) and goes to:
 * - a per-isolate top-K sketch (`PathSketch`, K = 50 plus `other`), sent
 *   once a minute, and on `flushTelemetry`, as one `deco.paths.top` event
 *   whose `deco.paths` attribute is the JSON table;
 * - a `deco.request.tail` event for a 5xx, a request slower than its page's
 *   running p95, or (off by default) a random sample, at most
 *   `tailPerMinute` per isolate.
 * Both are OTLP log records with severity INFO, sent whenever metrics are.
 * `configureRequestPaths` tunes them.
 *
 * Off when telemetry is off: with no telemetry destination (no `token` and no
 * `endpoint`) or `metrics: false` in the content it records nothing and never
 * calls the binding's route function, so finding the route costs nothing.
 * It never throws and its promise never rejects: a binding hands it to
 * `waitUntil` (or lets it run) and a metric never breaks a request.
 */
import { normalizePath, PathSketch, type SketchRow, TailSampler } from "./pathSketch.ts";
import { currentTelemetry, type TelemetryPipeline } from "./telemetry.ts";

export { onPageMatched } from "./pageHook.ts";
export { normalizePath } from "./pathSketch.ts";

/** The metric's name. */
const SERVER_REQUEST_DURATION = "http.server.request.duration";

/** OpenTelemetry's well-known methods; anything else is `_OTHER`. */
const METHODS = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "DELETE",
  "CONNECT",
  "OPTIONS",
  "TRACE",
  "PATCH",
]);
const CACHE = new Set(["HIT", "MISS", "BYPASS", "DRAFT"]);
const DEVICES = new Set(["mobile", "tablet", "desktop"]);
const MAX_ROUTE = 200;
/** Distinct CMS page names `deco.page` takes per isolate; more are `page:_other`. */
const MAX_PAGES = 200;
const MAX_PAGE = 100;
const TOP_PATHS_EVENT = "deco.paths.top";
const TAIL_EVENT = "deco.request.tail";

/** How request paths are kept (see `configureRequestPaths`). */
interface RequestPathOptions {
  /** Paths kept per isolate in the top-K table; default 50. */
  topK?: number;
  /** How often the table is sent, in ms; default 60 000. */
  flushMs?: number;
  /** Most `deco.request.tail` events per minute per isolate; default 10, 0 is off. */
  tailPerMinute?: number;
  /** Fraction (0–1) of other requests sent as tail events with `deco.tail.reason=sample`; default 0. */
  sampleRate?: number;
}

const DEFAULTS: Required<RequestPathOptions> = {
  topK: 50,
  flushMs: 60_000,
  tailPerMinute: 10,
  sampleRate: 0,
};

interface PathState {
  options: Required<RequestPathOptions>;
  sketch: PathSketch;
  tail: TailSampler;
  windowStart: number;
  pages: Set<string>;
}

const STATES = new WeakMap<TelemetryPipeline, PathState>();
let options: Required<RequestPathOptions> = { ...DEFAULTS };

/**
 * For a binding or a site's server entry: tunes the top-paths table and the
 * tail events (each option falls back to its default). Takes effect for the
 * next window.
 */
export function configureRequestPaths(next: RequestPathOptions = {}): void {
  const num = (value: unknown, fallback: number, min: number, max: number) =>
    typeof value === "number" && Number.isFinite(value)
      ? Math.min(max, Math.max(min, value))
      : fallback;
  options = {
    topK: Math.floor(num(next.topK, DEFAULTS.topK, 1, 500)),
    flushMs: num(next.flushMs, DEFAULTS.flushMs, 1_000, 3_600_000),
    tailPerMinute: Math.floor(num(next.tailPerMinute, DEFAULTS.tailPerMinute, 0, 1_000)),
    sampleRate: num(next.sampleRate, DEFAULTS.sampleRate, 0, 1),
  };
  // The current pipeline sends what it has and starts over with the new options.
  const telemetry = currentTelemetry();
  const state = telemetry && STATES.get(telemetry);
  if (telemetry !== undefined && state !== undefined) {
    flushPaths(telemetry);
    state.options = options;
    state.sketch = new PathSketch(options.topK);
    state.tail = new TailSampler({
      perMinute: options.tailPerMinute,
      sampleRate: options.sampleRate,
    });
  }
}

function stateOf(telemetry: TelemetryPipeline, now: number): PathState {
  let state = STATES.get(telemetry);
  if (state === undefined) {
    state = {
      options,
      sketch: new PathSketch(options.topK),
      tail: new TailSampler({ perMinute: options.tailPerMinute, sampleRate: options.sampleRate }),
      windowStart: now,
      pages: new Set(),
    };
    STATES.set(telemetry, state);
    // An older blocks copy's pipeline (the sink is a process global) may have no events.
    if (typeof telemetry.onDrain === "function") telemetry.onDrain(() => flushPaths(telemetry));
  }
  return state;
}

/** Sends the window's top-paths table as one event and starts a new window. */
function flushPaths(telemetry: TelemetryPipeline): void {
  const state = STATES.get(telemetry);
  if (state === undefined) return;
  const start = state.windowStart;
  state.windowStart = Date.now();
  const rows = state.sketch.drain();
  if (rows.length === 0 || typeof telemetry.event !== "function") return;
  telemetry.event(TOP_PATHS_EVENT, {
    "deco.paths.window_start_ms": start,
    "deco.paths.window_ms": state.windowStart - start,
    "deco.paths.k": state.options.topK,
    "deco.paths.count": rows.length,
    "deco.paths": JSON.stringify(rows.map(compactRow)),
  });
}

/** `[path, template, page, count, over, sumMs, p95Ms, 5xx, hits]`: a row costs ~100 bytes. */
function compactRow(row: SketchRow): (string | number)[] {
  return [
    row.path,
    row.template,
    row.page,
    row.count,
    row.over,
    row.sumMs,
    row.p95Ms,
    row.errors5xx,
    row.cacheHits,
  ];
}

/** `deco.page`: the CMS page's name, capped per isolate, else `route:<template>`. */
function pageLabel(state: PathState, page: unknown, route: string): string {
  if (typeof page === "string" && page !== "") {
    const name = page.slice(0, MAX_PAGE);
    if (state.pages.has(name)) return name;
    if (state.pages.size < MAX_PAGES) {
      state.pages.add(name);
      return name;
    }
    return "page:_other";
  }
  return `route:${route}`;
}

/** One request a binding served. */
interface ServerRequest {
  /**
   * The matched route's template (`/`, `/:slug/p`, `/_serverFn/*`), never
   * the request's path, or a function that finds it: called (and awaited)
   * only while telemetry measures. Missing, empty, or a function that throws
   * or rejects: `"unmatched"`.
   */
  route: string | undefined | (() => string | undefined | Promise<string | undefined>);
  /** The request's method; one OpenTelemetry doesn't know is `_OTHER`. */
  method: string;
  /** The response's status; a request that threw is a 500. */
  status: number;
  /** The binding's own cache decision; anything else is `BYPASS`. */
  cache: "HIT" | "MISS" | "BYPASS" | "DRAFT";
  /** `mobile`, `tablet` or `desktop`; left out otherwise. */
  device?: "mobile" | "tablet" | "desktop";
  /** From the request to the response's headers. */
  seconds: number;
  /**
   * The request's path or URL (query and hash are dropped, ids collapsed:
   * see `normalizePath`). Never a label: it feeds the top-paths table and
   * the tail events. Left out: neither is recorded for the request.
   */
  path?: string;
  /**
   * The CMS page block's name when a CMS page rendered, or a function that
   * finds it (called only while telemetry measures). `deco.page` falls back
   * to `route:<template>` without one.
   */
  page?: string | undefined | (() => string | undefined | Promise<string | undefined>);
}

/**
 * Records one served request as `http.server.request.duration`. Resolves
 * without doing anything (not even calling `route`) when telemetry is off;
 * never rejects.
 */
export async function recordServerRequest(request: ServerRequest): Promise<void> {
  try {
    const telemetry = currentTelemetry();
    if (telemetry === undefined || !telemetry.measuring()) return;
    const seconds = Number(request.seconds);
    if (!Number.isFinite(seconds) || seconds < 0) return;
    let route: unknown;
    try {
      route = typeof request.route === "function" ? await request.route() : request.route;
    } catch {
      route = undefined;
    }
    let page: unknown;
    try {
      page = typeof request.page === "function" ? await request.page() : request.page;
    } catch {
      page = undefined;
    }
    const method = String(request.method ?? "").toUpperCase();
    const status = Number(request.status);
    const device = typeof request.device === "string" ? request.device : "";
    const template =
      typeof route === "string" && route !== "" ? route.slice(0, MAX_ROUTE) : "unmatched";
    const now = Date.now();
    const state = stateOf(telemetry, now);
    const decoPage = pageLabel(state, page, template);
    const cache = CACHE.has(request.cache) ? request.cache : "BYPASS";
    const code = Number.isInteger(status) && status >= 100 && status <= 599 ? status : 500;
    telemetry.histogram(
      SERVER_REQUEST_DURATION,
      {
        "http.route": template,
        "deco.page": decoPage,
        "http.request.method": METHODS.has(method) ? method : "_OTHER",
        status_class: `${Math.floor(code / 100)}xx`,
        cache,
        ...(DEVICES.has(device) ? { device } : {}),
      },
      seconds,
    );
    if (typeof request.path === "string") {
      const path = normalizePath(request.path);
      const ms = seconds * 1000;
      state.sketch.record({
        path,
        template,
        page: decoPage,
        ms,
        status: code,
        hit: cache === "HIT",
      });
      const reason = state.tail.check(decoPage, ms, code, now);
      if (reason !== undefined && typeof telemetry.event === "function") {
        telemetry.event(TAIL_EVENT, {
          "deco.tail.reason": reason,
          "url.path": path,
          "http.route": template,
          "deco.page": decoPage,
          "http.request.method": METHODS.has(method) ? method : "_OTHER",
          "http.response.status_code": code,
          "deco.duration_ms": Math.round(ms),
          cache,
        });
      }
    }
    if (now - state.windowStart >= state.options.flushMs) flushPaths(telemetry);
  } catch {
    // A metric never breaks a request.
  }
}

/** A label value a runtime reading may carry: short strings and numbers only. */
type RuntimeAttributes = Record<string, string | number>;

/**
 * For a binding's process-level readings (8.28; `@decocms/nextjs/instrumentation`
 * sends the Node runtime's event-loop delay and utilization and heap use
 * this way): one gauge reading into the CMS's telemetry, sent with the next
 * metrics batch (the last reading per name and label set). Does nothing when
 * telemetry is off; never throws. The caller keeps the labels bounded.
 */
export function recordGauge(
  name: string,
  value: number,
  attributes: RuntimeAttributes = {},
  unit = "1",
): void {
  try {
    const telemetry = currentTelemetry();
    if (telemetry === undefined || !telemetry.measuring()) return;
    // An older blocks copy's pipeline (the sink is a process global) has no gauges.
    if (typeof telemetry.gauge !== "function") return;
    telemetry.gauge(name, attributes, Number(value), unit);
  } catch {
    // A metric never breaks a server.
  }
}

/**
 * For a binding's process-level durations (8.28; GC pauses as
 * `v8js.gc.duration`): one value, in seconds, into a delta histogram with
 * the request metric's buckets. Does nothing when telemetry is off; never throws.
 */
export function recordDuration(
  name: string,
  seconds: number,
  attributes: RuntimeAttributes = {},
): void {
  try {
    const telemetry = currentTelemetry();
    if (telemetry === undefined || !telemetry.measuring()) return;
    const value = Number(seconds);
    if (!Number.isFinite(value) || value < 0) return;
    telemetry.histogram(name, attributes, value);
  } catch {
    // A metric never breaks a server.
  }
}
