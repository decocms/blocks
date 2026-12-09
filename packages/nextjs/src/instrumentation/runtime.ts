/**
 * Node-only runtime health for `@decocms/nextjs/instrumentation` (8.28):
 * OpenTelemetry's `@opentelemetry/instrumentation-runtime-node`, read once a
 * minute into the CMS's own telemetry (`recordGauge`/`recordDuration` of
 * `@decocms/blocks/metrics`), so it leaves with the request metric, through
 * the same OTLP exporter, to the same collector. There is no OpenTelemetry
 * SDK: `runtimeMeterProvider()` is the small part of the Meter API the
 * instrumentation calls, and keeps only the readings below.
 *
 * Kept (every other instrument the instrumentation makes is dropped):
 * - `nodejs.eventloop.delay.{min,max,p50,p90,p99}` (s): the minute's
 *   event-loop delay (the instrumentation resets its histogram each read);
 * - `nodejs.eventloop.utilization` (0–1): the minute's utilization;
 * - `v8js.memory.heap.used` (By), one point per V8 heap space
 *   (`v8js.heap.space.name`, ~10 values);
 * - `v8js.memory.heap.limit` (By): the process's heap limit
 *   (`v8.getHeapStatistics().heap_size_limit`, what an OOM is measured
 *   against), no space label: the instrumentation doesn't send it;
 * - `v8js.gc.duration` (s, histogram, `v8js.gc.type`: major, minor,
 *   incremental, weakcb).
 *
 * Every reading carries `service.instance.id`, one random id per process, so
 * a reader can sum heap spaces per process before taking the worst one.
 *
 * This module imports `node:*` and is loaded only on the Node.js runtime
 * (`register()` imports it behind `process.env.NEXT_RUNTIME === "nodejs"`):
 * never on the Edge runtime, never in a Cloudflare Worker.
 */
import { randomUUID } from "node:crypto";
import { getHeapStatistics } from "node:v8";
import * as metrics from "@decocms/blocks/metrics";

/** How often the gauges are read: the delay and utilization cover this window. */
export const RUNTIME_INTERVAL_MS = 60_000;
/** `monitorEventLoopDelay`'s resolution, in ms (the instrumentation's default). */
const MONITORING_PRECISION_MS = 10;

/** The gauges forwarded, by name, with their unit. */
const GAUGES: Record<string, string> = {
  "nodejs.eventloop.delay.min": "s",
  "nodejs.eventloop.delay.max": "s",
  "nodejs.eventloop.delay.p50": "s",
  "nodejs.eventloop.delay.p90": "s",
  "nodejs.eventloop.delay.p99": "s",
  "nodejs.eventloop.utilization": "1",
  "v8js.memory.heap.used": "By",
};
const HISTOGRAMS = new Set(["v8js.gc.duration"]);
/** The only labels a reading may keep, besides the instance id (all bounded). */
const LABELS = new Set(["v8js.heap.space.name", "v8js.gc.type"]);
const HEAP_LIMIT = "v8js.memory.heap.limit";
const INSTANCE = "service.instance.id";

type Labels = Record<string, string | number>;
type Observe = (value: number, attributes?: Record<string, unknown>) => void;
interface Observable {
  readonly name: string;
  readonly callbacks: Set<(result: { observe: Observe }) => unknown>;
  addCallback(callback: (result: { observe: Observe }) => unknown): void;
  removeCallback(callback: (result: { observe: Observe }) => unknown): void;
}
type BatchCallback = (result: {
  observe(instrument: Observable, value: number, attributes?: Record<string, unknown>): void;
}) => unknown;

/** Where readings go: `@decocms/blocks/metrics` by default, a fake in tests. */
export interface RuntimeSink {
  gauge(name: string, value: number, attributes: Labels, unit: string): void;
  duration(name: string, seconds: number, attributes: Labels): void;
}

const blocksSink: RuntimeSink = {
  // Optional: an older blocks in the app (peer ^8.21) has neither, and records nothing.
  gauge: (name, value, attributes, unit) => metrics.recordGauge?.(name, value, attributes, unit),
  duration: (name, seconds, attributes) => metrics.recordDuration?.(name, seconds, attributes),
};

function labels(instance: string, attributes: Record<string, unknown> | undefined): Labels {
  const out: Labels = { [INSTANCE]: instance };
  for (const key in attributes) {
    const value = attributes[key];
    if (LABELS.has(key) && (typeof value === "string" || typeof value === "number")) {
      out[key] = typeof value === "string" ? value.slice(0, 64) : value;
    }
  }
  return out;
}

/**
 * The part of OpenTelemetry's `MeterProvider` the runtime instrumentation
 * uses, with `collect()` to run its callbacks: one reading per kept gauge
 * into `sink`, its GC histogram straight through. Exported for tests.
 */
export function runtimeMeterProvider(sink: RuntimeSink, instance: string) {
  const observables = new Set<Observable>();
  const batches = new Set<BatchCallback>();
  const noop = { add() {}, record() {}, addCallback() {}, removeCallback() {} };

  const observable = (name: string): Observable => {
    const callbacks = new Set<(result: { observe: Observe }) => unknown>();
    const instrument: Observable = {
      name,
      callbacks,
      addCallback: (callback) => void callbacks.add(callback),
      removeCallback: (callback) => void callbacks.delete(callback),
    };
    observables.add(instrument);
    return instrument;
  };
  const emit = (name: string, value: number, attributes?: Record<string, unknown>) => {
    const unit = GAUGES[name];
    if (unit !== undefined && Number.isFinite(value)) {
      sink.gauge(name, value, labels(instance, attributes), unit);
    }
  };

  const meter = {
    createObservableGauge: (name: string) => observable(name),
    // Counters and up-down counters are never forwarded; their callbacks still run in a batch.
    createObservableCounter: (name: string) => observable(name),
    createObservableUpDownCounter: (name: string) => observable(name),
    createHistogram: (name: string) =>
      HISTOGRAMS.has(name)
        ? {
            record(value: number, attributes?: Record<string, unknown>) {
              sink.duration(name, value, labels(instance, attributes));
            },
          }
        : noop,
    createCounter: () => noop,
    createUpDownCounter: () => noop,
    createGauge: () => noop,
    addBatchObservableCallback: (callback: BatchCallback) => void batches.add(callback),
    removeBatchObservableCallback: (callback: BatchCallback) => void batches.delete(callback),
  };

  return {
    getMeter: () => meter,
    /** Runs every callback once and forwards the kept readings. Never rejects. */
    async collect(): Promise<void> {
      const runs: unknown[] = [];
      for (const instrument of observables) {
        for (const callback of instrument.callbacks) {
          runs.push(
            safely(() =>
              callback({
                observe: (value, attributes) => emit(instrument.name, value, attributes),
              }),
            ),
          );
        }
      }
      for (const callback of batches) {
        runs.push(
          safely(() =>
            callback({
              observe: (instrument, value, attributes) => emit(instrument.name, value, attributes),
            }),
          ),
        );
      }
      await Promise.allSettled(runs);
      try {
        sink.gauge(HEAP_LIMIT, getHeapStatistics().heap_size_limit, { [INSTANCE]: instance }, "By");
      } catch {
        // A reading never breaks a server.
      }
    },
  };
}

function safely(fn: () => unknown): Promise<unknown> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

const STARTED = Symbol.for("decocms.nextjs.runtimeMetrics");

/**
 * Starts the runtime instrumentation and reads it every minute, on an
 * unref'd timer, once per process. Resolves to a stop function (a no-op when
 * it was already running or couldn't start: no `@opentelemetry/api` in the
 * app, or an unsupported runtime). Never throws.
 */
export async function startRuntimeMetrics(
  options: { sink?: RuntimeSink; intervalMs?: number } = {},
): Promise<() => void> {
  const global = globalThis as Record<PropertyKey, unknown>;
  if (global[STARTED] === true) return () => {};
  try {
    const { RuntimeNodeInstrumentation } = await import(
      "@opentelemetry/instrumentation-runtime-node"
    );
    global[STARTED] = true;
    const provider = runtimeMeterProvider(options.sink ?? blocksSink, randomUUID());
    const instrumentation = new RuntimeNodeInstrumentation({
      monitoringPrecision: MONITORING_PRECISION_MS,
    });
    // The provider is the whole interface the instrumentation uses.
    instrumentation.setMeterProvider(
      provider as unknown as Parameters<typeof instrumentation.setMeterProvider>[0],
    );
    instrumentation.enable();
    const timer = setInterval(
      () => void provider.collect(),
      options.intervalMs ?? RUNTIME_INTERVAL_MS,
    );
    timer.unref?.();
    return () => {
      clearInterval(timer);
      instrumentation.disable();
      delete global[STARTED];
    };
  } catch {
    return () => {};
  }
}
