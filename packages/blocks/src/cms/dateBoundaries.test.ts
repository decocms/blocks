import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RequestContext } from "../sdk/requestContext";
import {
  capAtNextDateBoundary,
  collectDateBoundaries,
  dateBoundaryCrossed,
  decofileDateBoundaries,
  nextDateBoundary,
} from "./dateBoundaries";
import {
  registerLayoutSections,
  registerSectionLoader,
  registerSections,
  resolveDecoPage,
  runSingleSectionLoader,
  setBlocks,
} from "./index";

const date = (start?: string, end?: string) => ({
  __resolveType: "website/matchers/date.ts",
  ...(start !== undefined ? { start } : {}),
  ...(end !== undefined ? { end } : {}),
});
const ms = (iso: string) => Date.parse(iso);

describe("collectDateBoundaries", () => {
  it("finds start/end of every date matcher, at any depth, sorted and unique", () => {
    const blocks = {
      Alert: {
        __resolveType: "website/flags/multivariate/section.ts",
        variants: [
          {
            rule: {
              __resolveType: "website/matchers/multi.ts",
              matchers: [
                { __resolveType: "Segment" },
                date("2026-12-01T03:01:00Z", "2026-12-08T02:59:00Z"),
              ],
            },
          },
          { rule: date("2026-11-30T02:59:00Z", "2026-12-01T02:59:00Z") },
          { rule: date("2026-12-01T02:59:00Z", "") },
          { rule: date("not a date") },
          { rule: { __resolveType: "website/matchers/always.ts", start: "2030-01-01T00:00:00Z" } },
        ],
      },
    };
    expect(collectDateBoundaries(blocks)).toEqual([
      ms("2026-11-30T02:59:00Z"),
      ms("2026-12-01T02:59:00Z"),
      ms("2026-12-01T03:01:00Z"),
      ms("2026-12-08T02:59:00Z"),
    ]);
    expect(collectDateBoundaries({})).toEqual([]);
    expect(collectDateBoundaries(null)).toEqual([]);
  });
});

describe("boundary arithmetic (b itself is ambiguous: strict and inclusive matchers disagree)", () => {
  const b = [1_000, 5_000];

  it("nextDateBoundary is the first boundary at or after the instant", () => {
    expect(nextDateBoundary(0, b)).toBe(1_000);
    expect(nextDateBoundary(1_000, b)).toBe(1_000);
    expect(nextDateBoundary(1_001, b)).toBe(5_000);
    expect(nextDateBoundary(5_001, b)).toBeUndefined();
  });

  it("dateBoundaryCrossed: a boundary in [since, now]", () => {
    expect(dateBoundaryCrossed(900, 999, b)).toBe(false);
    expect(dateBoundaryCrossed(900, 1_000, b)).toBe(true);
    expect(dateBoundaryCrossed(1_000, 1_001, b)).toBe(true);
    expect(dateBoundaryCrossed(1_000, 1_000, b)).toBe(true);
    expect(dateBoundaryCrossed(1_001, 4_999, b)).toBe(false);
    expect(dateBoundaryCrossed(6_000, 9_999, b)).toBe(false);
  });

  it("capAtNextDateBoundary ends the entry before the next boundary", () => {
    expect(capAtNextDateBoundary(10_000, 0, b)).toBe(999);
    // Computed AT a boundary: already expired, so cache stores refuse it.
    expect(capAtNextDateBoundary(10_000, 1_000, b)).toBe(999);
    expect(capAtNextDateBoundary(500, 0, b)).toBe(500);
    expect(capAtNextDateBoundary(10_000, 6_000, b)).toBe(10_000);
  });
});

describe("decofileDateBoundaries", () => {
  it("memoizes per decofile object and recomputes after setBlocks", () => {
    const blocks: Record<string, unknown> = { a: date("2030-01-01T00:00:00Z") };
    setBlocks(blocks);
    expect(decofileDateBoundaries()).toEqual([ms("2030-01-01T00:00:00Z")]);
    // Same object mutated in place and handed back: the memo is dropped.
    blocks.b = date("2031-01-01T00:00:00Z");
    setBlocks(blocks);
    expect(decofileDateBoundaries()).toEqual([
      ms("2030-01-01T00:00:00Z"),
      ms("2031-01-01T00:00:00Z"),
    ]);
  });
});

// ---------------------------------------------------------------------------
// The layout caches flip at the boundary instead of up to their TTL late.
// ---------------------------------------------------------------------------

const T0 = ms("2026-11-30T02:58:00Z");
const BOUNDARY = "2026-11-30T02:59:00Z"; // T0 + 60 s, well inside the 5-min TTLs

describe("layout caches stop at the next date boundary", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
  });
  afterEach(() => vi.useRealTimers());

  it("resolveDecoPage: a layout's date-matched prop flips at the boundary", async () => {
    const HEADER = "site/sections/BoundaryHeader.tsx";
    registerSections({ [HEADER]: async () => ({ default: () => null }) });
    registerLayoutSections([HEADER]);
    setBlocks({
      "pages-boundary": {
        path: "/boundary",
        sections: [
          {
            __resolveType: HEADER,
            tipBar: {
              __resolveType: "website/flags/multivariate.ts",
              variants: [
                { rule: date(undefined, BOUNDARY), value: "cyber monday" },
                { rule: { __resolveType: "website/matchers/always.ts" }, value: "bazar" },
              ],
            },
          },
        ],
      },
    });

    const tipBar = async () => {
      const page = await resolveDecoPage("/boundary");
      const header = page?.resolvedSections.find((s) => s.component === HEADER);
      return (header?.props as Record<string, unknown> | undefined)?.tipBar;
    };

    expect(await tipBar()).toBe("cyber monday");
    vi.setSystemTime(T0 + 30_000);
    expect(await tipBar()).toBe("cyber monday"); // still cached, still right
    vi.setSystemTime(ms(BOUNDARY) - 1);
    expect(await tipBar()).toBe("cyber monday");
    // 1 ms past `end` (at `end` itself the strict and inclusive matchers differ).
    vi.setSystemTime(ms(BOUNDARY) + 1);
    expect(await tipBar()).toBe("bazar"); // was "cyber monday" for up to 5 min
  });

  it("layout loader output is dated from the request's start, not the loader's", async () => {
    // The props were matcher-resolved early in a request that began before the
    // boundary; the loader itself only starts after it. Dating the entry from
    // the loader's start would keep the pre-boundary variant for the full TTL.
    const NAV = "site/sections/BoundaryNav.tsx";
    setBlocks({ campaign: date(undefined, BOUNDARY) });
    const loader = vi.fn(async (props: Record<string, unknown>) => props);
    registerSectionLoader(NAV, loader);
    registerLayoutSections([NAV]);
    const section = (msg: string) => ({ component: NAV, props: { msg }, key: NAV, index: 0 });

    vi.setSystemTime(ms(BOUNDARY) - 10);
    await RequestContext.run(new Request("https://store.test/"), async () => {
      vi.setSystemTime(ms(BOUNDARY) + 5); // loader starts after the boundary
      await runSingleSectionLoader(section("old"), new Request("https://store.test/"));
    });

    vi.setSystemTime(ms(BOUNDARY) + 1_000);
    const next = await runSingleSectionLoader(section("new"), new Request("https://store.test/"));
    expect((next.props as Record<string, unknown>).msg).toBe("new");
  });

  it("layout loader output (keyed by component, not props) is not reused across the boundary", async () => {
    const FOOTER = "site/sections/BoundaryFooter.tsx";
    setBlocks({ campaign: date(undefined, BOUNDARY) });
    const loader = vi.fn(async (props: Record<string, unknown>) => props);
    registerSectionLoader(FOOTER, loader);
    registerLayoutSections([FOOTER]);
    const section = (msg: string) => ({ component: FOOTER, props: { msg }, key: FOOTER, index: 0 });
    const req = () => new Request("https://store.test/");

    await runSingleSectionLoader(section("old"), req());
    vi.setSystemTime(T0 + 30_000);
    const before = await runSingleSectionLoader(section("old"), req());
    expect(loader).toHaveBeenCalledTimes(1);
    expect((before.props as Record<string, unknown>).msg).toBe("old");

    vi.setSystemTime(ms(BOUNDARY) + 1);
    const after = await runSingleSectionLoader(section("new"), req());
    expect(loader).toHaveBeenCalledTimes(2);
    expect((after.props as Record<string, unknown>).msg).toBe("new");
  });
});
