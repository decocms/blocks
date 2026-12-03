// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDecoWorker } from "./index.ts";
import { recordingEntry, TestContext, testCMS } from "./testing.ts";

const applySiteToken = vi.hoisted(() => vi.fn());
vi.mock("@decocms/blocks/telemetry", async (actual) => ({
  ...(await actual<object>()),
  applySiteToken,
}));

beforeEach(() => applySiteToken.mockReset());

describe("DECO_SITE_TOKEN: the platform's site token turns on hosted telemetry", () => {
  const fetchWith = async (env: unknown, dev?: boolean) => {
    const cms = testCMS();
    const worker = createDecoWorker({ serverEntry: recordingEntry(), cms, dev });
    const ctx = new TestContext();
    await worker.fetch(new Request("https://store.example.com/deco/_liveness"), env, ctx);
    await ctx.settle();
    return cms;
  };

  it("hands the Worker env's DECO_SITE_TOKEN to the CMS on every request", async () => {
    const cms = await fetchWith({ DECO_SITE_TOKEN: "tok" });
    expect(applySiteToken).toHaveBeenCalledWith(cms, "tok");
  });

  it("no secret, a non-string or no env: no token", async () => {
    await fetchWith({});
    await fetchWith({ DECO_SITE_TOKEN: 1 });
    await fetchWith(undefined);
    expect(applySiteToken.mock.calls.map((call) => call[1])).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("never in dev", async () => {
    await fetchWith({ DECO_SITE_TOKEN: "tok" }, true);
    expect(applySiteToken).not.toHaveBeenCalled();
  });
});
