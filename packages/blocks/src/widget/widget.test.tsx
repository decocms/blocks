// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WIDGET_MESSAGE, WIDGET_NAME_PATTERN } from "../protocol/widget.ts";
import { defineWidget, type WidgetProps } from "./define.ts";
import { WidgetHost } from "./WidgetHost.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EDITOR = "https://editor.decocms.com";
const STUDIO = "https://studio.decocms.com";
/** What a binding passes by default (`studioOrigins()`). */
const ORIGINS = [STUDIO, "https://studio-stg.decocms.com", EDITOR];

type Pin = { x: number; y: number };
let latest: WidgetProps<Pin[]> | undefined;
const hotspots = defineWidget<Pin[]>((props) => {
  latest = props;
  return <output>{JSON.stringify(props.value ?? null)}</output>;
});
const WIDGETS = { hotspots };

const READY = { type: WIDGET_MESSAGE.ready, version: 1, name: "hotspots" };
const init = (value: unknown, extra: Record<string, unknown> = {}) => ({
  type: WIDGET_MESSAGE.init,
  version: 1,
  value,
  schema: { type: "array" },
  locale: "pt-BR",
  readOnly: false,
  ...extra,
});

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  latest = undefined;
  vi.restoreAllMocks();
});

/**
 * Renders `WidgetHost` in a page that is framed (its `window.parent` an
 * iframe's window standing in for the editor) or not, with
 * `location.ancestorOrigins` set to `ancestors` (jsdom has none, as Firefox).
 */
function mount(
  props: { name?: string; trustedOrigins?: readonly string[] },
  { framed = true, ancestors }: { framed?: boolean; ancestors?: string[] } = {},
) {
  const realParent = window.parent;
  const frame = framed ? document.createElement("iframe") : null;
  if (frame) document.body.appendChild(frame);
  const parent = (frame?.contentWindow ?? window) as Window;
  const posted = vi.spyOn(parent, "postMessage").mockImplementation(() => {});
  if (framed)
    Object.defineProperty(window, "parent", {
      value: parent,
      configurable: true,
    });
  if (ancestors) {
    Object.defineProperty(window.location, "ancestorOrigins", {
      value: ancestors,
      configurable: true,
    });
  }
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  act(() =>
    root.render(
      <WidgetHost
        name={props.name ?? "hotspots"}
        widgets={WIDGETS}
        trustedOrigins={props.trustedOrigins ?? ORIGINS}
      />,
    ),
  );
  const send = (data: unknown, origin = EDITOR, source: Window | null = parent) =>
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data, origin, source }));
    });
  cleanup = () => {
    act(() => root.unmount());
    container.remove();
    Object.defineProperty(window, "parent", {
      value: realParent,
      configurable: true,
    });
    delete (window.location as { ancestorOrigins?: unknown }).ancestorOrigins;
    frame?.remove();
  };
  return { posted, send, container };
}

describe("WidgetHost", () => {
  it("renders an empty root on the server: only an effect can tell whether it's framed", () => {
    expect(
      renderToString(<WidgetHost name="hotspots" widgets={WIDGETS} trustedOrigins={ORIGINS} />),
    ).toBe('<div data-deco-widget="hotspots" style="display:flow-root"></div>');
  });

  it("not framed: a line saying to open it in the editor, nothing posted, no widget", () => {
    const page = mount({}, { framed: false });
    expect(page.container.textContent).toBe(
      "Open this page in the deco Editor to use this widget.",
    );
    expect(page.posted).not.toHaveBeenCalled();
    expect(latest).toBeUndefined();
  });

  it("framed: posts ready to each trusted origin as the targetOrigin (invalid ones dropped)", () => {
    const page = mount({
      trustedOrigins: [`${EDITOR}/`, STUDIO, "https://*.decocms.com", "x"],
    });
    expect(page.posted.mock.calls).toEqual([
      [READY, EDITOR],
      [READY, STUDIO],
    ]);
    expect(page.container.textContent).toBe("");
  });

  it("where the browser names the parent's origin, posts ready to it alone, and only if trusted", () => {
    const editor = mount({}, { ancestors: [EDITOR, "https://elsewhere.example"] });
    expect(editor.posted.mock.calls).toEqual([[READY, EDITOR]]);
    cleanup?.();
    // The Studio channel lets an MCP app's sandbox connect; a widget, which shows and edits content, doesn't.
    const app = mount({}, { ancestors: ["https://a.apps.decocms.com"] });
    app.send(init([{ x: 1, y: 1 }]), "https://a.apps.decocms.com");
    expect(app.posted).not.toHaveBeenCalled();
    cleanup?.();
    const evil = mount({}, { ancestors: ["https://evil.example"] });
    expect(evil.posted).not.toHaveBeenCalled();
    expect(evil.container.textContent).toBe(
      "Open this page in the deco Editor to use this widget.",
    );
  });

  it("no trusted origin: stays off", () => {
    const page = mount({ trustedOrigins: [] });
    expect(page.posted).not.toHaveBeenCalled();
    expect(page.container.textContent).toBe(
      "Open this page in the deco Editor to use this widget.",
    );
  });

  it("ready → init → change: renders the editor's value, then sends the whole new value and keeps it", () => {
    const page = mount({});
    page.send(init([{ x: 10, y: 20 }]));
    expect(page.container.textContent).toBe('[{"x":10,"y":20}]');
    expect(latest).toMatchObject({
      schema: { type: "array" },
      locale: "pt-BR",
      readOnly: false,
    });

    page.posted.mockClear();
    const next = [
      { x: 10, y: 20 },
      { x: 50.5, y: 75 },
    ];
    act(() => latest?.onChange(next));
    expect(page.posted.mock.calls).toEqual([
      [{ type: WIDGET_MESSAGE.change, value: next }, EDITOR],
    ]);
    expect(page.container.textContent).toBe(JSON.stringify(next));

    // A later init (the value changed outside the widget) replaces it.
    page.send(init([{ x: 1, y: 2 }], { locale: "en" }));
    expect(page.container.textContent).toBe('[{"x":1,"y":2}]');
    expect(latest?.locale).toBe("en");
  });

  it("an init with no value renders the widget with undefined", () => {
    const page = mount({});
    page.send(init(undefined));
    expect(page.container.textContent).toBe("null");
    expect(latest?.value).toBeUndefined();
  });

  it("ignores a message from another window, an untrusted origin or of another shape", () => {
    const page = mount({});
    const stranger = document.createElement("iframe");
    document.body.appendChild(stranger);
    try {
      page.send(init([{ x: 1, y: 1 }]), EDITOR, stranger.contentWindow);
      page.send(init([{ x: 1, y: 1 }]), EDITOR, window);
      page.send(init([{ x: 1, y: 1 }]), EDITOR, null);
      for (const origin of [
        "https://evil.example",
        "https://editor.decocms.com.evil.example",
        "http://editor.decocms.com",
        "https://editor.decocms.com:8443",
        `${EDITOR}/`,
        "null",
        "",
      ]) {
        page.send(init([{ x: 1, y: 1 }]), origin);
      }
      for (const data of [
        null,
        "deco:widget:init",
        { ...init([]), type: "deco:widget:ready" },
        { ...init([]), version: 2 },
        { ...init([]), locale: 1 },
        { ...init([]), readOnly: "no" },
      ]) {
        page.send(data);
      }
    } finally {
      stranger.remove();
    }
    expect(latest).toBeUndefined();
    expect(page.container.textContent).toBe("");
  });

  it("after the first init, talks to that origin alone", () => {
    const page = mount({});
    page.send(init([{ x: 1, y: 1 }]));
    page.send(init([{ x: 9, y: 9 }]), STUDIO);
    expect(page.container.textContent).toBe('[{"x":1,"y":1}]');
    page.posted.mockClear();
    act(() => latest?.onChange([]));
    expect(page.posted.mock.calls).toEqual([[{ type: WIDGET_MESSAGE.change, value: [] }, EDITOR]]);
  });

  it("read-only: shows the value, and onChange neither sends nor keeps anything", () => {
    const page = mount({});
    page.send(init([{ x: 1, y: 1 }], { readOnly: true }));
    page.posted.mockClear();
    act(() => latest?.onChange([]));
    expect(page.posted).not.toHaveBeenCalled();
    expect(page.container.textContent).toBe('[{"x":1,"y":1}]');
  });

  it("a value the browser can't clone is neither sent nor kept", () => {
    const page = mount({});
    page.send(init([]));
    page.posted.mockImplementation(() => {
      throw new DOMException("could not be cloned", "DataCloneError");
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    act(() => latest?.onChange([{ x: 1, y: () => 1 } as unknown as Pin]));
    expect(error).toHaveBeenCalledTimes(1);
    expect(page.container.textContent).toBe("[]");
  });

  it.each([
    "missing",
    "constructor",
    "__proto__",
    "Hotspots",
    "-hotspots",
  ])("an unknown name (%s) posts error, not ready, and renders no widget", (name) => {
    const page = mount({ name });
    expect(page.posted.mock.calls).toEqual(
      ORIGINS.map((origin) => [
        { type: WIDGET_MESSAGE.error, message: `Unknown widget "${name}"` },
        origin,
      ]),
    );
    expect(page.container.textContent).toBe(`This site has no widget named "${name}".`);
    page.send(init([]));
    expect(latest).toBeUndefined();
  });

  it("an unknown name outside the editor posts nothing", () => {
    const page = mount({ name: "missing" }, { framed: false });
    expect(page.posted).not.toHaveBeenCalled();
  });

  it("resize: after init, posts the root's height whenever it changes, to the editor's origin", () => {
    const observers: { callback: () => void; disconnected: boolean }[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        entry: { callback: () => void; disconnected: boolean };
        constructor(callback: () => void) {
          this.entry = { callback, disconnected: false };
          observers.push(this.entry);
        }
        observe() {}
        disconnect() {
          this.entry.disconnected = true;
        }
      },
    );
    let height = 120.2;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () => ({ height }) as DOMRect,
    );
    try {
      const page = mount({});
      expect(observers).toHaveLength(0); // nothing to say before the editor's init
      page.send(init([]));
      expect(observers).toHaveLength(1);
      const resizes = () =>
        page.posted.mock.calls.filter(
          ([m]) => (m as { type: string }).type === "deco:widget:resize",
        );
      expect(resizes()).toEqual([[{ type: WIDGET_MESSAGE.resize, height: 121 }, EDITOR]]);
      observers[0].callback(); // same height: nothing new
      height = 300;
      observers[0].callback();
      expect(resizes()).toEqual([
        [{ type: WIDGET_MESSAGE.resize, height: 121 }, EDITOR],
        [{ type: WIDGET_MESSAGE.resize, height: 300 }, EDITOR],
      ]);
      cleanup?.();
      cleanup = undefined;
      expect(observers[0].disconnected).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("WidgetHost: pickAsset", () => {
  const PICKS = { capabilities: ["pick-asset"] };
  const asset = (requestId: unknown, url: unknown) => ({
    type: WIDGET_MESSAGE.asset,
    requestId,
    url,
  });
  /** The pick-asset messages posted so far, with their target origin. */
  const picks = (posted: ReturnType<typeof mount>["posted"]) =>
    posted.mock.calls.filter(([m]) => (m as { type: string }).type === WIDGET_MESSAGE.pickAsset);
  /** The promise's value if it has settled, else "pending". */
  const peek = async <T,>(promise: Promise<T>) => {
    const open = Symbol("pending");
    const result = await Promise.race([promise, Promise.resolve(open)]);
    return result === open ? "pending" : result;
  };
  const pick = (accept: "image" | "video" | "file" = "image", signal?: AbortSignal) => {
    let promise: Promise<string | null> | undefined;
    act(() => {
      promise = latest?.pickAsset({ accept, signal });
    });
    if (!promise) throw new Error("no widget rendered");
    return promise;
  };

  it("round trip: posts pick-asset to the editor, resolves with the url the editor answers", async () => {
    const page = mount({});
    page.send(init([], PICKS));
    page.posted.mockClear();
    const image = pick("image");
    const calls = picks(page.posted);
    expect(calls).toHaveLength(1);
    const [message, origin] = calls[0] as [{ requestId: string }, string];
    expect(origin).toBe(EDITOR);
    expect(message).toEqual({
      type: WIDGET_MESSAGE.pickAsset,
      requestId: expect.any(String),
      accept: "image",
    });
    expect(message.requestId.length).toBeGreaterThan(0);
    expect(message.requestId.length).toBeLessThanOrEqual(64);
    expect(await peek(image)).toBe("pending");

    page.send(asset(message.requestId, "https://assets.example/a.png"));
    expect(await image).toBe("https://assets.example/a.png");

    // Each request gets its own id; a null answer (cancelled) resolves null.
    const video = pick("video");
    const [[second]] = picks(page.posted).slice(1) as [[{ requestId: string; accept: string }]];
    expect(second.requestId).not.toBe(message.requestId);
    expect(second.accept).toBe("video");
    page.send(asset(second.requestId, null));
    expect(await video).toBeNull();
    // A second answer to a settled request changes nothing.
    page.send(asset(second.requestId, "https://assets.example/late.mp4"));
  });

  it("ignores an answer from another window or another origin, even a trusted one", async () => {
    const page = mount({});
    page.send(init([], PICKS));
    const image = pick();
    const [[{ requestId }]] = picks(page.posted) as [[{ requestId: string }]];
    const stranger = document.createElement("iframe");
    document.body.appendChild(stranger);
    try {
      page.send(asset(requestId, "https://evil.example/1.png"), EDITOR, stranger.contentWindow);
      page.send(asset(requestId, "https://evil.example/2.png"), EDITOR, window);
      page.send(asset(requestId, "https://evil.example/3.png"), EDITOR, null);
      page.send(asset(requestId, "https://evil.example/4.png"), STUDIO);
      page.send(asset(requestId, "https://evil.example/5.png"), "https://evil.example");
    } finally {
      stranger.remove();
    }
    expect(await peek(image)).toBe("pending");
    page.send(asset(requestId, "https://assets.example/ok.png"));
    expect(await image).toBe("https://assets.example/ok.png");
  });

  it("ignores an unknown requestId and an answer of another shape", async () => {
    const page = mount({});
    page.send(init([], PICKS));
    const image = pick();
    const [[{ requestId }]] = picks(page.posted) as [[{ requestId: string }]];
    for (const data of [
      asset("not-asked", "https://assets.example/x.png"),
      asset(requestId, 42),
      asset(requestId, undefined),
      asset(requestId, { url: "https://assets.example/x.png" }),
      asset(1, "https://assets.example/x.png"),
      { requestId, url: "https://assets.example/x.png" },
      { ...asset(requestId, "https://assets.example/x.png"), type: WIDGET_MESSAGE.init },
    ]) {
      page.send(data);
    }
    expect(await peek(image)).toBe("pending");
    page.send(asset(requestId, "/assets/ok.png"));
    expect(await image).toBe("/assets/ok.png");
  });

  it.each([
    ["an absolute https URL", "https://assets.example/a.png", "https://assets.example/a.png"],
    ["an absolute http URL", "http://assets.example/a.png", "http://assets.example/a.png"],
    ["an upper-case scheme", "HTTPS://assets.example/a.png", "HTTPS://assets.example/a.png"],
    ["a root-relative path", "/assets/a b.png?v=1", "/assets/a b.png?v=1"],
    ["an empty string", "", null],
    ["javascript:", "javascript:alert(1)", null],
    ["data:", "data:image/png;base64,AAAA", null],
    ["blob:", "blob:https://assets.example/1", null],
    ["another scheme", "ftp://assets.example/a.png", null],
    ["a protocol-relative URL", "//evil.example/a.png", null],
    ["a backslash the parser reads as another host", "/\\evil.example/a.png", null],
    ["a tab the parser drops into //host", "/\t/evil.example/a.png", null],
    ["a relative path without the leading slash", "assets/a.png", null],
    ["a scheme with no host", "https:a.png", null],
    ["a leading space", " https://assets.example/a.png", null],
  ])("an asset url: %s", async (_, url, expected) => {
    const page = mount({});
    page.send(init([], PICKS));
    const image = pick();
    const [[{ requestId }]] = picks(page.posted) as [[{ requestId: string }]];
    page.send(asset(requestId, url));
    expect(await image).toBe(expected);
  });

  it("a signal: aborting resolves null and forgets the request, so a late answer is ignored", async () => {
    const page = mount({});
    page.send(init([], PICKS));
    const controller = new AbortController();
    const image = pick("image", controller.signal);
    const [[{ requestId }]] = picks(page.posted) as [[{ requestId: string }]];
    expect(await peek(image)).toBe("pending");
    controller.abort();
    expect(await image).toBeNull();

    // The next request is open; the aborted one's late answer doesn't settle it.
    const next = pick();
    const [, [{ requestId: nextId }]] = picks(page.posted) as [unknown, [{ requestId: string }]];
    page.send(asset(requestId, "https://assets.example/late.png"));
    expect(await peek(next)).toBe("pending");
    page.send(asset(nextId, "https://assets.example/b.png"));
    expect(await next).toBe("https://assets.example/b.png");
  });

  it("a signal already aborted resolves null at once and posts nothing", async () => {
    const page = mount({});
    page.send(init([], PICKS));
    expect(await pick("image", AbortSignal.abort())).toBeNull();
    expect(picks(page.posted)).toEqual([]);
  });

  it("an answer before the abort wins; the abort afterwards changes nothing", async () => {
    const page = mount({});
    page.send(init([], PICKS));
    const controller = new AbortController();
    const image = pick("image", controller.signal);
    const [[{ requestId }]] = picks(page.posted) as [[{ requestId: string }]];
    page.send(asset(requestId, "https://assets.example/a.png"));
    controller.abort();
    expect(await image).toBe("https://assets.example/a.png");
  });

  it.each([
    ["no capabilities", {}],
    ["another capability", { capabilities: ["something-else"] }],
    ["a malformed list", { capabilities: "pick-asset" }],
  ])("without the capability (%s): resolves null at once and posts nothing", async (_, extra) => {
    const page = mount({});
    page.send(init([{ x: 1, y: 1 }], extra));
    expect(page.container.textContent).toBe('[{"x":1,"y":1}]'); // the init itself still counts
    expect(await pick()).toBeNull();
    expect(picks(page.posted)).toEqual([]);
  });

  it("read-only: resolves null at once and posts nothing", async () => {
    const page = mount({});
    page.send(init([], { ...PICKS, readOnly: true }));
    expect(await pick()).toBeNull();
    expect(picks(page.posted)).toEqual([]);
  });

  it("an accept outside image, video and file resolves null and posts nothing", async () => {
    const page = mount({});
    page.send(init([], PICKS));
    expect(await pick("audio" as "image")).toBeNull();
    expect(picks(page.posted)).toEqual([]);
  });

  it("a later init keeps an open request while it still offers the capability", async () => {
    const page = mount({});
    page.send(init([], PICKS));
    const image = pick();
    const [[{ requestId }]] = picks(page.posted) as [[{ requestId: string }]];
    page.send(init([{ x: 5, y: 5 }], PICKS));
    expect(await peek(image)).toBe("pending");
    page.send(asset(requestId, "https://assets.example/a.png"));
    expect(await image).toBe("https://assets.example/a.png");
  });

  it.each([
    ["drops the capability", {}],
    ["turns read-only", { ...PICKS, readOnly: true }],
  ])("an init that %s resolves the open requests with null", async (_, extra) => {
    const page = mount({});
    page.send(init([], PICKS));
    const image = pick();
    const [[{ requestId }]] = picks(page.posted) as [[{ requestId: string }]];
    page.send(init([], extra));
    expect(await image).toBeNull();
    expect(await pick()).toBeNull();
    expect(picks(page.posted)).toHaveLength(1);

    // Offered again: a new request is open, and the old one's late answer settles nothing.
    page.send(init([], PICKS));
    const next = pick();
    const [, [{ requestId: nextId }]] = picks(page.posted) as [unknown, [{ requestId: string }]];
    expect(nextId).not.toBe(requestId);
    page.send(asset(requestId, "https://assets.example/late.png"));
    expect(await peek(next)).toBe("pending");
    expect(await image).toBeNull();
    page.send(asset(nextId, "https://assets.example/b.png"));
    expect(await next).toBe("https://assets.example/b.png");
  });

  it("unmounting resolves the open requests with null; a stale pickAsset then posts nothing", async () => {
    const page = mount({});
    page.send(init([], PICKS));
    const image = pick();
    const stale = latest?.pickAsset;
    cleanup?.();
    cleanup = undefined;
    expect(await image).toBeNull();
    page.posted.mockClear();
    expect(await stale?.({ accept: "image" })).toBeNull();
    expect(page.posted).not.toHaveBeenCalled();
  });
});

describe("the protocol's name rule", () => {
  it("accepts lower-case names with digits and dashes, 1 to 64 characters", () => {
    for (const ok of ["hotspots", "a", "0", "image-pins", "a".repeat(64)]) {
      expect(WIDGET_NAME_PATTERN.test(ok), ok).toBe(true);
    }
    for (const bad of ["", "-a", "A", "a_b", "a/b", "a.b", "a b", "a".repeat(65), "ã"]) {
      expect(WIDGET_NAME_PATTERN.test(bad), bad).toBe(false);
    }
  });
});

describe("the ./widget subpath", () => {
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf-8");

  it("package.json maps it to the source and the build", () => {
    expect(JSON.parse(read("../../package.json")).exports["./widget"]).toEqual({
      types: "./dist/widget/index.d.ts",
      source: "./src/widget/index.ts",
      default: "./dist/widget/index.js",
    });
  });

  it("exports exactly the documented runtime names", async () => {
    expect(Object.keys(await import("@decocms/blocks/widget")).sort()).toEqual([
      "WidgetHost",
      "defineWidget",
    ]);
  });

  it("the host is a client module; defineWidget isn't, so a widgets list works anywhere", () => {
    expect(read("./WidgetHost.tsx").startsWith('"use client";')).toBe(true);
    const define = read("./define.ts");
    expect(define).not.toMatch(/^\s*["']use client["']/m);
    expect(define).not.toMatch(/useEffect|useState|useRef/);
  });

  it("the protocol subpath exports the widget constants", async () => {
    const protocol = await import("@decocms/blocks/protocol");
    expect(protocol.WIDGET_PROTOCOL_VERSION).toBe(1);
    expect(protocol.WIDGET_PATH_PREFIX).toBe("/deco/widgets/");
    expect(protocol.WIDGET_NAME_PATTERN.source).toBe("^[a-z0-9][a-z0-9-]{0,63}$");
    expect(protocol.WIDGET_MESSAGE).toEqual({
      ready: "deco:widget:ready",
      init: "deco:widget:init",
      change: "deco:widget:change",
      resize: "deco:widget:resize",
      error: "deco:widget:error",
      pickAsset: "deco:widget:pick-asset",
      asset: "deco:widget:asset",
    });
    expect(Object.isFrozen(protocol.WIDGET_MESSAGE)).toBe(true);
    expect(protocol.WIDGET_CAPABILITY).toEqual({ pickAsset: "pick-asset" });
    expect(Object.isFrozen(protocol.WIDGET_CAPABILITY)).toBe(true);
    expect(protocol.WIDGET_ASSET_KINDS).toEqual(["image", "video", "file"]);
    expect(Object.isFrozen(protocol.WIDGET_ASSET_KINDS)).toBe(true);
  });
});
