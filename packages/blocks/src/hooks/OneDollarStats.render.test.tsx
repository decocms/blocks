// @vitest-environment node
//
// Server rendering of the tracker: the env gate, the layout double-mount guard, and the
// "a tracker rendered" signal the runtime no-pageviews check reads. `node`, not jsdom, because
// that signal is only raised where `window` is undefined — i.e. on the server.
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { __resetPageviewGuardForTests, noPageviewsMessage } from "../sdk/pageviewGuard";
import OneDollarStats, {
  FrameworkOneDollarStats,
  OneDollarStatsMountedByLayout,
} from "./OneDollarStats";

const ENV = { ...process.env };
const TAG = 'id="onedollarstats-tracker"';

beforeEach(() => {
  __resetPageviewGuardForTests();
  delete process.env.ONEDOLLAR_ENABLED;
  delete process.env.ONEDOLLAR_COLLECTOR;
  delete process.env.ONEDOLLAR_STATIC_SCRIPT;
  delete process.env.DECO_ANALYTICS_SITE_KEY;
  delete process.env.DECO_ANALYTICS_ENABLED;
});
afterEach(() => {
  process.env = { ...ENV };
});

const count = (html: string) => html.split(TAG).length - 1;

describe("OneDollarStats (server render)", () => {
  it("renders the tracker by default, unchanged", () => {
    const html = renderToStaticMarkup(h(OneDollarStats));
    // (React 19 emits the async <script> resource ahead of the links.)
    expect(html).toBe(
      '<script id="onedollarstats-tracker" data-autocollect="false" data-hash-routing="true" ' +
        'data-url="https://d.lilstts.com/events" src="https://s.lilstts.com/deco.js" async=""></script>' +
        '<link rel="dns-prefetch" href="https://d.lilstts.com/events"/>' +
        '<link rel="preconnect" href="https://d.lilstts.com/events" crossorigin="anonymous"/>',
    );
  });

  it("ONEDOLLAR_ENABLED=false still turns it off — read at render, not at import", () => {
    process.env.ONEDOLLAR_ENABLED = "false";
    expect(renderToStaticMarkup(h(OneDollarStats))).toBe("");
    expect(renderToStaticMarkup(h(FrameworkOneDollarStats))).toBe("");
  });

  it("honours ONEDOLLAR_COLLECTOR / ONEDOLLAR_STATIC_SCRIPT and props over env", () => {
    process.env.ONEDOLLAR_COLLECTOR = "https://c.example/events";
    process.env.ONEDOLLAR_STATIC_SCRIPT = "https://c.example/s.js";
    expect(renderToStaticMarkup(h(OneDollarStats))).toContain('src="https://c.example/s.js"');
    expect(
      renderToStaticMarkup(h(OneDollarStats, { staticScriptUrl: "https://p.example/s.js" })),
    ).toContain('src="https://p.example/s.js"');
  });

  it("a hand-mounted tracker under a layout that renders its own yields: one tag, any depth", () => {
    const Wrapper = ({ children }: { children?: unknown }) => h("div", null, children as never);
    const html = renderToStaticMarkup(
      h(
        "body",
        null,
        h(FrameworkOneDollarStats),
        h(
          OneDollarStatsMountedByLayout,
          null,
          h(OneDollarStats),
          h(Wrapper, null, h(OneDollarStats)),
        ),
      ),
    );
    expect(count(html)).toBe(1);
  });

  it("without the layout scope, a hand-mounted tracker renders as before", () => {
    expect(count(renderToStaticMarkup(h("body", null, h(OneDollarStats))))).toBe(1);
  });

  it("tells the no-pageviews check that a tracker rendered", () => {
    expect(noPageviewsMessage("shop.example.com")).not.toBeNull();
    renderToStaticMarkup(h(OneDollarStats));
    expect(noPageviewsMessage("shop.example.com")).toBeNull();
  });

  it("does not raise that signal when ONEDOLLAR_ENABLED=false (nothing rendered)", () => {
    process.env.ONEDOLLAR_ENABLED = "false";
    renderToStaticMarkup(h(OneDollarStats));
    expect(noPageviewsMessage("shop.example.com")).not.toBeNull();
  });
});
