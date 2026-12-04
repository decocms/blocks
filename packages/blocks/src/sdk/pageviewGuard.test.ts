// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetPageviewGuardForTests,
  isLocalHost,
  markOneDollarStatsRendered,
  noPageviewsMessage,
  resolveStatsTarget,
  warnIfNoPageviews,
} from "./pageviewGuard";

beforeEach(() => __resetPageviewGuardForTests());
afterEach(() => vi.restoreAllMocks());

describe("resolveStatsTarget — the gate Stats renders behind", () => {
  it("null without key / first-party / origin", () => {
    expect(resolveStatsTarget({}, {})).toBeNull();
  });
  it("key → third-party origin", () => {
    expect(resolveStatsTarget({}, { DECO_ANALYTICS_SITE_KEY: "k" })).toEqual({
      base: "https://analytics.decocdn.com",
      key: "k",
    });
  });
  it("first-party → same origin, no key", () => {
    expect(resolveStatsTarget({}, { DECO_ANALYTICS_FIRST_PARTY: "true" })).toEqual({
      base: "",
      key: undefined,
    });
  });
  it("custom origin", () => {
    expect(resolveStatsTarget({}, { DECO_ANALYTICS_ORIGIN: "https://a.example" })?.base).toBe(
      "https://a.example",
    );
  });
  it("DECO_ANALYTICS_ENABLED=false wins over everything", () => {
    expect(
      resolveStatsTarget({}, { DECO_ANALYTICS_ENABLED: "false", DECO_ANALYTICS_SITE_KEY: "k" }),
    ).toBeNull();
  });
  it("props override env", () => {
    expect(resolveStatsTarget({ siteKey: "p" }, {})?.key).toBe("p");
  });
});

describe("isLocalHost", () => {
  it.each([
    "localhost",
    "localhost:5173",
    "app.localhost",
    "127.0.0.1:8787",
    "[::1]:3000",
    "0.0.0.0",
    undefined,
    "",
  ])("%s is local (or unknown)", (h) => expect(isLocalHost(h as string)).toBe(true));
  it.each(["shop.example.com", "site.deco.site", "x.workers.dev", "10.0.0.1"])("%s is not", (h) =>
    expect(isLocalHost(h)).toBe(false));
});

describe("noPageviewsMessage / warnIfNoPageviews", () => {
  it("warns when nothing collects, on a real host", () => {
    expect(noPageviewsMessage("shop.example.com", {})).toMatch(/NO pageview collector/);
  });
  it("silent on localhost or unknown host", () => {
    expect(noPageviewsMessage("localhost:3000", {})).toBeNull();
    expect(noPageviewsMessage(undefined, {})).toBeNull();
  });
  it("silent with a site key, first-party, or origin", () => {
    expect(noPageviewsMessage("shop.example.com", { DECO_ANALYTICS_SITE_KEY: "k" })).toBeNull();
    expect(
      noPageviewsMessage("shop.example.com", { DECO_ANALYTICS_FIRST_PARTY: "true" }),
    ).toBeNull();
    expect(
      noPageviewsMessage("shop.example.com", { DECO_ANALYTICS_ORIGIN: "https://a" }),
    ).toBeNull();
  });
  it("silent once OneDollarStats rendered", () => {
    markOneDollarStatsRendered();
    expect(noPageviewsMessage("shop.example.com", {})).toBeNull();
  });
  it("silent on explicit opt-out", () => {
    expect(noPageviewsMessage("shop.example.com", { DECO_ANALYTICS_ENABLED: "false" })).toBeNull();
  });
  it("console.warn exactly once per isolate", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(warnIfNoPageviews("shop.example.com", {})).toBe(true);
    expect(warnIfNoPageviews("shop.example.com", {})).toBe(false);
    expect(warnIfNoPageviews("other.example.com", {})).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });
  it("a local request does not use up the one warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(warnIfNoPageviews("localhost", {})).toBe(false);
    expect(warnIfNoPageviews("shop.example.com", {})).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
