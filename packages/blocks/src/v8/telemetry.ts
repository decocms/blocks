/**
 * Telemetry: OpenTelemetry over OTLP/HTTP (JSON, gzipped), with no SDK. See
 * /next/telemetry and /next/telemetry-internals.
 *
 * - **Where** comes from code only: `createCMS({ telemetry: { endpoint,
 *   headers } })`, else the hosted Deco CMS collector when `createCMS` has a
 *   `privateKey` (sent as a Bearer token), else nowhere. `false` sends nothing.
 *   Nothing is read from the environment.
 * - **How much** comes from content: the `telemetry` section of the CMS
 *   settings (`cms.settings()`, the release's `CMS` block); a rate it doesn't
 *   save is code's `telemetry.defaults`, else the built-in 0.05 and 0. The CMS reads it outside any request, when the
 *   release changes and then at most once a minute.
 * - Metrics are aggregated in memory (delta histograms); failure logs and traces
 *   are sampled. Batches leave in the background (after the response on
 *   Workers, on an unref'd timer elsewhere); a send that fails is retried
 *   once on 429/502/503/504 and otherwise dropped.
 * - Everything is scrubbed before encoding: no query strings, tokens,
 *   cookies or authorization values.
 */
import { hasBackgroundHook, later, runInBackground } from "./background.ts";
import { rate, type SampleRates, TELEMETRY_DEFAULTS } from "./builtins/data.ts";
import { isResolutionError } from "./errors.ts";
import { isBrowserKey } from "./siteKey.ts";
import { scrubText } from "./telemetryText.ts";
import type { CMSError, Telemetry, TelemetryConfig } from "./types.ts";

/** The hosted Deco CMS collector, for `createCMS({ privateKey })`. */
const HOSTED_TELEMETRY_ENDPOINT = "https://otel.decocms.com";

const SINK = Symbol.for("decocms.blocks.telemetry");
const FLUSH_MS = 10_000;
/** Behind a host's background hook, the longest a request is kept alive for an open batch window. */
const HOLD_MS = 2_500;
/** How often a held request checks if it can go, and how old a hold is before a later request takes it over. */
const HOLD_STEP_MS = 500;
/** A batch timer (no background hook) pending longer than this is taken for dead. */
const SCHEDULE_DEADLINE_MS = 2 * FLUSH_MS;
const MINUTE_MS = 60_000;
const MAX_LOGS = 200;
/** Info events (`event()`) kept per batch, apart from the error logs. */
const MAX_EVENTS = 100;
/** An event's string attributes may be longer than a log's (a top-paths table). */
const MAX_EVENT_STRING = 16_000;
const MAX_SPANS = 1_000;
const RETRY_STATUSES = new Set([429, 502, 503, 504]);
/** OpenTelemetry's recommended `http.*.request.duration` buckets, in seconds. */
const BOUNDS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10];

/**
 * Code's sample rates for when content saves none: `telemetry.defaults`, each
 * rate falling back to the built-in one. `telemetry.limits` was removed (it
 * capped content's rates); a config still passing it is a TypeError, so a
 * site can't keep a cap it believes in.
 */
export function telemetryDefaults(config: false | TelemetryConfig | undefined): SampleRates {
  if (config && "limits" in config) {
    throw new TypeError(
      "createCMS: `telemetry.limits` was removed. Rename it to `telemetry.defaults`: " +
        "code now sets the sample rates content doesn't save, and content's win " +
        "(see /next/telemetry#sampling)",
    );
  }
  const defaults = config ? config.defaults : undefined;
  return {
    errorSampleRate: rate(defaults?.errorSampleRate, TELEMETRY_DEFAULTS.errorSampleRate),
    traceSampleRate: rate(defaults?.traceSampleRate, TELEMETRY_DEFAULTS.traceSampleRate),
  };
}

type Attributes = Record<string, string | number | boolean | undefined>;

type Signal = "metrics" | "logs" | "traces";

interface Destination {
  /** The base URL each signal's `/v1/<signal>` is appended to. */
  endpoint: string;
  headers: Record<string, string>;
  site?: string;
  /** `telemetry.resource`: merged over the default resource attributes. */
  resource: Record<string, string>;
  /** Code's sample rates for when content saves none. */
  defaults: SampleRates;
}

interface SpanInput {
  name: string;
  kind: "internal" | "server" | "client";
  traceId: string;
  parentSpanId?: string;
  /** Epoch milliseconds. */
  start: number;
  end: number;
  attributes: Attributes;
  error?: boolean;
}

/** What a client reports: block runs (spans when sampled, failures as error logs) and errors. */
export interface ClientTelemetry {
  block(type: string, start: number, end: number, error?: unknown): void;
  error(error: CMSError): void;
}

interface Histogram {
  name: string;
  attributes: Attributes;
  /** When its last value was measured (epoch ms); all of them are in that minute. */
  last: number;
  count: number;
  sum: number;
  min: number;
  max: number;
  buckets: number[];
}

interface Gauge {
  name: string;
  unit: string;
  attributes: Attributes;
  value: number;
  time: number;
}

/** Gauge series (name × attributes) kept per batch; a gauge past it is dropped. */
const MAX_GAUGES = 200;

interface LogRecord {
  time: number;
  severity: "ERROR" | "WARN" | "INFO";
  message: string;
  attributes: Attributes;
}

/**
 * Where telemetry goes, or `null` for nowhere: `false` is off; a non-empty
 * `endpoint` is that collector, with `headers`; otherwise a `token` is the
 * hosted Deco CMS collector, with the token as a Bearer credential.
 */
export function resolveDestination(
  config: false | TelemetryConfig | undefined,
  site?: string,
  token?: string,
): Destination | null {
  if (config === false) return null;
  // OPEN: no per-signal URLs (v7's OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT): every signal goes to `<endpoint>/v1/<signal>`.
  const defaults = telemetryDefaults(config);
  const resource = { ...config?.resource };
  if (typeof config?.endpoint === "string" && config.endpoint) {
    return { endpoint: config.endpoint, headers: { ...config.headers }, site, resource, defaults };
  }
  // A browser key is no credential: the collector refuses it, so it is never sent as one.
  if (!token || isBrowserKey(token)) return null;
  return {
    endpoint: HOSTED_TELEMETRY_ENDPOINT,
    headers: { authorization: `Bearer ${token}` },
    site,
    resource,
    defaults,
  };
}

/** The CMS handle's method that takes the platform's site token (see `applySiteToken`). */
export const SITE_TOKEN = Symbol.for("decocms.blocks.siteToken");

/**
 * For the bindings: the deploy platform's site token (on Workers, the
 * `DECO_SITE_TOKEN` secret the binding reads from its env) turns on hosted
 * telemetry, as `createCMS({ site, privateKey })` would, only when the site's code
 * set no destination, didn't pass `telemetry: false` and gave a `site`. Reads
 * no environment; anything but a `createCMS` handle is ignored.
 */
export function applySiteToken(cms: object, token: string | undefined): void {
  const apply = (cms as Record<symbol, unknown>)[SITE_TOKEN];
  if (typeof apply === "function") apply.call(cms, token);
}

export class TelemetryPipeline {
  readonly #destination: Destination;
  #settings: Required<Telemetry> = { ...TELEMETRY_DEFAULTS };
  #release: string | undefined;
  #histograms = new Map<string, Histogram>();
  #gauges = new Map<string, Gauge>();
  #logs: LogRecord[] = [];
  #events: LogRecord[] = [];
  #drains = new Set<() => void>();
  #spans: (SpanInput & { spanId: string })[] = [];
  #windowStart = Date.now();
  #scheduled: { at: number } | undefined;
  #sending = new Set<Promise<void>>();

  constructor(destination: Destination) {
    this.#destination = destination;
    this.apply({});
  }

  /** The release being served: its revision labels batches. */
  useRelease(release: { revision: string }): void {
    this.#release = release.revision;
  }

  /**
   * The `telemetry` section to follow (from `cms.settings()`). A rate the
   * section leaves out is the destination's default (code's
   * `telemetry.defaults`, else the built-in one); one it sets wins.
   */
  apply(section: Telemetry): void {
    const { defaults } = this.#destination;
    this.#settings = {
      enabled: typeof section.enabled === "boolean" ? section.enabled : TELEMETRY_DEFAULTS.enabled,
      metrics: typeof section.metrics === "boolean" ? section.metrics : TELEMETRY_DEFAULTS.metrics,
      errorSampleRate: rate(section.errorSampleRate, defaults.errorSampleRate),
      traceSampleRate: rate(section.traceSampleRate, defaults.traceSampleRate),
    };
  }

  /** Whether a histogram recorded now would be kept (telemetry and metrics on). */
  measuring(): boolean {
    return this.#settings.enabled && this.#settings.metrics;
  }

  /** Whether an error recorded now can be kept, independently of metrics. */
  logging(): boolean {
    return this.#settings.enabled && this.#settings.errorSampleRate > 0;
  }

  histogram(name: string, attributes: Attributes, seconds: number): void {
    if (!this.measuring()) return;
    // One point per minute: a batch that spans two, or leaves later, still
    // counts each value in the minute it was measured.
    const now = Date.now();
    const key = `${name}\u0000${Math.floor(now / MINUTE_MS)}\u0000${JSON.stringify(attributes)}`;
    let histogram = this.#histograms.get(key);
    if (histogram === undefined) {
      histogram = {
        name,
        attributes,
        last: now,
        count: 0,
        sum: 0,
        min: Number.POSITIVE_INFINITY,
        max: Number.NEGATIVE_INFINITY,
        buckets: new Array(BOUNDS.length + 1).fill(0),
      };
      this.#histograms.set(key, histogram);
    }
    histogram.last = Math.max(histogram.last, now);
    histogram.count++;
    histogram.sum += seconds;
    histogram.min = Math.min(histogram.min, seconds);
    histogram.max = Math.max(histogram.max, seconds);
    const bucket = BOUNDS.findIndex((bound) => seconds <= bound);
    histogram.buckets[bucket === -1 ? BOUNDS.length : bucket]++;
    this.#schedule();
  }

  /**
   * One gauge reading (8.28): the batch keeps the last value per name and
   * label set (at most 200 series) and sends it as an OTLP gauge point. For
   * process-level readings a binding takes on its own schedule (the Node
   * runtime's event loop and heap), never per request.
   */
  gauge(name: string, attributes: Attributes, value: number, unit = "1"): void {
    if (!this.measuring() || !Number.isFinite(value)) return;
    const key = `${name}\u0000${JSON.stringify(attributes)}`;
    if (!this.#gauges.has(key) && this.#gauges.size >= MAX_GAUGES) return;
    this.#gauges.set(key, { name, unit, attributes, value, time: Date.now() });
    this.#schedule();
  }

  /** An error log, kept at the error sample rate. */
  error(message: string, attributes: Attributes): void {
    this.#recordLog("ERROR", message, attributes);
  }

  /** A warning log, kept at the same sample rate as errors. */
  warn(message: string, attributes: Attributes): void {
    this.#recordLog("WARN", message, attributes);
  }

  #recordLog(severity: LogRecord["severity"], message: string, attributes: Attributes): void {
    if (!this.#settings.enabled || Math.random() >= this.#settings.errorSampleRate) return;
    if (this.#logs.length >= MAX_LOGS) {
      const warningIndex =
        severity === "ERROR" ? this.#logs.findIndex((log) => log.severity === "WARN") : -1;
      if (warningIndex === -1) {
        // Dropping a new log must still arrange delivery of the retained batch.
        this.#schedule();
        return;
      }
      this.#logs.splice(warningIndex, 1);
    }
    this.#logs.push({ time: Date.now(), severity, message, attributes });
    this.#schedule();
  }

  /**
   * An info event (an OTLP log record, severity INFO, `event.name` set),
   * kept whenever metrics are (`measuring()`), not sampled like errors: the
   * caller bounds how many it sends. String attributes may be up to 16 kB
   * (still scrubbed).
   */
  event(name: string, attributes: Attributes): void {
    if (!this.measuring() || this.#events.length >= MAX_EVENTS) return;
    this.#events.push({
      time: Date.now(),
      severity: "INFO",
      message: name,
      attributes: { "event.name": name, ...attributes },
    });
    this.#schedule();
  }

  /**
   * Runs `drain` at the start of every explicit flush (`flushTelemetry`,
   * before a serverless host freezes), so a caller holding aggregated
   * state (the top-paths sketch) can hand it over first. Returns the
   * unregister function.
   */
  onDrain(drain: () => void): () => void {
    this.#drains.add(drain);
    return () => this.#drains.delete(drain);
  }

  /** Whether to trace one request (or one upstream call), at the trace sample rate. */
  sampleTrace(): boolean {
    return this.#settings.enabled && Math.random() < this.#settings.traceSampleRate;
  }

  span(span: SpanInput): void {
    if (!this.#settings.enabled || this.#spans.length >= MAX_SPANS) return;
    this.#spans.push({ ...span, spanId: randomHex(8) });
    this.#schedule();
  }

  /**
   * The hooks one client reports through. The trace decision is made once per
   * client, on its first block, after its release is loaded, so the first
   * client of a release already uses that release's `telemetry` section.
   */
  forClient(): ClientTelemetry {
    let decided = false;
    let traceId: string | undefined;
    return {
      block: (type, start, end, error) => {
        if (!decided) {
          decided = true;
          traceId = this.sampleTrace() ? newTraceId() : undefined;
        }
        if (traceId !== undefined) {
          this.span({
            name: type,
            kind: "internal",
            traceId,
            start,
            end,
            attributes: { "deco.block.type": type },
            error: error !== undefined,
          });
        }
        // A ResolutionError was already reported where it started.
        if (error !== undefined && !isResolutionError(error)) {
          this.error(`block "${type}" failed: ${describe(error)}`, {
            "error.code": "BLOCK_FAILED",
            "deco.block.type": type,
          });
        }
      },
      error: (error) => {
        // Block failures arrive through block(); a missing name is ordinary.
        if (error.code === "NOT_FOUND" || error.code === "BLOCK_FAILED") return;
        // A loader's message can quote a draft pointer (and its token): never send it.
        const message = error.code === "LOADER_FAILED" ? "content loader failed" : error.message;
        this.error(message, { "error.code": error.code, "deco.path": error.path.join(".") });
      },
    };
  }

  /** Sends what's been collected since the last batch. Never throws. */
  async flush(options: { signal?: AbortSignal; waitForPending?: boolean } = {}): Promise<void> {
    // Explicit serverless drains also wait for batches already detached by a
    // background flush. Ordinary scheduled batches remain independent.
    const pending = options.waitForPending ? [...this.#sending] : [];
    if (options.waitForPending) {
      for (const drain of this.#drains) {
        try {
          drain();
        } catch {
          // A drain never stops the flush.
        }
      }
    }
    const now = Date.now();
    const start = this.#windowStart;
    this.#windowStart = now;
    const histograms = [...this.#histograms.values()];
    const logs = [...this.#logs, ...this.#events];
    const spans = this.#spans;
    const gauges = [...this.#gauges.values()];
    this.#histograms = new Map();
    this.#gauges = new Map();
    this.#logs = [];
    this.#events = [];
    this.#spans = [];
    const encode = encodeAttributes;
    const resource = { attributes: encode(this.#resource()) };
    const scope = { name: "@decocms/blocks" };
    const sends: Promise<void>[] = [];
    if (histograms.length > 0 || gauges.length > 0) {
      const byName = new Map<string, Histogram[]>();
      for (const h of histograms) byName.set(h.name, [...(byName.get(h.name) ?? []), h]);
      const gaugesByName = new Map<string, Gauge[]>();
      for (const g of gauges) gaugesByName.set(g.name, [...(gaugesByName.get(g.name) ?? []), g]);
      sends.push(
        this.#send(
          "metrics",
          {
            resourceMetrics: [
              {
                resource,
                scopeMetrics: [
                  {
                    scope,
                    metrics: [
                      ...[...byName].map(([name, points]) => ({
                        name,
                        unit: "s",
                        histogram: {
                          aggregationTemporality: 1, // DELTA
                          dataPoints: points.map((h) => ({
                            attributes: encode(h.attributes),
                            startTimeUnixNano: nanos(
                              Math.max(start, Math.floor(h.last / MINUTE_MS) * MINUTE_MS),
                            ),
                            timeUnixNano: nanos(h.last),
                            count: String(h.count),
                            sum: h.sum,
                            min: h.min,
                            max: h.max,
                            bucketCounts: h.buckets.map(String),
                            explicitBounds: BOUNDS,
                          })),
                        },
                      })),
                      ...[...gaugesByName].map(([name, points]) => ({
                        name,
                        unit: points[0]?.unit ?? "1",
                        gauge: {
                          dataPoints: points.map((g) => ({
                            attributes: encode(g.attributes),
                            timeUnixNano: nanos(g.time),
                            asDouble: g.value,
                          })),
                        },
                      })),
                    ],
                  },
                ],
              },
            ],
          },
          options.signal,
        ),
      );
    }
    if (logs.length > 0) {
      sends.push(
        this.#send(
          "logs",
          {
            resourceLogs: [
              {
                resource,
                scopeLogs: [
                  {
                    scope,
                    logRecords: logs.map((log) => ({
                      timeUnixNano: nanos(log.time),
                      severityNumber: SEVERITY[log.severity],
                      severityText: log.severity,
                      body: { stringValue: scrubText(log.message) },
                      attributes: encode(
                        log.attributes,
                        log.severity === "INFO" ? MAX_EVENT_STRING : undefined,
                      ),
                    })),
                  },
                ],
              },
            ],
          },
          options.signal,
        ),
      );
    }
    if (spans.length > 0) {
      const kinds = { internal: 1, server: 2, client: 3 };
      sends.push(
        this.#send(
          "traces",
          {
            resourceSpans: [
              {
                resource,
                scopeSpans: [
                  {
                    scope,
                    spans: spans.map((span) => ({
                      traceId: span.traceId,
                      spanId: span.spanId,
                      ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
                      name: span.name,
                      kind: kinds[span.kind],
                      startTimeUnixNano: nanos(span.start),
                      endTimeUnixNano: nanos(span.end),
                      attributes: encode(span.attributes),
                      status: { code: span.error ? 2 : 0 },
                    })),
                  },
                ],
              },
            ],
          },
          options.signal,
        ),
      );
    }
    for (const send of sends) {
      this.#sending.add(send);
      void send.then(
        () => this.#sending.delete(send),
        () => this.#sending.delete(send),
      );
    }
    await Promise.all([...pending, ...sends]);
  }

  #schedule(): void {
    const now = Date.now();
    const age = this.#scheduled === undefined ? undefined : now - this.#scheduled.at;
    const mine = { at: now };
    if (!hasBackgroundHook()) {
      if (age !== undefined && age < SCHEDULE_DEADLINE_MS) return;
      this.#scheduled = mine;
      later(FLUSH_MS, () => {
        if (this.#scheduled === mine) this.#scheduled = undefined;
        void this.flush();
      });
      return;
    }
    // On Workers no timer outlives its request, so data nobody holds is lost
    // if no measurement follows. A background task that waits keeps its
    // request alive (wall time, the request span), so each one waits briefly
    // and hands over: the first measurement HOLD_STEP_MS later takes the hold
    // and the earlier request goes, without a send. The batch leaves when no
    // measurement took over for HOLD_MS, or when its window closes. So a busy
    // isolate sends once per window, a burst before a silence is sent whole,
    // and no request is kept longer than HOLD_MS. (`age` is negative after a
    // clock set back.)
    //
    // Known limits:
    // - A hold whose request died is taken over the same way, so if nothing is
    //   measured from HOLD_STEP_MS after it began, its batch waits for the next
    //   measurement, and is lost if the isolate is evicted first.
    // - The hold is in Cloudflare's root span and `wall_time_ms`, median
    //   included. For latency read `http.server.request.duration` or
    //   `cloudflare.response.time_to_first_byte_ms`: neither includes it.
    if (age !== undefined && age >= 0 && age < HOLD_STEP_MS) return;
    this.#scheduled = mine;
    const closed = () => Date.now() - this.#windowStart >= FLUSH_MS;
    // Data already held in a closed window leaves now. With none held, one
    // step lets the rest of this request, or of a burst, share the batch.
    const held = age !== undefined;
    runInBackground(async () => {
      for (let waited = 0; waited < HOLD_MS; waited += HOLD_STEP_MS) {
        if (closed() && (held || Date.now() - now >= HOLD_STEP_MS)) break;
        await new Promise<void>((resolve) => later(HOLD_STEP_MS, resolve));
        if (this.#scheduled !== mine) return; // a later request holds the batch now
      }
      // Measurements during the send must be able to schedule their own batch.
      if (this.#scheduled === mine) this.#scheduled = undefined;
      await this.flush();
    });
  }

  #resource(): Attributes {
    const site = this.#destination.site;
    return {
      "service.name": site || "decocms-site",
      "service.version": "unknown",
      // OPEN: the environment name defaults to "production"; `telemetry.resource` overrides it.
      "deployment.environment.name": "production",
      ...(site ? { "deco.site": site } : {}),
      ...(this.#release ? { "deco.release": this.#release } : {}),
      // `telemetry.resource` wins: service.version=<commit>, deployment.environment.name=preview, …
      ...this.#destination.resource,
    };
  }

  async #send(signal: Signal, payload: unknown, abortSignal?: AbortSignal): Promise<void> {
    const url = `${this.#destination.endpoint.replace(/\/+$/, "")}/v1/${signal}`;
    const { body, gzipped } = await gzip(JSON.stringify(payload));
    const headers: Record<string, string> = {
      ...this.#destination.headers,
      "content-type": "application/json",
    };
    if (gzipped) headers["content-encoding"] = "gzip";
    for (let attempt = 0; ; attempt++) {
      if (abortSignal?.aborted) return;
      let response: Response;
      try {
        response = await fetch(url, {
          method: "POST",
          headers,
          body,
          ...(abortSignal === undefined ? {} : { signal: abortSignal }),
        });
      } catch {
        return; // a collector that's down loses this batch
      }
      void response.body?.cancel().catch(() => {});
      if (response.ok || !RETRY_STATUSES.has(response.status) || attempt >= 1) return;
      await new Promise((resolve) => later(1_000, () => resolve(undefined)));
    }
  }
}

// ---------------------------------------------------------------------------
// The process's active pipeline, which the instrumented fetch reports to
// ---------------------------------------------------------------------------

/** The pipeline the instrumented fetch reports to: the latest CMS created with telemetry. */
export function currentTelemetry(): TelemetryPipeline | undefined {
  return (globalThis as Record<symbol, TelemetryPipeline | undefined>)[SINK];
}

export function setCurrentTelemetry(pipeline: TelemetryPipeline | undefined): void {
  (globalThis as Record<symbol, TelemetryPipeline | undefined>)[SINK] = pipeline;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function newTraceId(): string {
  return randomHex(16);
}

export function describe(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  try {
    return String(error);
  } catch {
    return "unknown error";
  }
}

function randomHex(bytes: number): string {
  const values = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(values, (b) => b.toString(16).padStart(2, "0")).join("");
}

const SEVERITY = { ERROR: 17, WARN: 13, INFO: 9 } as const;

function encodeAttributes(attributes: Attributes, maxString?: number) {
  return Object.entries(attributes)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => ({
      key,
      value:
        typeof value === "string"
          ? { stringValue: scrubText(value, maxString) }
          : typeof value === "boolean"
            ? { boolValue: value }
            : Number.isInteger(value)
              ? { intValue: String(value) }
              : { doubleValue: value },
    }));
}

function nanos(ms: number): string {
  return `${Math.round(ms)}000000`;
}

async function gzip(text: string): Promise<{ body: BodyInit; gzipped: boolean }> {
  if (typeof CompressionStream !== "function") return { body: text, gzipped: false };
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return { body: new Uint8Array(await new Response(stream).arrayBuffer()), gzipped: true };
}
