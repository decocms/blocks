// @vitest-environment node
/**
 * `recordServerRequest` (`@decocms/blocks/metrics`): `http.server.request.duration` as it leaves for
 * the collector (name, unit, buckets, labels), its normalized labels, the
 * route function (called only while telemetry measures), and that it costs
 * nothing and never rejects with telemetry off.
 */
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetForTests } from "./cms";
import { flushTelemetry } from "./errorReporting";
import { matchRoute } from "./matchRoute";
import { configureRequestPaths, onPageMatched, recordServerRequest } from "./metrics";
import { resolveDestination, setCurrentTelemetry, TelemetryPipeline } from "./telemetry";

const ENDPOINT = "https://otel.example.com";
const OTEL_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10];

let bodies: any[];
let pipeline: TelemetryPipeline;

beforeEach(() => {
  resetForTests();
  bodies = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const raw = Buffer.from(init.body as Uint8Array);
      const text =
        init.headers && (init.headers as Record<string, string>)["content-encoding"]
          ? gunzipSync(raw).toString()
          : raw.toString();
      bodies.push(JSON.parse(text));
      return new Response("{}");
    }),
  );
  pipeline = new TelemetryPipeline(
    resolveDestination({ endpoint: ENDPOINT }, "acme") as NonNullable<
      ReturnType<typeof resolveDestination>
    >,
  );
  setCurrentTelemetry(pipeline);
});
afterEach(() => {
  configureRequestPaths();
  onPageMatched(undefined);
  setCurrentTelemetry(undefined);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The data points of `http.server.request.duration` in what was sent. */
async function sentPoints() {
  await pipeline.flush();
  const metrics = bodies.flatMap((b) => b.resourceMetrics[0].scopeMetrics[0].metrics);
  const metric = metrics.find((m: any) => m.name === "http.server.request.duration");
  return {
    metric,
    points: (metric?.histogram.dataPoints ?? []).map((p: any) => ({
      ...p,
      labels: Object.fromEntries(
        p.attributes.map((a: any) => [a.key, a.value.stringValue ?? a.value.intValue]),
      ),
    })),
  };
}

describe("recordServerRequest", () => {
  it("sends http.server.request.duration in seconds, with OpenTelemetry's buckets and the five labels", async () => {
    await recordServerRequest({
      route: "/:slug/p",
      method: "GET",
      status: 200,
      cache: "HIT",
      device: "mobile",
      seconds: 0.042,
    });
    const { metric, points } = await sentPoints();
    expect(metric.unit).toBe("s");
    expect(points).toHaveLength(1);
    expect(points[0].labels).toEqual({
      "http.route": "/:slug/p",
      "deco.page": "route:/:slug/p",
      "http.request.method": "GET",
      status_class: "2xx",
      cache: "HIT",
      device: "mobile",
    });
    expect(points[0].explicitBounds).toEqual(OTEL_BUCKETS);
    expect(points[0].count).toBe("1");
    expect(points[0].sum).toBeCloseTo(0.042);
  });

  it("aggregates identical requests into one point", async () => {
    for (let i = 0; i < 3; i++) {
      await recordServerRequest({
        route: "/",
        method: "GET",
        status: 200,
        cache: "MISS",
        seconds: 0.1,
      });
    }
    const { points } = await sentPoints();
    expect(points).toHaveLength(1);
    expect(points[0].count).toBe("3");
  });

  it("normalizes every label to a short list of values", async () => {
    await recordServerRequest({
      route: undefined,
      method: "PROPFIND",
      status: 404,
      cache: "STALE" as "HIT",
      device: "smart-fridge" as "mobile",
      seconds: 0.01,
    });
    await recordServerRequest({
      route: "",
      method: "post",
      status: 0,
      cache: "DRAFT",
      seconds: 0.01,
    });
    await recordServerRequest({
      route: "/a",
      method: "GET",
      status: 302,
      cache: "BYPASS",
      seconds: 1,
    });
    const { points } = await sentPoints();
    expect(points.map((p: any) => p.labels)).toEqual([
      {
        "http.route": "unmatched",
        "deco.page": "route:unmatched",
        "http.request.method": "_OTHER",
        status_class: "4xx",
        cache: "BYPASS",
      },
      {
        "http.route": "unmatched",
        "deco.page": "route:unmatched",
        "http.request.method": "POST",
        status_class: "5xx",
        cache: "DRAFT",
      },
      {
        "http.route": "/a",
        "deco.page": "route:/a",
        "http.request.method": "GET",
        status_class: "3xx",
        cache: "BYPASS",
      },
    ]);
  });

  it("drops a duration that isn't a non-negative number", async () => {
    await recordServerRequest({
      route: "/",
      method: "GET",
      status: 200,
      cache: "MISS",
      seconds: Number.NaN,
    });
    await recordServerRequest({
      route: "/",
      method: "GET",
      status: 200,
      cache: "MISS",
      seconds: -1,
    });
    expect((await sentPoints()).points).toEqual([]);
  });

  it("records nothing, and never calls the route function, when content turns metrics off", async () => {
    pipeline.apply({ metrics: false });
    const route = vi.fn(() => "/");
    await recordServerRequest({ route, method: "GET", status: 200, cache: "MISS", seconds: 0.1 });
    expect(route).not.toHaveBeenCalled();
    expect((await sentPoints()).points).toEqual([]);
  });
});

describe("the route", () => {
  it("a function is called once and awaited; its template is the label", async () => {
    const sync = vi.fn(() => "/:slug/p");
    await recordServerRequest({
      route: sync,
      method: "GET",
      status: 200,
      cache: "MISS",
      seconds: 0.1,
    });
    await recordServerRequest({
      route: async () => "/search",
      method: "GET",
      status: 200,
      cache: "MISS",
      seconds: 0.1,
    });
    expect(sync).toHaveBeenCalledTimes(1);
    const { points } = await sentPoints();
    expect(points.map((p: any) => p.labels["http.route"])).toEqual(["/:slug/p", "/search"]);
  });

  it("a function that returns nothing, throws or rejects still counts the request, as unmatched", async () => {
    const base = { method: "GET", status: 200, cache: "MISS", seconds: 0.1 } as const;
    await recordServerRequest({ ...base, route: () => undefined });
    await expect(
      recordServerRequest({
        ...base,
        route: () => {
          throw new Error("no page");
        },
      }),
    ).resolves.toBeUndefined();
    await expect(
      recordServerRequest({ ...base, route: () => Promise.reject(new Error("no release")) }),
    ).resolves.toBeUndefined();
    const { points } = await sentPoints();
    expect(points).toHaveLength(1);
    expect(points[0].labels["http.route"]).toBe("unmatched");
    expect(points[0].count).toBe("3");
  });

  it("is cut to 200 characters", async () => {
    await recordServerRequest({
      route: `/${"a".repeat(300)}`,
      method: "GET",
      status: 200,
      cache: "MISS",
      seconds: 0.1,
    });
    expect((await sentPoints()).points[0].labels["http.route"]).toHaveLength(200);
  });
});

describe("telemetry off", () => {
  it("with no pipeline (no token, no endpoint) it resolves without calling the route function", async () => {
    setCurrentTelemetry(undefined);
    const route = vi.fn(() => "/");
    await expect(
      recordServerRequest({ route, method: "GET", status: 200, cache: "MISS", seconds: 0.1 }),
    ).resolves.toBeUndefined();
    expect(route).not.toHaveBeenCalled();
  });

  it("a pipeline that throws never reaches the request", async () => {
    setCurrentTelemetry({
      measuring: () => true,
      histogram: () => {
        throw new Error("boom");
      },
    } as unknown as TelemetryPipeline);
    await expect(
      recordServerRequest({ route: "/", method: "GET", status: 200, cache: "MISS", seconds: 0.1 }),
    ).resolves.toBeUndefined();
  });
});

/** The INFO events (`event.name`) in what was sent, attributes flattened. */
async function sentEvents(flush = () => pipeline.flush()) {
  await flush();
  return bodies
    .filter((b) => b.resourceLogs)
    .flatMap((b) => b.resourceLogs[0].scopeLogs[0].logRecords)
    .filter((r: any) => r.severityText === "INFO")
    .map((r: any) =>
      Object.fromEntries(
        r.attributes.map((a: any) => [
          a.key,
          a.value.stringValue ??
            Number(a.value.intValue ?? a.value.doubleValue) ??
            a.value.boolValue,
        ]),
      ),
    );
}

const pdp = (i: number, extra: Partial<Parameters<typeof recordServerRequest>[0]> = {}) =>
  recordServerRequest({
    route: "/[slug]/p",
    page: "pages-pdp",
    path: `/produto-${i}-sabonete/p?skuId=${i}&utm_source=x`,
    method: "GET",
    status: 200,
    cache: "MISS",
    seconds: 0.05,
    ...extra,
  });

describe("deco.page and request paths", () => {
  it("deco.page is the CMS page when one rendered, else route:<template>", async () => {
    await pdp(1);
    await recordServerRequest({
      route: "/api/cart",
      method: "POST",
      status: 200,
      cache: "BYPASS",
      seconds: 0.01,
    });
    const { points } = await sentPoints();
    expect(points.map((p: any) => p.labels["deco.page"])).toEqual(["pages-pdp", "route:/api/cart"]);
    expect(points.map((p: any) => p.labels["http.route"])).toEqual(["/[slug]/p", "/api/cart"]);
  });

  it("10k distinct product URLs stay one series; the top-paths table holds at most K + 1 rows", async () => {
    for (let i = 0; i < 10_000; i++) await pdp(i);
    const { points } = await sentPoints();
    expect(points).toHaveLength(1);
    expect(points[0].count).toBe("10000");
    const [top] = await sentEvents(flushTelemetry);
    expect(top["event.name"]).toBe("deco.paths.top");
    const rows = JSON.parse(top["deco.paths"]);
    expect(rows.length).toBeLessThanOrEqual(51);
    expect(top["deco.paths.k"]).toBe(50);
    // [path, template, page, count, over, sumMs, p95Ms, 5xx, hits]; no query ever.
    expect(rows.every((r: any[]) => !String(r[0]).includes("?"))).toBe(true);
    expect(rows.at(-1)[0]).toBe("other");
    expect(rows.reduce((n: number, r: any[]) => n + r[3] - r[4], 0)).toBe(10_000);
  });

  it("caps distinct page names per isolate", async () => {
    for (let i = 0; i < 300; i++) await pdp(i, { page: `page-${i}` });
    const { points } = await sentPoints();
    expect(points.length).toBeLessThanOrEqual(201);
    expect(points.some((p: any) => p.labels["deco.page"] === "page:_other")).toBe(true);
  });

  it("sends the table once its window (60 s) has passed, as one event, then starts over", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    await pdp(1);
    await pdp(2);
    expect(await sentEvents()).toEqual([]);
    now.mockReturnValue(1_061_000);
    await pdp(3);
    const events = await sentEvents();
    expect(events).toHaveLength(1);
    const rows = JSON.parse(events[0]["deco.paths"]);
    expect(rows.map((r: any[]) => r[0]).sort()).toEqual([
      "/produto-1-sabonete/p",
      "/produto-2-sabonete/p",
      "/produto-3-sabonete/p",
    ]);
    expect(rows[0].slice(1, 3)).toEqual(["/[slug]/p", "pages-pdp"]);
    expect(events[0]["deco.paths.window_ms"]).toBe(61_000);
  });

  it("a 5xx becomes a deco.request.tail event with the normalized path, rate-limited", async () => {
    configureRequestPaths({ tailPerMinute: 2 });
    for (let i = 0; i < 5; i++) await pdp(i, { status: 503 });
    const tails = (await sentEvents()).filter((e) => e["event.name"] === "deco.request.tail");
    expect(tails).toHaveLength(2);
    expect(tails[0]).toMatchObject({
      "deco.tail.reason": "5xx",
      "url.path": "/produto-0-sabonete/p",
      "http.route": "/[slug]/p",
      "deco.page": "pages-pdp",
      "http.response.status_code": 503,
    });
  });

  it("no path, no table and no tail", async () => {
    await recordServerRequest({
      route: "/",
      method: "GET",
      status: 500,
      cache: "MISS",
      seconds: 1,
    });
    expect(await sentEvents(flushTelemetry)).toEqual([]);
  });

  it("matchRoute tells the registered listener the page it matched", () => {
    const seen: string[] = [];
    onPageMatched((page) => seen.push(page));
    matchRoute("/x/p", { routes: [{ name: "pages-pdp", path: "/:slug/p" }] });
    matchRoute("/nope", { routes: [{ name: "pages-pdp", path: "/:slug/p" }] });
    expect(seen).toEqual(["pages-pdp"]);
  });
});

describe("the ./metrics subpath", () => {
  it("is its own subpath, in the house shape, exporting the binding's recorders; /fetch doesn't hold it", async () => {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf-8"));
    expect(pkg.exports["./metrics"]).toEqual({
      types: "./dist/v8/metrics.d.ts",
      source: "./src/v8/metrics.ts",
      default: "./dist/v8/metrics.js",
    });
    expect(Object.keys(await import("./metrics.ts"))).toEqual([
      "onPageMatched",
      "normalizePath",
      "configureRequestPaths",
      "recordServerRequest",
      "recordGauge",
      "recordDuration",
    ]);
    expect(Object.keys(await import("./fetch.ts"))).toEqual([
      "createInstrumentedFetch",
      "reportUpstreamError",
    ]);
    const root = (await import("../index.ts")) as Record<string, unknown>;
    expect(root.recordServerRequest).toBeUndefined();
  });

  it("exports no types", () => {
    const source = readFileSync(new URL("./metrics.ts", import.meta.url), "utf-8");
    expect(source.match(/^export\s+(?:interface|type)\s+\w+/gm)).toBeNull();
  });
});
