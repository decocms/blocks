// @vitest-environment node
import { RuntimeNodeInstrumentation } from "@opentelemetry/instrumentation-runtime-node";
import { afterEach, describe, expect, it } from "vitest";
import { type RuntimeSink, runtimeMeterProvider, startRuntimeMetrics } from "./runtime.ts";

interface Reading {
  kind: "gauge" | "duration";
  name: string;
  value: number;
  attributes: Record<string, string | number>;
  unit?: string;
}

function fakeSink(): { sink: RuntimeSink; readings: Reading[] } {
  const readings: Reading[] = [];
  return {
    readings,
    sink: {
      gauge: (name, value, attributes, unit) =>
        readings.push({ kind: "gauge", name, value, attributes, unit }),
      duration: (name, value, attributes) =>
        readings.push({ kind: "duration", name, value, attributes }),
    },
  };
}

const busy = (ms: number) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // block the loop
  }
};

let instrumentation: RuntimeNodeInstrumentation | undefined;
afterEach(() => {
  instrumentation?.disable();
  instrumentation = undefined;
});

describe("runtimeMeterProvider", () => {
  it("forwards only the kept gauges, with bounded labels and the instance id", async () => {
    const { sink, readings } = fakeSink();
    const provider = runtimeMeterProvider(sink, "inst-1");
    instrumentation = new RuntimeNodeInstrumentation({ monitoringPrecision: 10 });
    instrumentation.setMeterProvider(provider as never);
    instrumentation.enable();
    // Give the delay histogram samples, with one long block.
    for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 15));
    busy(60);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await provider.collect();

    const names = new Set(readings.map((r) => r.name));
    for (const name of [
      "nodejs.eventloop.delay.p99",
      "nodejs.eventloop.delay.max",
      "nodejs.eventloop.utilization",
      "v8js.memory.heap.used",
      "v8js.memory.heap.limit",
    ]) {
      expect(names).toContain(name);
    }
    for (const dropped of [
      "nodejs.eventloop.delay.mean",
      "nodejs.eventloop.delay.stddev",
      "nodejs.eventloop.time",
      "v8js.memory.heap.space.size",
      "v8js.memory.heap.space.available_size",
      "v8js.memory.heap.space.physical_size",
      "v8js.resource.active",
    ]) {
      expect(names).not.toContain(dropped);
    }
    for (const reading of readings) {
      expect(reading.attributes["service.instance.id"]).toBe("inst-1");
      for (const key of Object.keys(reading.attributes)) {
        expect(["service.instance.id", "v8js.heap.space.name", "v8js.gc.type"]).toContain(key);
      }
    }
    const max = readings.find((r) => r.name === "nodejs.eventloop.delay.max");
    expect(max?.unit).toBe("s");
    expect(max?.value).toBeGreaterThan(0.03);
    const used = readings.filter((r) => r.name === "v8js.memory.heap.used");
    expect(used.length).toBeGreaterThan(1);
    expect(used.every((r) => typeof r.attributes["v8js.heap.space.name"] === "string")).toBe(true);
    const limit = readings.find((r) => r.name === "v8js.memory.heap.limit");
    expect(limit?.unit).toBe("By");
    expect(limit?.attributes).toEqual({ "service.instance.id": "inst-1" });
    const total = used.reduce((sum, r) => sum + r.value, 0);
    expect(total).toBeLessThan(limit?.value ?? 0);
    const elu = readings.find((r) => r.name === "nodejs.eventloop.utilization");
    expect(elu?.value).toBeGreaterThanOrEqual(0);
    expect(elu?.value).toBeLessThanOrEqual(1);
  });

  it("passes GC pauses through as durations labelled by GC type", () => {
    const { sink, readings } = fakeSink();
    const meter = runtimeMeterProvider(sink, "i").getMeter();
    meter.createHistogram("v8js.gc.duration").record(0.004, { "v8js.gc.type": "minor", x: "y" });
    meter.createHistogram("other.histogram").record(1);
    expect(readings).toEqual([
      {
        kind: "duration",
        name: "v8js.gc.duration",
        value: 0.004,
        attributes: { "service.instance.id": "i", "v8js.gc.type": "minor" },
      },
    ]);
  });

  it("survives a callback that throws", async () => {
    const { sink, readings } = fakeSink();
    const provider = runtimeMeterProvider(sink, "i");
    const meter = provider.getMeter();
    meter.createObservableGauge("nodejs.eventloop.utilization").addCallback(() => {
      throw new Error("boom");
    });
    await expect(provider.collect()).resolves.toBeUndefined();
    expect(readings.map((r) => r.name)).toEqual(["v8js.memory.heap.limit"]);
  });
});

describe("startRuntimeMetrics", () => {
  it("reads on its interval, once per process, and stops", async () => {
    const { sink, readings } = fakeSink();
    const stop = await startRuntimeMetrics({ sink, intervalMs: 20 });
    const again = await startRuntimeMetrics({ sink, intervalMs: 20 });
    again(); // the second call started nothing
    await new Promise((resolve) => setTimeout(resolve, 70));
    stop();
    const limits = readings.filter((r) => r.name === "v8js.memory.heap.limit").length;
    expect(limits).toBeGreaterThanOrEqual(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readings.filter((r) => r.name === "v8js.memory.heap.limit").length).toBe(limits);
  });
});
