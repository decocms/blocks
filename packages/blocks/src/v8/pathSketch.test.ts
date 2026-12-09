// @vitest-environment node
/**
 * The bounded path pieces behind `recordServerRequest`'s top-paths table and
 * tail events: the normalizer, the Space-Saving sketch (K + 1 rows whatever
 * the traffic) and the tail sampler's rate limit.
 */
import { describe, expect, it } from "vitest";
import { MAX_PATH, normalizePath, PathSketch, TailSampler } from "./pathSketch";

describe("normalizePath", () => {
  it.each([
    ["/", "/"],
    ["", "/"],
    ["/Camiseta-Azul/p?skuId=123&utm_source=x#top", "/camiseta-azul/p"],
    ["https://www.example.com/Busca?q=Dipirona", "/busca"],
    ["//double///slashes/", "/double/slashes"],
    ["/produto/1234567/p", "/produto/:id/p"],
    ["/pedido/550e8400-e29b-41d4-a716-446655440000", "/pedido/:id"],
    ["/asset/0123456789abcdef0123", "/asset/:id"],
    ["/conta/someone@example.com/pedidos", "/conta/:email/pedidos"],
    ["/conta/someone%40example.com", "/conta/:email"],
    ["/order/1234-5678-90", "/order/:id"],
    ["/s/aB3xY9qL2mN8pQ7rT5vW1zK4", "/s/:id"],
    ["/dipirona-500mg-com-10-comprimidos/p", "/dipirona-500mg-com-10-comprimidos/p"],
    ["/iphone-15/p", "/iphone-15/p"],
    ["/2024/natal", "/:id/natal"],
    ["/%E0%A4%A", "/%e0%a4%a"],
  ])("%s → %s", (input, expected) => {
    expect(normalizePath(input)).toBe(expected);
  });

  it("caps a long path at MAX_PATH characters", () => {
    const path = normalizePath(`/${"categoria-muito-longa/".repeat(20)}`);
    expect(path.length).toBe(MAX_PATH);
    expect(path.endsWith("…")).toBe(true);
  });
});

const sample = (path: string, ms = 50, status = 200, hit = false) => ({
  path,
  template: "/[slug]/p",
  page: "pages-pdp",
  ms,
  status,
  hit,
});

describe("PathSketch", () => {
  it("holds at most K entries and drains K + 1 rows for 10k distinct paths", () => {
    const sketch = new PathSketch(50);
    for (let i = 0; i < 10_000; i++) {
      sketch.record(sample(`/produto-${i.toString(36)}-x/p`));
      expect(sketch.size).toBeLessThanOrEqual(50);
    }
    const rows = sketch.drain();
    expect(rows.length).toBeLessThanOrEqual(51);
    expect(rows.reduce((n, r) => n + r.count - r.over, 0)).toBe(10_000);
    expect(sketch.size).toBe(0);
  });

  it("keeps the heavy hitters with exact counts and sums the rest into other", () => {
    const sketch = new PathSketch(5);
    for (let round = 0; round < 100; round++) {
      sketch.record(sample("/hot/p", 100, round % 10 === 0 ? 503 : 200, round % 2 === 0));
      sketch.record(sample(`/cold-${round}/p`, 10));
    }
    const rows = sketch.drain();
    const hot = rows.find((r) => r.path === "/hot/p")!;
    expect(hot).toMatchObject({ count: 100, over: 0, errors5xx: 10, cacheHits: 50, sumMs: 10_000 });
    expect(hot.p95Ms).toBe(100);
    expect(rows[0]!.path).toBe("/hot/p");
    const other = rows.at(-1)!;
    expect(other.path).toBe("other");
    expect(rows.length).toBe(6);
    expect(rows.reduce((n, r) => n + r.count - r.over, 0)).toBe(200);
  });

  it("drains nothing when nothing was recorded", () => {
    expect(new PathSketch().drain()).toEqual([]);
  });
});

describe("TailSampler", () => {
  it("captures every 5xx up to the per-minute limit, then again in the next minute", () => {
    const tail = new TailSampler({ perMinute: 3, sampleRate: 0 });
    const reasons = Array.from({ length: 5 }, () => tail.check("p", 10, 500, 1_000));
    expect(reasons).toEqual(["5xx", "5xx", "5xx", undefined, undefined]);
    expect(tail.check("p", 10, 502, 61_000)).toBe("5xx");
  });

  it("captures a request slower than its key's running p95, once the key has enough samples", () => {
    const tail = new TailSampler({ perMinute: 100, sampleRate: 0 });
    expect(tail.check("p", 5_000, 200, 0)).toBeUndefined();
    for (let i = 0; i < 100; i++) tail.check("p", 40, 200, 0);
    expect(tail.check("p", 45, 200, 0)).toBeUndefined();
    expect(tail.check("p", 900, 200, 0)).toBe("slow");
  });

  it("samples at sampleRate, off by default", () => {
    const off = new TailSampler({ perMinute: 100, sampleRate: 0 });
    expect(off.check("p", 10, 200, 0, () => 0)).toBeUndefined();
    const on = new TailSampler({ perMinute: 100, sampleRate: 0.01 });
    expect(on.check("p", 10, 200, 0, () => 0.005)).toBe("sample");
    expect(on.check("p", 10, 200, 0, () => 0.5)).toBeUndefined();
  });
});
