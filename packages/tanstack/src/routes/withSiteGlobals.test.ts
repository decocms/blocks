import { beforeEach, describe, expect, it, vi } from "vitest";

const { onChangeListeners } = vi.hoisted(() => ({
  onChangeListeners: [] as Array<() => void>,
}));

vi.mock("@decocms/blocks/cms", async () => {
  // The real boundary arithmetic, over the date matchers of whatever the
  // mocked `loadBlocks` returns.
  const real = await vi.importActual<typeof import("@decocms/blocks/cms")>("@decocms/blocks/cms");
  const loadBlocks = vi.fn();
  return {
    loadBlocks,
    onChange: vi.fn((listener: () => void) => {
      onChangeListeners.push(listener);
    }),
    resolvePageSections: vi.fn(),
    capAtNextDateBoundary: (expiresAt: number, now: number) =>
      real.capAtNextDateBoundary(expiresAt, now, real.collectDateBoundaries(loadBlocks() ?? {})),
  };
});

import { loadBlocks, resolvePageSections } from "@decocms/blocks/cms";
import {
  __resetSiteGlobalsCache,
  dedupeGlobals,
  resolveSiteGlobals,
  withSiteGlobals,
} from "./withSiteGlobals";

const mockedLoadBlocks = loadBlocks as unknown as ReturnType<typeof vi.fn>;
const mockedResolvePageSections = resolvePageSections as unknown as ReturnType<typeof vi.fn>;

describe("withSiteGlobals", () => {
  beforeEach(() => {
    __resetSiteGlobalsCache();
    mockedLoadBlocks.mockReset();
    mockedResolvePageSections.mockReset();
  });

  describe("resolveSiteGlobals", () => {
    it("returns empty when there is no Site block", async () => {
      mockedLoadBlocks.mockReturnValue({});
      const result = await resolveSiteGlobals();
      expect(result.resolvedSections).toEqual([]);
      expect(result.rawRefs).toEqual([]);
      expect(mockedResolvePageSections).not.toHaveBeenCalled();
    });

    it("returns empty when Site block has no globals", async () => {
      mockedLoadBlocks.mockReturnValue({ site: { seo: { title: "x" } } });
      const result = await resolveSiteGlobals();
      expect(result.resolvedSections).toEqual([]);
      expect(result.rawRefs).toEqual([]);
      expect(mockedResolvePageSections).not.toHaveBeenCalled();
    });

    it("gathers theme + global + pageSections in order", async () => {
      mockedLoadBlocks.mockReturnValue({
        site: {
          theme: { __resolveType: "Theme" },
          global: [{ __resolveType: "Analytics" }, { __resolveType: "WishlistProvider" }],
          pageSections: [{ __resolveType: "Session" }],
        },
      });
      const resolved = [
        { component: "Theme.tsx", props: {}, key: "k0" },
        { component: "Analytics.tsx", props: {}, key: "k1" },
        { component: "Wishlist.tsx", props: {}, key: "k2" },
        { component: "Session.tsx", props: {}, key: "k3" },
      ];
      mockedResolvePageSections.mockResolvedValue(resolved);

      const result = await resolveSiteGlobals();

      expect(result.rawRefs).toEqual([
        { __resolveType: "Theme" },
        { __resolveType: "Analytics" },
        { __resolveType: "WishlistProvider" },
        { __resolveType: "Session" },
      ]);
      expect(result.resolvedSections).toEqual(resolved);
      expect(mockedResolvePageSections).toHaveBeenCalledTimes(1);
    });

    it("accepts both `site` (lowercase) and `Site` (PascalCase) block keys", async () => {
      mockedLoadBlocks.mockReturnValue({
        Site: { theme: { __resolveType: "Theme" } },
      });
      mockedResolvePageSections.mockResolvedValue([
        { component: "Theme.tsx", props: {}, key: "k0" },
      ]);
      const result = await resolveSiteGlobals();
      expect(result.rawRefs).toEqual([{ __resolveType: "Theme" }]);
      expect(result.resolvedSections).toHaveLength(1);
    });

    it("dedupes inflight requests (single resolvePageSections call for parallel callers)", async () => {
      mockedLoadBlocks.mockReturnValue({
        site: { global: [{ __resolveType: "Analytics" }] },
      });
      let resolveFn!: (v: unknown[]) => void;
      mockedResolvePageSections.mockImplementation(
        () =>
          new Promise((res) => {
            resolveFn = res as any;
          }),
      );

      const a = resolveSiteGlobals();
      const b = resolveSiteGlobals();
      resolveFn([{ component: "A.tsx", props: {}, key: "k0" }]);
      const [ra, rb] = await Promise.all([a, b]);

      expect(ra).toEqual(rb);
      expect(mockedResolvePageSections).toHaveBeenCalledTimes(1);
    });

    it("a joiner does not hang when the owner request was cancelled", async () => {
      // Workers cancels the owner request's I/O and timers when its client
      // disconnects: the shared flight never settles. The joiner must give up
      // on it after its own timer and resolve on its own.
      vi.useFakeTimers();
      try {
        mockedLoadBlocks.mockReturnValue({
          site: { global: [{ __resolveType: "Analytics" }] },
        });
        mockedResolvePageSections
          .mockImplementationOnce(() => new Promise(() => {}))
          .mockResolvedValue([{ component: "A.tsx", props: {}, key: "k0" }]);

        void resolveSiteGlobals();
        const joiner = resolveSiteGlobals();
        await vi.advanceTimersByTimeAsync(10_000);
        const r = await joiner;

        expect(r.resolvedSections).toEqual([{ component: "A.tsx", props: {}, key: "k0" }]);
        expect(mockedResolvePageSections).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("caches across calls within TTL", async () => {
      mockedLoadBlocks.mockReturnValue({
        site: { global: [{ __resolveType: "Analytics" }] },
      });
      mockedResolvePageSections.mockResolvedValue([{ component: "A.tsx", props: {}, key: "k0" }]);

      await resolveSiteGlobals();
      await resolveSiteGlobals();
      await resolveSiteGlobals();

      expect(mockedResolvePageSections).toHaveBeenCalledTimes(1);
    });

    it("expires right after the next date-matcher boundary, not 5 min later", async () => {
      // A campaign alert in site.global ending at 23:59 (BRT): the cached
      // resolution must not outlive it. Before the cap it flipped up to 5 min
      // late, and the page cache then held that render (16 min on a real store).
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const t0 = Date.parse("2026-12-01T02:58:00Z");
        vi.setSystemTime(t0);
        mockedLoadBlocks.mockReturnValue({
          site: { global: [{ __resolveType: "Alerta" }] },
          Alerta: {
            __resolveType: "website/flags/multivariate/section.ts",
            variants: [
              {
                rule: { __resolveType: "website/matchers/date.ts", end: "2026-12-01T02:59:00Z" },
                value: { __resolveType: "site/sections/Content/Alert.tsx" },
              },
            ],
          },
        });
        mockedResolvePageSections
          .mockResolvedValueOnce([{ component: "CyberMonday.tsx", props: {}, key: "old" }])
          .mockResolvedValueOnce([{ component: "Bazar.tsx", props: {}, key: "new" }]);

        expect((await resolveSiteGlobals()).resolvedSections[0].key).toBe("old");
        vi.setSystemTime(t0 + 30_000);
        expect((await resolveSiteGlobals()).resolvedSections[0].key).toBe("old");
        expect(mockedResolvePageSections).toHaveBeenCalledTimes(1);

        vi.setSystemTime(Date.parse("2026-12-01T02:59:00.001Z"));
        expect((await resolveSiteGlobals()).resolvedSections[0].key).toBe("new");
        expect(mockedResolvePageSections).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("threads matcherCtx to resolvePageSections", async () => {
      mockedLoadBlocks.mockReturnValue({
        site: { global: [{ __resolveType: "Alert" }] },
      });
      mockedResolvePageSections.mockResolvedValue([{ component: "A.tsx", props: {}, key: "k0" }]);

      const ctx = { path: "/farm-etc" } as any;
      await resolveSiteGlobals(ctx);

      expect(mockedResolvePageSections).toHaveBeenCalledWith([{ __resolveType: "Alert" }], ctx);
    });

    it("caches per path — different routes don't share a matched variant", async () => {
      mockedLoadBlocks.mockReturnValue({
        site: { global: [{ __resolveType: "Alert" }] },
      });
      mockedResolvePageSections
        .mockResolvedValueOnce([{ component: "EtcAlert.tsx", props: {}, key: "etc" }])
        .mockResolvedValueOnce([{ component: "HomeAlert.tsx", props: {}, key: "home" }]);

      const etc = await resolveSiteGlobals({ path: "/farm-etc" } as any);
      const home = await resolveSiteGlobals({ path: "/" } as any);

      // Distinct paths resolve independently (no cross-route leak)...
      expect(etc.resolvedSections[0].key).toBe("etc");
      expect(home.resolvedSections[0].key).toBe("home");
      expect(mockedResolvePageSections).toHaveBeenCalledTimes(2);

      // ...and the same path is still served from cache.
      const etcAgain = await resolveSiteGlobals({ path: "/farm-etc" } as any);
      expect(etcAgain.resolvedSections[0].key).toBe("etc");
      expect(mockedResolvePageSections).toHaveBeenCalledTimes(2);
    });

    it("invalidates cache when onChange fires", async () => {
      mockedLoadBlocks.mockReturnValue({
        site: { global: [{ __resolveType: "Analytics" }] },
      });
      mockedResolvePageSections.mockResolvedValue([{ component: "A.tsx", props: {}, key: "k0" }]);

      await resolveSiteGlobals();
      expect(mockedResolvePageSections).toHaveBeenCalledTimes(1);

      // Simulate a CMS reload
      for (const listener of onChangeListeners) listener();

      await resolveSiteGlobals();
      expect(mockedResolvePageSections).toHaveBeenCalledTimes(2);
    });

    it("does not cache failures (next call retries)", async () => {
      mockedLoadBlocks.mockReturnValue({
        site: { global: [{ __resolveType: "Analytics" }] },
      });
      mockedResolvePageSections
        .mockRejectedValueOnce(new Error("boom"))
        .mockResolvedValueOnce([{ component: "A.tsx", props: {}, key: "k0" }]);

      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const first = await resolveSiteGlobals();
      expect(first.resolvedSections).toEqual([]);

      const second = await resolveSiteGlobals();
      expect(second.resolvedSections).toHaveLength(1);
      expect(mockedResolvePageSections).toHaveBeenCalledTimes(2);
      errSpy.mockRestore();
    });
  });

  describe("withSiteGlobals (deprecated no-op)", () => {
    // Site globals merging moved into the `loadCmsPage` server function so SSR
    // and SPA navigations both go through the same server-side path (#233).
    // The wrapper is now a passthrough kept only for backward compatibility.
    it("is an identity wrapper — returns the route config unchanged", () => {
      const baseLoader = vi.fn().mockResolvedValue({ resolvedSections: [] });
      const input = { loader: baseLoader, otherField: "kept" } as any;
      const cfg = withSiteGlobals(input);
      expect(cfg).toBe(input);
      expect(cfg.loader).toBe(baseLoader);
    });
  });

  describe("dedupeGlobals", () => {
    it("returns empty when globals is empty", () => {
      expect(dedupeGlobals([], [{ component: "Header.tsx", props: {}, key: "p0" }])).toEqual([]);
    });

    it("drops globals whose component already appears in existing", () => {
      const globals = [
        { component: "Theme.tsx", props: {}, key: "g0" },
        { component: "Session.tsx", props: {}, key: "g1" },
      ];
      const existing = [{ component: "Session.tsx", props: { fromPage: true }, key: "p0" }];

      const result = dedupeGlobals(globals, existing);
      // Session dropped (already on page); Theme kept.
      expect(result.map((s) => s.component)).toEqual(["Theme.tsx"]);
    });

    it("dedupes within globals (first-wins)", () => {
      const globals = [
        { component: "Session.tsx", props: { from: "global" }, key: "g0" },
        { component: "Session.tsx", props: { from: "pageSections" }, key: "g1" },
      ];
      const result = dedupeGlobals(globals, []);
      expect(result).toHaveLength(1);
      expect(result[0].props.from).toBe("global");
    });
  });
});
