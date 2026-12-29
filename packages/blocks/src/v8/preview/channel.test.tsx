// @vitest-environment jsdom
import { gzipSync } from "node:zlib";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_STUDIO_ORIGINS,
  defineStudioModule,
  MCP_APP_SANDBOX_ORIGIN,
  type StudioChannelContext,
} from "../../protocol/channel.ts";
import { STUDIO_CHANNEL_SCRIPT, StudioChannel } from "./StudioChannel.ts";

const STUDIO = "https://studio.decocms.com";
const STAGING = "https://studio-stg.decocms.com";
/** What a binding passes by default: Studio's production and staging origins. */
const ORIGINS = [STUDIO, STAGING];
const MODULE = `${STUDIO}/_modules/v1/wireframe.js`;
/** An MCP app in deco.chat's sandbox; the label changes. */
const APP = "https://0a1b-2c3d.apps.decocms.com";
const EDITOR = "https://editor.decocms.com";

type Importer = (url: string) => Promise<unknown>;
const G = globalThis as { __decoTestImport?: Importer; __decoTestAncestors?: unknown };

/**
 * Runs the bootstrap the way a browser does: the server-rendered script as
 * `document.currentScript`, its text evaluated once, with `import()` routed
 * to `importer` (jsdom can't fetch a module) and `location.ancestorOrigins`
 * to `ancestors` (jsdom has none, as a browser that doesn't name the parent).
 */
function mount(
  studioOrigins: readonly string[],
  framed: boolean,
  importer: Importer = vi.fn(),
  ancestors?: string[],
  referrer = "",
) {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(<StudioChannel studioOrigins={studioOrigins} />);
  const script = host.querySelector("script") as HTMLScriptElement;
  document.body.appendChild(host);
  const realParent = window.parent;
  const frame = framed ? document.createElement("iframe") : null;
  if (frame) document.body.appendChild(frame);
  const parent = (frame?.contentWindow ?? window) as Window;
  const posted = vi.spyOn(parent, "postMessage").mockImplementation(() => {});
  if (framed) Object.defineProperty(window, "parent", { value: parent, configurable: true });
  const listeners: EventListener[] = [];
  const add = window.addEventListener.bind(window);
  const spy = vi.spyOn(window, "addEventListener").mockImplementation((t, l, o) => {
    listeners.push(l as EventListener);
    add(t, l, o);
  });
  G.__decoTestImport = importer;
  G.__decoTestAncestors = ancestors;
  const source = STUDIO_CHANNEL_SCRIPT.replace(
    "import(h)",
    "globalThis.__decoTestImport(h)",
  ).replace("w.location.ancestorOrigins", "globalThis.__decoTestAncestors");
  expect(source).not.toContain("import(h)");
  expect(source).not.toContain("location.ancestorOrigins");
  Object.defineProperty(document, "currentScript", { value: script, configurable: true });
  const referred = vi.spyOn(document, "referrer", "get").mockReturnValue(referrer);
  try {
    new Function(source)();
  } finally {
    referred.mockRestore();
    Object.defineProperty(document, "currentScript", { value: null, configurable: true });
    spy.mockRestore();
  }
  const post = (data: unknown, origin = STUDIO, from: Window | null = parent) =>
    window.dispatchEvent(new MessageEvent("message", { data, origin, source: from }));
  const unmount = () => {
    for (const l of listeners) window.removeEventListener("message", l);
    Object.defineProperty(window, "parent", { value: realParent, configurable: true });
    delete (window as { __decoStudioChannel?: boolean }).__decoStudioChannel;
    posted.mockRestore();
    frame?.remove();
    host.remove();
  };
  return { posted, post, listeners, unmount };
}

const READY = { type: "deco:ready" };

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("StudioChannel", () => {
  let unmount: (() => void) | undefined;
  afterEach(() => {
    unmount?.();
    unmount = undefined;
    delete G.__decoTestImport;
    delete G.__decoTestAncestors;
    vi.restoreAllMocks();
  });

  it("renders one static script; Studio's origins are an attribute, normalized, invalid ones dropped", () => {
    const html = renderToStaticMarkup(
      <StudioChannel studioOrigins={[`${STUDIO}/`, STAGING, STUDIO]} nonce="n0" />,
    );
    const host = document.createElement("div");
    host.innerHTML = html;
    expect(host.children).toHaveLength(1);
    const script = host.querySelector("script") as HTMLScriptElement;
    expect(JSON.parse(script.getAttribute("data-studio-origins") ?? "")).toEqual(ORIGINS);
    expect(script.getAttribute("nonce")).toBe("n0");
    expect(script.textContent).toBe(STUDIO_CHANNEL_SCRIPT);
    const bad = [
      "",
      "studio.decocms.com",
      "https://studio.decocms.com/x",
      "https://*.decocms.com",
      "javascript:x",
      "'unsafe-inline'",
    ];
    const off = renderToStaticMarkup(<StudioChannel studioOrigins={bad} />);
    expect(off).toContain('data-studio-origins="[]"');
    const other = renderToStaticMarkup(
      <StudioChannel studioOrigins={["http://localhost:4000", ...bad]} />,
    );
    expect(other).toContain('data-studio-origins="[&quot;http://localhost:4000&quot;]"');
    expect(other.slice(other.indexOf(">"))).toBe(html.slice(html.indexOf(">")));
  });

  it("posts deco:ready to each trusted origin as the targetOrigin (the browser drops the others)", () => {
    const page = mount(ORIGINS, true);
    unmount = page.unmount;
    expect(page.posted.mock.calls).toEqual([
      [READY, STUDIO],
      [READY, STAGING],
    ]);
  });

  it("where the browser names the parent's origin, posts deco:ready to it alone, and only if trusted", () => {
    const staging = mount(ORIGINS, true, vi.fn(), [STAGING, "https://elsewhere.example"]);
    expect(staging.posted.mock.calls).toEqual([[READY, STAGING]]);
    staging.unmount();
    const evil = mount(ORIGINS, true, vi.fn(), ["https://evil.example"]);
    unmount = evil.unmount;
    expect(evil.posted).not.toHaveBeenCalled();
  });

  it("framed by Studio: posts deco:ready, loads the module, then relays messages both ways", async () => {
    const received: unknown[] = [];
    let channel: StudioChannelContext | undefined;
    const start = vi.fn(
      defineStudioModule((context) => {
        channel = context;
        context.on((message) => received.push(message));
      }),
    );
    const importer = vi.fn(async () => ({ default: start }));
    const page = mount(ORIGINS, true, importer);
    unmount = page.unmount;
    page.posted.mockClear();

    page.post({ type: "deco:load", url: MODULE });
    await flush();
    expect(importer).toHaveBeenCalledWith(MODULE);
    expect(start).toHaveBeenCalledTimes(1);
    expect(channel?.studioOrigin).toBe(STUDIO);
    expect(channel?.url).toBe(MODULE);
    expect(page.posted.mock.calls.at(-1)).toEqual([{ type: "deco:loaded", url: MODULE }, STUDIO]);

    // Module messages reach the module; the channel's own (deco:*) never do.
    page.post({ type: "wireframe:select", id: "s1" });
    page.post({ type: "deco:ready" });
    expect(received).toEqual([{ type: "wireframe:select", id: "s1" }]);
    channel?.send({ type: "wireframe:hovered" });
    expect(page.posted.mock.calls.at(-1)).toEqual([{ type: "wireframe:hovered" }, STUDIO]);
  });

  it("a listener can unsubscribe, and one that throws doesn't stop the others", async () => {
    const seen: string[] = [];
    let off: (() => void) | undefined;
    const importer = vi.fn(async () => ({
      default: (context: StudioChannelContext) => {
        off = context.on(() => seen.push("a"));
        context.on(() => {
          throw new Error("boom");
        });
        context.on(() => seen.push("c"));
      },
    }));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const page = mount(ORIGINS, true, importer);
    unmount = page.unmount;
    page.post({ type: "deco:load", url: MODULE });
    await flush();
    page.post({ type: "x" });
    off?.();
    page.post({ type: "x" });
    expect(seen).toEqual(["a", "c", "c"]);
    expect(error).toHaveBeenCalledTimes(2);
  });

  it("ignores a message whose event.origin isn't exactly one of the trusted origins", async () => {
    const importer = vi.fn(async () => ({ default: () => {} }));
    const page = mount(ORIGINS, true, importer);
    unmount = page.unmount;
    page.posted.mockClear();
    for (const origin of [
      "https://evil.example",
      "https://decocms.com",
      "https://admin.decocms.com",
      "http://studio.decocms.com",
      "https://studio.decocms.com:8443",
      "https://studio.decocms.com/",
      "https://studio.decocms.com.evil.example",
      "null",
      "",
    ]) {
      page.post({ type: "deco:load", url: MODULE }, origin);
    }
    await flush();
    expect(importer).not.toHaveBeenCalled();
    expect(page.posted).not.toHaveBeenCalled();
  });

  it("a list that names only production ignores staging; one replaced by the binding trusts only its own", async () => {
    const importer = vi.fn(async () => ({ default: () => {} }));
    const prod = mount([STUDIO], true, importer);
    expect(prod.posted.mock.calls).toEqual([[READY, STUDIO]]);
    prod.post({ type: "deco:load", url: `${STAGING}/_modules/v1/wireframe.js` }, STAGING);
    await flush();
    expect(importer).not.toHaveBeenCalled();
    prod.unmount();

    const local = mount(["http://localhost:3000"], true, importer);
    unmount = local.unmount;
    expect(local.posted.mock.calls).toEqual([[READY, "http://localhost:3000"]]);
    local.post({ type: "deco:load", url: MODULE }, STUDIO);
    local.post({ type: "deco:load", url: "http://localhost:3000/m.js" }, "http://localhost:3000");
    await flush();
    expect(importer.mock.calls).toEqual([["http://localhost:3000/m.js"]]);
  });

  it("loads a module from any origin of the list, and binds it to the origin of the message that asked", async () => {
    const seen: unknown[] = [];
    let channel: StudioChannelContext | undefined;
    const importer = vi.fn(async () => ({
      default: (context: StudioChannelContext) => {
        channel = context;
        context.on((m) => seen.push(m));
      },
    }));
    const page = mount(ORIGINS, true, importer);
    unmount = page.unmount;
    // The list is one trust: a parent at one of its origins may name a module on another.
    page.post({ type: "deco:load", url: MODULE }, STAGING);
    await flush();
    expect(importer.mock.calls).toEqual([[MODULE]]);
    expect(channel?.studioOrigin).toBe(STAGING);
    expect(channel?.url).toBe(MODULE);
    page.post({ type: "wireframe:select", id: "prod" }, STUDIO);
    expect(seen).toEqual([]);
    page.unmount();
  });

  it("the module hears and answers only the origin that asked for it", async () => {
    const seen: unknown[] = [];
    let channel: StudioChannelContext | undefined;
    const importer = vi.fn(async () => ({
      default: (context: StudioChannelContext) => {
        channel = context;
        context.on((m) => seen.push(m));
      },
    }));
    const page = mount(ORIGINS, true, importer);
    unmount = page.unmount;
    page.posted.mockClear();
    const staged = `${STAGING}/_modules/v1/wireframe.js`;
    page.post({ type: "deco:load", url: staged }, STAGING);
    await flush();
    expect(importer.mock.calls).toEqual([[staged]]);
    expect(channel?.studioOrigin).toBe(STAGING);
    expect(page.posted.mock.calls).toEqual([[{ type: "deco:loaded", url: staged }, STAGING]]);
    channel?.send({ type: "wireframe:hovered" });
    expect(page.posted.mock.calls.at(-1)).toEqual([{ type: "wireframe:hovered" }, STAGING]);
    // The module hears its own origin only.
    page.post({ type: "wireframe:select", id: "prod" }, STUDIO);
    page.post({ type: "wireframe:select", id: "stg" }, STAGING);
    expect(seen).toEqual([{ type: "wireframe:select", id: "stg" }]);
  });

  it("ignores a Studio-origin message that doesn't come from the parent window", async () => {
    const importer = vi.fn(async () => ({ default: () => {} }));
    const page = mount(ORIGINS, true, importer);
    unmount = page.unmount;
    page.post({ type: "deco:load", url: MODULE }, STUDIO, window);
    page.post({ type: "deco:load", url: MODULE }, STUDIO, null);
    await flush();
    expect(importer).not.toHaveBeenCalled();
  });

  it("ignores a module URL on any other origin, or one that isn't an absolute URL", async () => {
    const importer = vi.fn(async () => ({ default: () => {} }));
    const page = mount(ORIGINS, true, importer);
    unmount = page.unmount;
    for (const url of [
      "https://evil.example/wireframe.js",
      "https://studio.decocms.com.evil.example/x.js",
      "http://studio.decocms.com/x.js",
      "//evil.example/x.js",
      "/_modules/v1/wireframe.js",
      "data:text/javascript,alert(1)",
      "javascript:alert(1)",
      42,
      undefined,
    ]) {
      page.post({ type: "deco:load", url });
    }
    page.post(null);
    page.post("deco:load");
    await flush();
    expect(importer).not.toHaveBeenCalled();
    expect(page.posted).toHaveBeenCalledTimes(ORIGINS.length);
  });

  it("does nothing when the page isn't framed", async () => {
    const importer = vi.fn(async () => ({ default: () => {} }));
    const page = mount(ORIGINS, false, importer);
    unmount = page.unmount;
    expect(page.listeners).toEqual([]);
    expect(page.posted).not.toHaveBeenCalled();
    page.post({ type: "deco:load", url: MODULE }, STUDIO, window);
    await flush();
    expect(importer).not.toHaveBeenCalled();
  });

  it("does nothing with no valid Studio origin", () => {
    const page = mount(["not an origin", "https://*.decocms.com"], true);
    unmount = page.unmount;
    expect(page.listeners).toEqual([]);
    expect(page.posted).not.toHaveBeenCalled();
  });

  it("loads each URL once; a failed load is reported and may be retried", async () => {
    const start = vi.fn();
    let fail = true;
    const importer = vi.fn(async (url: string): Promise<unknown> => {
      if (url.endsWith("broken.js") && fail) throw new Error("404");
      return { default: start };
    });
    const page = mount(ORIGINS, true, importer);
    unmount = page.unmount;
    page.post({ type: "deco:load", url: MODULE });
    page.post({ type: "deco:load", url: MODULE });
    await flush();
    page.post({ type: "deco:load", url: MODULE });
    await flush();
    expect(importer).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);

    const broken = `${STUDIO}/_modules/v1/broken.js`;
    page.post({ type: "deco:load", url: broken });
    await flush();
    expect(page.posted.mock.calls.at(-1)).toEqual([
      { type: "deco:load-error", url: broken, message: "404" },
      STUDIO,
    ]);
    fail = false;
    page.post({ type: "deco:load", url: broken });
    await flush();
    expect(page.posted.mock.calls.at(-1)).toEqual([{ type: "deco:loaded", url: broken }, STUDIO]);

    // A module with no default export is a load error too.
    const empty = `${STUDIO}/_modules/v1/empty.js`;
    importer.mockImplementationOnce(async () => ({}));
    page.post({ type: "deco:load", url: empty });
    await flush();
    expect(page.posted.mock.calls.at(-1)?.[0]).toMatchObject({ type: "deco:load-error" });
  });

  it("runs once when rendered twice", async () => {
    const page = mount(ORIGINS, true);
    unmount = page.unmount;
    const script = document.createElement("script");
    script.setAttribute("data-studio-origins", JSON.stringify(ORIGINS));
    Object.defineProperty(document, "currentScript", { value: script, configurable: true });
    new Function(STUDIO_CHANNEL_SCRIPT)();
    Object.defineProperty(document, "currentScript", { value: null, configurable: true });
    expect(page.posted).toHaveBeenCalledTimes(ORIGINS.length);
  });

  it("stays small: it ships inline in every page, production included", () => {
    // 1.6 kB raw, about 0.8 kB gzipped, in each page's HTML; no client JS.
    expect(STUDIO_CHANNEL_SCRIPT.length).toBeLessThan(1700);
    expect(gzipSync(STUDIO_CHANNEL_SCRIPT).length).toBeLessThan(880);
  });

  describe("an MCP app in deco.chat's sandbox (https://<label>.apps.decocms.com)", () => {
    const LOOK_ALIKES = [
      "https://apps.decocms.com",
      "https://apps.decocms.com.evil.test",
      "https://a.apps.decocms.com.evil.test",
      "https://a.appsxdecocms.com",
      "https://a.apps.decocms.comx",
      "https://evilapps.decocms.com",
      "https://a.b.apps.decocms.com",
      "http://a.apps.decocms.com",
      "https://a.apps.decocms.com:8443",
      "https://a.apps.decocms.com/",
      "https://a.apps.decocms.com\n",
      "https://evil.test/https://a.apps.decocms.com",
      "https://evil.test#.apps.decocms.com",
      "null",
      "",
    ];

    it("one rule, in the protocol and in the page's script", () => {
      expect(MCP_APP_SANDBOX_ORIGIN.flags).toBe("");
      expect(STUDIO_CHANNEL_SCRIPT).toContain(`${MCP_APP_SANDBOX_ORIGIN}.test(`);
      expect(MCP_APP_SANDBOX_ORIGIN.test(APP)).toBe(true);
      for (const origin of LOOK_ALIKES) {
        expect(MCP_APP_SANDBOX_ORIGIN.test(origin), origin).toBe(false);
      }
      // None of the origins a page loads code from is a sandbox.
      for (const origin of DEFAULT_STUDIO_ORIGINS) {
        expect(MCP_APP_SANDBOX_ORIGIN.test(origin), origin).toBe(false);
      }
    });

    it("connects: ready, a module from deco Editor, messages both ways", async () => {
      const seen: unknown[] = [];
      let channel: StudioChannelContext | undefined;
      const importer = vi.fn(async () => ({
        default: (context: StudioChannelContext) => {
          channel = context;
          context.on((m) => seen.push(m));
        },
      }));
      const page = mount(DEFAULT_STUDIO_ORIGINS, true, importer, [APP, "https://chat.example"]);
      unmount = page.unmount;
      expect(page.posted.mock.calls).toEqual([[READY, APP]]);
      const url = `${EDITOR}/studio-modules/v1/wireframe.js`;
      page.post({ type: "deco:load", url }, APP);
      await flush();
      expect(importer.mock.calls).toEqual([[url]]);
      expect(page.posted.mock.calls.at(-1)).toEqual([{ type: "deco:loaded", url }, APP]);
      expect(channel?.studioOrigin).toBe(APP);
      page.post({ type: "wireframe:activate" }, APP);
      // Another app's message, or Studio's, isn't this module's.
      page.post({ type: "wireframe:deactivate" }, "https://other.apps.decocms.com");
      page.post({ type: "wireframe:deactivate" }, STUDIO);
      expect(seen).toEqual([{ type: "wireframe:activate" }]);
      channel?.send({ type: "wireframe:hover" });
      expect(page.posted.mock.calls.at(-1)).toEqual([{ type: "wireframe:hover" }, APP]);
    });

    it("never makes the page run its own code: modules load only from the exact list", async () => {
      const importer = vi.fn(async () => ({ default: () => {} }));
      const page = mount(DEFAULT_STUDIO_ORIGINS, true, importer, [APP]);
      unmount = page.unmount;
      page.posted.mockClear();
      const urls = [
        `${APP}/evil.js`,
        "https://other.apps.decocms.com/evil.js",
        "https://admin.decocms.com/x.js",
        "https://evil.test/evil.js",
        `${EDITOR}.evil.test/x.js`,
        `${EDITOR}:8443/x.js`,
        `https://editor.decocms.com@evil.test/x.js`,
        "http://editor.decocms.com/x.js",
        "data:text/javascript,alert(1)",
        // Its origin is the one in the URL.
        `blob:${EDITOR}/0b7e`,
        "javascript:alert(1)",
        "/x.js",
      ];
      for (const url of urls) page.post({ type: "deco:load", url }, APP);
      await flush();
      expect(importer).not.toHaveBeenCalled();
      expect(page.posted).not.toHaveBeenCalled();
    });

    it("no trusted parent brings a module from the sandbox either", async () => {
      const importer = vi.fn(async () => ({ default: () => {} }));
      const page = mount(DEFAULT_STUDIO_ORIGINS, true, importer, [EDITOR]);
      unmount = page.unmount;
      page.post({ type: "deco:load", url: `${APP}/evil.js` }, EDITOR);
      await flush();
      expect(importer).not.toHaveBeenCalled();
    });

    it("an origin that only looks like it gets no ready and loads nothing", async () => {
      const importer = vi.fn(async () => ({ default: () => {} }));
      for (const origin of LOOK_ALIKES) {
        const page = mount(DEFAULT_STUDIO_ORIGINS, true, importer, [origin]);
        page.post({ type: "deco:load", url: `${EDITOR}/studio-modules/v1/x.js` }, origin);
        await flush();
        expect(page.posted, origin).not.toHaveBeenCalled();
        page.unmount();
      }
      expect(importer).not.toHaveBeenCalled();
    });

    it("ignores the sandbox's message when it doesn't come from the parent window", async () => {
      const importer = vi.fn(async () => ({ default: () => {} }));
      const page = mount(DEFAULT_STUDIO_ORIGINS, true, importer, [APP]);
      unmount = page.unmount;
      page.post({ type: "deco:load", url: `${EDITOR}/studio-modules/v1/x.js` }, APP, window);
      page.post({ type: "deco:load", url: `${EDITOR}/studio-modules/v1/x.js` }, APP, null);
      await flush();
      expect(importer).not.toHaveBeenCalled();
    });

    it("where the browser doesn't name the parent, the referrer does, only for the sandbox", () => {
      const all = DEFAULT_STUDIO_ORIGINS.map((origin) => [READY, origin]);
      const cases: [string, unknown[]][] = [
        [`${APP}/`, [...all, [READY, APP]]],
        [`${APP}/app.html?x=1`, [...all, [READY, APP]]],
        [`${EDITOR}/`, all],
        ["https://a.apps.decocms.com.evil.test/", all],
        ["https://evil.test/https://a.apps.decocms.com", all],
        ["", all],
      ];
      for (const [referrer, expected] of cases) {
        const page = mount(DEFAULT_STUDIO_ORIGINS, true, vi.fn(), undefined, referrer);
        expect(page.posted.mock.calls, referrer).toEqual(expected);
        page.unmount();
      }
      // A named parent wins: the referrer is a page's previous address, not proof.
      const named = mount(DEFAULT_STUDIO_ORIGINS, true, vi.fn(), ["https://evil.test"], `${APP}/`);
      unmount = named.unmount;
      expect(named.posted).not.toHaveBeenCalled();
    });

    it("an empty list turns the channel off for the sandbox too", async () => {
      const importer = vi.fn(async () => ({ default: () => {} }));
      const page = mount([], true, importer, [APP], `${APP}/`);
      unmount = page.unmount;
      page.post({ type: "deco:load", url: `${EDITOR}/studio-modules/v1/x.js` }, APP);
      await flush();
      expect(page.listeners).toEqual([]);
      expect(page.posted).not.toHaveBeenCalled();
      expect(importer).not.toHaveBeenCalled();
    });

    it("a list the binding replaced still lets it connect, and loads modules from that list alone", async () => {
      const importer = vi.fn(async () => ({ default: () => {} }));
      const page = mount(["http://localhost:3000"], true, importer, [APP]);
      unmount = page.unmount;
      expect(page.posted.mock.calls).toEqual([[READY, APP]]);
      const local = "http://localhost:3000/studio-modules/v1/m.js";
      for (const url of [`${APP}/x.js`, `${EDITOR}/studio-modules/v1/m.js`, local]) {
        page.post({ type: "deco:load", url }, APP);
      }
      await flush();
      expect(importer.mock.calls).toEqual([[local]]);
    });

    it("may name only Studio's built modules, not another file on a trusted origin", async () => {
      const importer = vi.fn(async () => ({ default: () => {} }));
      const page = mount(DEFAULT_STUDIO_ORIGINS, true, importer, [APP]);
      unmount = page.unmount;
      page.posted.mockClear();
      const paths = [
        "/api/acme/fs/files/read?path=evil.js",
        "/api/acme/fs/files/read?path=/studio-modules/v1/wireframe.js",
        "/api/x.js#/studio-modules/v1/wireframe.js",
        "/studio-modules/../api/acme/fs/files/read?path=evil.js",
        "/studio-modules/%2e%2e/api/acme/fs/files/read?path=evil.js",
        "/studio-modules/..%2fapi/evil.js",
        "/studio-modules/..\\api/evil.js",
        "/x/studio-modules/v1/wireframe.js",
        "//studio-modules/v1/wireframe.js",
        "/studio-modules",
        "/studio-modules/",
        "/studio-modules-evil/x.js",
      ];
      for (const origin of DEFAULT_STUDIO_ORIGINS) {
        for (const path of paths) page.post({ type: "deco:load", url: origin + path }, APP);
      }
      await flush();
      expect(importer).not.toHaveBeenCalled();
      expect(page.posted).not.toHaveBeenCalled();
      const url = `${STUDIO}/studio-modules/v1/html-swap.js?build=1`;
      page.post({ type: "deco:load", url }, APP);
      await flush();
      expect(importer.mock.calls).toEqual([[url]]);
    });
  });
});
