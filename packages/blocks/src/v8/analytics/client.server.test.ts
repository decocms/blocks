// @vitest-environment node
/** On the server, `@decocms/blocks/analytics/client` imports cleanly and does nothing. */
import { expect, it, vi } from "vitest";
import { createAnalytics, startAnalytics } from "./client.ts";

it("importing and starting it on the server touch no browser API", async () => {
  expect(await startAnalytics({ modules: ["click", "heatmap"] })).toBeNull();
  expect((globalThis as Record<string, unknown>).__dq).toBeUndefined();
});

it("createAnalytics on the server is a handle that does nothing, whatever the key", async () => {
  const warn = vi.spyOn(console, "warn");
  const fetch = vi.spyOn(globalThis, "fetch");
  for (const publicKey of ["dq_SiteKey000000000000000", "a.b.c", undefined as never]) {
    const analytics = createAnalytics({ publicKey, modules: ["click"] });
    expect(analytics.track("banner_click", { banner: "natal" })).toBeUndefined();
    expect(await analytics.ready).toBeNull();
  }
  expect((globalThis as Record<string, unknown>).__dq).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
});
