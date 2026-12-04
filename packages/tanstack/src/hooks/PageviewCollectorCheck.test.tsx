// @vitest-environment node
import { __resetPageviewGuardForTests } from "@decocms/blocks/sdk/pageviewGuard";
import { RequestContext } from "@decocms/blocks/sdk/requestContext";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PageviewCollectorCheck } from "./PageviewCollectorCheck";

const ENV = { ...process.env };
beforeEach(() => {
  __resetPageviewGuardForTests();
  delete process.env.DECO_ANALYTICS_SITE_KEY;
  delete process.env.DECO_ANALYTICS_ENABLED;
  delete process.env.DECO_ANALYTICS_FIRST_PARTY;
  delete process.env.DECO_ANALYTICS_ORIGIN;
});
afterEach(() => {
  process.env = { ...ENV };
  vi.restoreAllMocks();
});

const renderAt = (url?: string) =>
  url
    ? RequestContext.run(new Request(url), () => renderToStaticMarkup(h(PageviewCollectorCheck)))
    : renderToStaticMarkup(h(PageviewCollectorCheck));

describe("PageviewCollectorCheck", () => {
  it("renders nothing and warns once on a real host with no collector", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(renderAt("https://shop.example.com/")).toBe("");
    expect(renderAt("https://shop.example.com/p")).toBe("");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("shop.example.com");
  });
  it("silent on localhost, outside a request scope, with a key, or opted out", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    renderAt("http://localhost:5173/");
    renderAt();
    process.env.DECO_ANALYTICS_SITE_KEY = "dq_k";
    renderAt("https://shop.example.com/");
    delete process.env.DECO_ANALYTICS_SITE_KEY;
    process.env.DECO_ANALYTICS_ENABLED = "false";
    renderAt("https://shop.example.com/");
    expect(warn).not.toHaveBeenCalled();
  });
});
