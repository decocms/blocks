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
    });
    expect(Object.isFrozen(protocol.WIDGET_MESSAGE)).toBe(true);
  });
});
