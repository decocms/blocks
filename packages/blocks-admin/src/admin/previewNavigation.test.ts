// @vitest-environment node

import { registerSection, setBlocks } from "@decocms/blocks/cms";
import { createElement } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import { isTopLevelPreviewNavigation } from "./previewNavigation";
import { handleRender } from "./render";

const RAW = "site/sections/Raw.tsx";
const MARKER = '<b id="xss-marker">x</b>';

beforeEach(() => {
  setBlocks({});
  // A section that writes a prop as HTML, like a rich-text field.
  registerSection(RAW, async () => ({
    default: ({ html }: { html?: string }) =>
      createElement("div", { dangerouslySetInnerHTML: { __html: html ?? "" } }),
  }));
});

function previewRequest(headers: Record<string, string>, base = "/live/previews/") {
  const props = encodeURIComponent(JSON.stringify({ html: MARKER }));
  return new Request(`https://store.example${base}${encodeURIComponent(RAW)}?props=${props}`, {
    headers,
  });
}

describe("handleRender top-level navigation guard", () => {
  it.each([
    ["cross-site link", { "sec-fetch-dest": "document", "sec-fetch-site": "cross-site" }],
    ["same-site link", { "sec-fetch-dest": "document", "sec-fetch-site": "same-site" }],
    ["typed in the address bar", { "sec-fetch-dest": "document", "sec-fetch-site": "none" }],
    ["<object>", { "sec-fetch-dest": "object", "sec-fetch-site": "cross-site" }],
    ["<embed>", { "sec-fetch-dest": "embed", "sec-fetch-site": "cross-site" }],
  ])("refuses a %s before rendering the props", async (_, headers) => {
    const res = await handleRender(previewRequest(headers));
    expect(res.status).toBe(403);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).not.toContain(MARKER);
  });

  it("refuses on the /deco/render path too", async () => {
    const res = await handleRender(
      previewRequest(
        { "sec-fetch-dest": "document", "sec-fetch-site": "cross-site" },
        "/deco/render/",
      ),
    );
    expect(res.status).toBe(403);
  });

  it.each([
    ["the admin iframe", { "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" }],
    ["a frame", { "sec-fetch-dest": "frame", "sec-fetch-site": "cross-site" }],
    ["fetch()", { "sec-fetch-dest": "empty", "sec-fetch-site": "cross-site" }],
    ["a same-origin navigation", { "sec-fetch-dest": "document", "sec-fetch-site": "same-origin" }],
    ["a caller without Fetch Metadata", {}],
  ])("still renders for %s", async (_, headers) => {
    const res = await handleRender(previewRequest(headers));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(MARKER);
  });

  it("only looks at Sec-Fetch-Dest and Sec-Fetch-Site", () => {
    expect(isTopLevelPreviewNavigation(new Request("https://store.example/"))).toBe(false);
  });
});
