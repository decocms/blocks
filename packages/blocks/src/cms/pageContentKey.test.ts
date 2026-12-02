import { beforeEach, describe, expect, it } from "vitest";
import { setBlocks, withBlocksOverride } from "./loader";
import { pageContentKey } from "./pageContentKey";

const PAGE = "website/pages/Page.tsx";

function decofile(edits: Record<string, unknown> = {}) {
  return {
    site: { __resolveType: "site/apps/site.ts", global: [{ __resolveType: "Header" }] },
    Header: { __resolveType: "site/sections/Header.tsx", text: "h1" },
    Shelf: { __resolveType: "site/sections/Shelf.tsx", title: "s1" },
    // Saved blocks that reach each other: the walk must stop.
    LoopA: { __resolveType: "site/loaders/a.ts", next: { __resolveType: "LoopB" } },
    LoopB: { __resolveType: "site/loaders/b.ts", next: { __resolveType: "LoopA" } },
    Orphan: { __resolveType: "site/loaders/config.ts", value: 1 },
    "pages-home": { __resolveType: PAGE, path: "/", sections: [{ __resolveType: "Shelf" }] },
    "pages-pdp": {
      __resolveType: PAGE,
      path: "/:slug/p",
      sections: [{ __resolveType: "site/sections/Pdp.tsx", loader: { __resolveType: "LoopA" } }],
    },
    ...edits,
  };
}

let revision = 0;
const publish = (edits?: Record<string, unknown>) => setBlocks(decofile(edits), `r${++revision}`);

beforeEach(() => publish());

describe("pageContentKey", () => {
  it("is stable while nothing the page reaches changes", () => {
    const home = pageContentKey("/");
    const pdp = pageContentKey("/vestido/p");
    publish({ "pages-pdp": { ...decofile()["pages-pdp"], seo: { title: "x" } } });
    expect(pageContentKey("/")).toBe(home);
    expect(pageContentKey("/vestido/p")).not.toBe(pdp);
  });

  it("follows references transitively, through cycles", () => {
    const pdp = pageContentKey("/vestido/p");
    const home = pageContentKey("/");
    publish({
      LoopB: { __resolveType: "site/loaders/b.ts", next: { __resolveType: "LoopA" }, x: 2 },
    });
    expect(pageContentKey("/vestido/p")).not.toBe(pdp);
    expect(pageContentKey("/")).toBe(home);
  });

  it("changes for every page when a global block changes", () => {
    const home = pageContentKey("/");
    const pdp = pageContentKey("/vestido/p");
    publish({ Header: { __resolveType: "site/sections/Header.tsx", text: "h2" } });
    expect(pageContentKey("/")).not.toBe(home);
    expect(pageContentKey("/vestido/p")).not.toBe(pdp);

    const home2 = pageContentKey("/");
    publish({
      Header: { __resolveType: "site/sections/Header.tsx", text: "h2" },
      Orphan: { value: 2 },
    });
    expect(pageContentKey("/")).not.toBe(home2);
  });

  it("sees a decofile mutated in place and set again", () => {
    const blocks = decofile();
    setBlocks(blocks, `r${++revision}`);
    const home = pageContentKey("/");
    (blocks.Shelf as Record<string, unknown>).title = "s2";
    setBlocks(blocks, `r${++revision}`);
    expect(pageContentKey("/")).not.toBe(home);
  });

  it("falls back to the revision with no page for the path", () => {
    expect(pageContentKey("/busca")).toBe(`rev:r${revision}`);
  });

  it("falls back to the revision under a draft or admin override", () => {
    const published = pageContentKey("/");
    const scoped = withBlocksOverride({ Shelf: { title: "draft" } }, () => pageContentKey("/"));
    expect(scoped).toBe(`rev:r${revision}`);
    expect(pageContentKey("/")).toBe(published);
  });
});
