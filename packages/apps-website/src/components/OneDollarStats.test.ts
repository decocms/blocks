// The component's behaviour is tested where it lives now
// (packages/blocks/src/hooks/OneDollarStats.test.ts). What can break HERE is the old import
// path: it must keep resolving, and to the SAME module — two copies would mean two init guards
// (double pageviews) and a layout double-mount guard that cannot see a hand-mounted tracker.

import * as moved from "@decocms/blocks/hooks/OneDollarStats";
import { describe, expect, it } from "vitest";
import * as legacy from "./OneDollarStats";

describe("@decocms/apps-website/components/OneDollarStats", () => {
  it("re-exports the @decocms/blocks module, not a copy", () => {
    expect(legacy.default).toBe(moved.default);
    expect(legacy.initOneDollarStats).toBe(moved.initOneDollarStats);
    expect(legacy.readFlagsFromCookie).toBe(moved.readFlagsFromCookie);
    expect(legacy.truncate).toBe(moved.truncate);
    expect(legacy.__resetForTests).toBe(moved.__resetForTests);
    expect(legacy.DEFAULT_COLLECTOR_ADDRESS).toBe("https://d.lilstts.com/events");
    expect(legacy.DEFAULT_ANALYTICS_SCRIPT_URL).toBe("https://s.lilstts.com/deco.js");
  });
});
