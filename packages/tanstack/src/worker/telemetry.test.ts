// @vitest-environment node
/**
 * The CMS's telemetry never holds a Worker request open: what the worker
 * hands to `waitUntil` settles once that request's own work and, at most, one
 * batch's send are done. In 8.20.2–8.32.0 the request that opened a batch
 * window waited out the window (10 s) inside `waitUntil`, so the Worker's wall
 * time was ~10 s for a share of requests whose response took well under a second.
 */
import { gunzipSync } from "node:zlib";
import { type Blocks, createCMS, type Snapshot } from "@decocms/blocks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDecoWorker } from "./index.ts";
import { recordingEntry, removeMetrics, snapshot, TestContext } from "./testing.ts";

const BACKGROUND_HOOK = Symbol.for("decocms.blocks.background");
const ENDPOINT = "https://otel.example.com";

/** The request being served: on Workers background work joins its waitUntil. */
let ctx = new TestContext();
/** Milliseconds added to Date.now(). */
let clock = 0;
const realSetTimeout = globalThis.setTimeout;

beforeEach(() => {
  clock = 0;
  const now = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => now() + clock);
  (globalThis as Record<symbol, unknown>)[BACKGROUND_HOOK] = (task: () => Promise<void>) =>
    ctx.waitUntil(task());
});
afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[BACKGROUND_HOOK];
  removeMetrics();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Whether `work` settles within `ms` of real time. */
async function settlesWithin(work: Promise<unknown>, ms = 1_000): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = realSetTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([work.then(() => true as const), late]);
  } finally {
    clearTimeout(timer);
  }
}

it("a request's waitUntil never waits for the telemetry batch window, and batches still leave", async () => {
  const batches: { url: string; body: any }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const raw = Buffer.from(init?.body as Uint8Array);
      batches.push({ url: String(input), body: JSON.parse(gunzipSync(raw).toString()) });
      return new Response(null, { status: 200 });
    }),
  );
  const cms = createCMS({
    blocks: {} as Blocks,
    content: { ...snapshot(), root: "/telemetry-window" } as Snapshot & { root: string },
    telemetry: { endpoint: ENDPOINT },
  });
  const worker = createDecoWorker({ serverEntry: recordingEntry(), cms });
  const timers = vi.spyOn(globalThis, "setTimeout");
  const request = async () => {
    ctx = new TestContext();
    const response = await worker.fetch(new Request("https://store.example.com/"), {}, ctx);
    expect(response.status).toBe(200);
    expect(await settlesWithin(ctx.settle())).toBe(true);
  };
  const served = (batch: { body: any } | undefined) =>
    batch?.body.resourceMetrics[0].scopeMetrics[0].metrics.find(
      (metric: { name: string }) => metric.name === "http.server.request.duration",
    )?.histogram.dataPoints[0].count;

  await request(); // a cold isolate: its first batch leaves with its first request
  expect(batches.map((batch) => batch.url)).toEqual([`${ENDPOINT}/v1/metrics`]);
  expect(served(batches[0])).toBe("1");

  clock += 1_000;
  await request(); // inside the window: kept in memory for a later request
  expect(batches).toHaveLength(1);

  clock += 9_000;
  await request(); // the window is over: this request's waitUntil sends both requests
  expect(batches).toHaveLength(2);
  expect(served(batches[1])).toBe("2");
  // Nothing in the worker's waitUntil work slept.
  expect(timers.mock.calls.filter(([, ms]) => (ms ?? 0) > 0)).toEqual([]);
});
