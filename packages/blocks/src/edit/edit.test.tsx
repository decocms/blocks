// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EDIT_MESSAGE } from "../protocol/edit.ts";
import { defineEdit, type EditApi } from "./define.tsx";
import { EditableSection, type EditableView } from "./EditableSection.tsx";
import { EditHost, type EditHostProps } from "./EditHost.tsx";
import { CHANGE_DEBOUNCE_MS, editStore } from "./store.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EDITOR = "https://editor.decocms.com";
const STUDIO = "https://studio.decocms.com";
/** What a binding passes by default (`studioOrigins()`). */
const ORIGINS = [STUDIO, "https://studio-stg.decocms.com", EDITOR];

interface CardsProps {
  title: string;
  image?: string;
  items: { label: string }[];
}

/** A section. `data-rect` is the box the test's `getBoundingClientRect` answers (x,y,w,h). */
function Cards({ title, image, items }: CardsProps) {
  return (
    <div>
      <h2 className="title" data-rect="0,0,300,40">
        {title}
      </h2>
      <img className="hero" src={image} alt="" data-rect="0,50,300,100" />
      <ul>
        {items.map((item, index) => (
          <li key={index} className="item" data-rect={`0,${200 + index * 100},300,90`}>
            <span className="label">{item.label}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

let api: EditApi<CardsProps> | undefined;
const Edit = defineEdit<CardsProps>((edit) => {
  api = edit;
  const { Section, Text, Image, List } = edit;
  return (
    <Section>
      <Text field="title" at=".title" />
      <Image field="image" at=".hero" />
      <List field="items" at="li.item">
        {(i) => <Text field={`items[${i}].label`} at=".label" />}
      </List>
    </Section>
  );
});

const VIEWS: Record<string, EditableView> = {
  cards: { default: Cards, Edit },
  plain: { default: ({ title }: { title: string }) => <p>{title}</p> },
};

const PROPS: CardsProps = {
  title: "Riverbank",
  items: [{ label: "One" }, { label: "Two" }],
};

const start = (extra: Record<string, unknown> = {}) => ({
  type: EDIT_MESSAGE.start,
  version: 1,
  sectionIndex: 0,
  manifestKey: "cards",
  props: PROPS,
  locale: "en",
  readOnly: false,
  capabilities: [],
  ...extra,
});

/** `EditHost`'s props as the tests vary them (`views` or `keys`). */
type HostProps = {
  views?: Extract<EditHostProps, { keys?: undefined }>["views"];
  keys?: readonly string[];
  trustedOrigins?: readonly string[];
  location?: string | undefined;
};

let cleanup: (() => void) | undefined;
beforeEach(() => {
  // jsdom lays nothing out: each element answers its `data-rect`, else a large box.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const [x, y, w, h] = (this.getAttribute("data-rect") ?? "0,0,1000,1000").split(",").map(Number);
    return {
      x,
      y,
      left: x,
      top: y,
      width: w,
      height: h,
      right: x + w,
      bottom: y + h,
    } as DOMRect;
  });
});
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  api = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/**
 * Renders `EditHost` and the page's sections in a page that is framed (its
 * `window.parent` an iframe's window standing in for the editor) or not, with
 * `location.ancestorOrigins` set to `ancestors` (jsdom has none, as Firefox).
 */
function mount(
  host: HostProps = {},
  {
    framed = true,
    ancestors,
    sections = [{ key: "cards", props: PROPS }],
  }: {
    framed?: boolean;
    ancestors?: string[];
    sections?: { key: string; props: unknown }[];
  } = {},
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
  const page = (props: HostProps, list = sections): ReactNode => (
    <>
      <EditHost
        {...({ views: VIEWS, ...props } as EditHostProps)}
        trustedOrigins={props.trustedOrigins ?? ORIGINS}
        location={"location" in props ? props.location : "/"}
      />
      {list.map(({ key, props }, index) => (
        <EditableSection key={index} manifestKey={key} view={VIEWS[key]} props={props} />
      ))}
    </>
  );
  act(() => root.render(page(host)));
  const send = (data: unknown, origin = EDITOR, source: Window | null = parent) =>
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data, origin, source }));
    });
  /** What the editor's wireframe does: mark each `[data-manifest-key]` with its index. */
  const mark = () =>
    container.querySelectorAll("[data-manifest-key]").forEach((node, index) => {
      node.setAttribute("data-deco-section-index", String(index));
    });
  const sent = () => posted.mock.calls.map(([message]) => message);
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
  return {
    posted,
    sent,
    send,
    mark,
    container,
    rerender: (props: HostProps, list = sections) =>
      act(() => root.render(page({ ...host, ...props }, list))),
    section: (index = 0) => container.querySelectorAll("section")[index] as HTMLElement,
  };
}

/** Starts editing section 0 of a mounted page. */
function editing(host: HostProps = {}, extra: Record<string, unknown> = {}) {
  const page = mount(host);
  page.mark();
  page.send(start(extra));
  page.posted.mockClear();
  return page;
}

const pointer = (target: Element, type: string, x: number, y: number) =>
  act(() => {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        clientX: x,
        clientY: y,
        button: 0,
      }),
    );
  });

describe("EditHost", () => {
  it("renders a hidden marker with the trusted origins on the server", () => {
    expect(
      renderToString(
        <EditHost
          views={VIEWS}
          trustedOrigins={[`${EDITOR}/`, "https://*.decocms.com"]}
          location="/"
        />,
      ),
    ).toBe(
      '<span hidden="" data-deco-edit-host="" data-trusted-origins="[&quot;https://editor.decocms.com&quot;]"></span>',
    );
  });

  it("not framed: posts nothing and takes no message", () => {
    const page = mount({}, { framed: false });
    expect(page.posted).not.toHaveBeenCalled();
    page.mark();
    page.send(start(), EDITOR, window);
    expect(editStore.getSnapshot()).toBeNull();
  });

  it("framed: posts ready with the keys of the views that have Edit, to each trusted origin", () => {
    const page = mount({});
    expect(page.posted.mock.calls).toEqual(
      ORIGINS.map((origin) => [{ type: "deco:edit:ready", version: 1, keys: ["cards"] }, origin]),
    );
  });

  it("where the browser names the parent, ready goes to it alone, and only when trusted", () => {
    expect(mount({}, { ancestors: [EDITOR] }).posted.mock.calls).toEqual([
      [{ type: "deco:edit:ready", version: 1, keys: ["cards"] }, EDITOR],
    ]);
    cleanup?.();
    expect(mount({}, { ancestors: ["https://evil.example"] }).posted).not.toHaveBeenCalled();
  });

  it("takes the keys as strings, for a host that can't get the components", () => {
    const page = mount(
      { views: undefined, keys: ["cards", "cards", "other"] },
      { ancestors: [EDITOR] },
    );
    expect(page.sent()).toEqual([
      { type: "deco:edit:ready", version: 1, keys: ["cards", "other"] },
    ]);
  });

  it("waits for the location, and posts ready again after a navigation, which ends the edit", () => {
    const page = mount({ location: undefined }, { ancestors: [EDITOR] });
    expect(page.posted).not.toHaveBeenCalled();
    page.rerender({ location: "/a" });
    expect(page.sent()).toHaveLength(1);
    page.mark();
    page.send(start());
    expect(editStore.getSnapshot()).not.toBeNull();
    page.rerender({ location: "/b" });
    expect(editStore.getSnapshot()).toBeNull();
    expect(
      page.sent().filter((m) => (m as { type: string }).type === "deco:edit:ready"),
    ).toHaveLength(2);
  });

  it("start swaps the named section for its Edit, with the editor's props", () => {
    const page = mount(
      {},
      {
        sections: [
          { key: "plain", props: { title: "P" } },
          { key: "cards", props: PROPS },
        ],
      },
    );
    page.mark();
    page.send(start({ sectionIndex: 1, props: { ...PROPS, title: "From the editor" } }));
    expect(page.section(1).querySelector("[data-deco-edit-root]")).not.toBeNull();
    expect(page.section(1).querySelector(".title")?.textContent).toBe("From the editor");
    expect(page.section(0).querySelector("[data-deco-edit-root]")).toBeNull();
    expect(api?.locale).toBe("en");
  });

  it("start for a key it didn't list answers error", () => {
    const page = mount({}, { ancestors: [EDITOR] });
    page.mark();
    page.posted.mockClear();
    page.send(start({ manifestKey: "plain" }));
    expect(page.sent()).toEqual([
      {
        type: "deco:edit:error",
        sectionIndex: 0,
        message: 'The section "plain" can\'t be edited in the preview',
      },
    ]);
    expect(editStore.getSnapshot()).toBeNull();
  });

  it("start waits for the wireframe's mark, then answers error when the section never shows", () => {
    vi.useFakeTimers();
    const page = mount({}, { ancestors: [EDITOR] });
    page.posted.mockClear();
    page.send(start());
    expect(editStore.getSnapshot()).toBeNull();
    act(() => vi.advanceTimersByTime(2000));
    expect(page.sent()).toEqual([
      {
        type: "deco:edit:error",
        sectionIndex: 0,
        message: 'Section 0 ("cards") is not in the page',
      },
    ]);
  });

  it("start finds a section the wireframe marks later", async () => {
    const page = mount({}, { ancestors: [EDITOR] });
    page.send(start());
    page.mark();
    await act(async () => {});
    expect(page.section().querySelector("[data-deco-edit-root]")).not.toBeNull();
  });

  it("takes messages only from the parent at a trusted origin, then from the bound origin alone", () => {
    const page = mount({});
    page.mark();
    page.send(start(), "https://evil.example");
    page.send(start(), EDITOR, window);
    expect(editStore.getSnapshot()).toBeNull();
    page.send(start());
    expect(editStore.getSnapshot()).not.toBeNull();
    page.send({ type: EDIT_MESSAGE.stop }, STUDIO);
    expect(editStore.getSnapshot()).not.toBeNull();
    page.send({ type: EDIT_MESSAGE.stop });
    expect(editStore.getSnapshot()).toBeNull();
    expect(page.section().querySelector("[data-deco-edit-root]")).toBeNull();
    expect(page.section().querySelector(".title")?.textContent).toBe("Riverbank");
  });

  it("after start, it posts to the bound editor alone", () => {
    const page = editing();
    act(() => api?.set("title", "New"));
    act(() => window.dispatchEvent(new Event("blur")));
    expect(page.posted.mock.calls).toEqual([
      [
        {
          type: "deco:edit:change",
          sectionIndex: 0,
          value: { ...PROPS, title: "New" },
        },
        EDITOR,
      ],
    ]);
  });

  it("update re-renders the section with the editor's props", () => {
    const page = editing();
    page.send({
      type: EDIT_MESSAGE.update,
      sectionIndex: 0,
      props: { ...PROPS, title: "Undo" },
    });
    expect(page.section().querySelector(".title")?.textContent).toBe("Undo");
    expect(page.posted).not.toHaveBeenCalled();
  });

  it("ignores a malformed editor message, with a warning for a deco:edit: one", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const page = editing();
    page.send({
      type: EDIT_MESSAGE.update,
      sectionIndex: 0,
      props: { __resolveType: "cards" },
    });
    page.send({ type: "something-else" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(page.section().querySelector(".title")?.textContent).toBe("Riverbank");
  });

  it("unmounting ends the edit and sends what is pending", () => {
    const page = editing();
    act(() => api?.set("title", "Last"));
    cleanup?.();
    cleanup = undefined;
    expect(editStore.getSnapshot()).toBeNull();
    expect(page.sent()).toEqual([
      {
        type: "deco:edit:change",
        sectionIndex: 0,
        value: { ...PROPS, title: "Last" },
      },
    ]);
  });
});

describe("EditableSection", () => {
  it("renders the view in a <section data-manifest-key> on the server, or the children", () => {
    expect(
      renderToString(
        <EditableSection
          manifestKey="plain"
          view={VIEWS.plain}
          props={{ title: "Hi" }}
          id="hero"
        />,
      ),
    ).toBe('<section id="hero" data-manifest-key="plain"><p>Hi</p></section>');
    expect(
      renderToString(
        <EditableSection manifestKey="plain" view={VIEWS.plain} props={{ title: "Hi" }}>
          <b>server</b>
        </EditableSection>,
      ),
    ).toBe('<section data-manifest-key="plain"><b>server</b></section>');
  });

  it("an Edit that crashes hands the error to the editor and shows the view again", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const Broken = defineEdit<CardsProps>(() => {
      throw new Error("boom");
    });
    VIEWS.broken = { default: Cards, Edit: Broken };
    try {
      const page = mount({}, { ancestors: [EDITOR], sections: [{ key: "broken", props: PROPS }] });
      page.mark();
      page.posted.mockClear();
      page.send(start({ manifestKey: "broken" }));
      expect(page.sent()).toEqual([
        {
          type: "deco:edit:error",
          sectionIndex: 0,
          message: "The section's Edit crashed: boom",
        },
      ]);
      expect(editStore.getSnapshot()).toBeNull();
      expect(page.section().querySelector(".title")?.textContent).toBe("Riverbank");
      expect(error).toHaveBeenCalled();
    } finally {
      delete VIEWS.broken;
    }
  });

  it("a section named by keys but with no Edit answers error", () => {
    const page = mount(
      { views: undefined, keys: ["plain"] },
      {
        ancestors: [EDITOR],
        sections: [{ key: "plain", props: { title: "P" } }],
      },
    );
    page.mark();
    page.posted.mockClear();
    page.send(start({ manifestKey: "plain" }));
    expect(page.sent()).toEqual([
      {
        type: "deco:edit:error",
        sectionIndex: 0,
        message: 'The section "plain" has no Edit',
      },
    ]);
    expect(page.section().textContent).toBe("P");
  });
});

describe("defineEdit", () => {
  it("Text: the element edits its field; Enter saves at once, Esc undoes", () => {
    const page = editing();
    const title = page.section().querySelector(".title") as HTMLElement;
    expect(title.getAttribute("contenteditable")).toBe("plaintext-only");
    act(() => title.dispatchEvent(new FocusEvent("focus")));
    title.textContent = "Typed\nwith a break";
    act(() => {
      title.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      title.dispatchEvent(new FocusEvent("blur"));
    });
    expect(page.sent()).toEqual([
      {
        type: "deco:edit:change",
        sectionIndex: 0,
        value: { ...PROPS, title: "Typed with a break" },
      },
    ]);
    page.posted.mockClear();
    act(() => title.dispatchEvent(new FocusEvent("focus")));
    title.textContent = "Not this";
    act(() => {
      title.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      title.dispatchEvent(new FocusEvent("blur"));
    });
    expect(title.textContent).toBe("Typed with a break");
    expect(page.posted).not.toHaveBeenCalled();
  });

  it("Text: an update waits while the person types", () => {
    const page = editing();
    const title = page.section().querySelector(".title") as HTMLElement;
    act(() => title.dispatchEvent(new FocusEvent("focus")));
    page.send({
      type: EDIT_MESSAGE.update,
      sectionIndex: 0,
      props: { ...PROPS, title: "Other" },
    });
    expect(title.textContent).toBe("Riverbank");
    expect(editStore.getSnapshot()?.props.title).toBe("Riverbank");
  });

  it("Text: an element with markup inside isn't editable as text", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const Mixed = defineEdit<CardsProps>(({ Section, Text }) => (
      <Section>
        <Text field="title" at="ul" />
      </Section>
    ));
    VIEWS.mixed = { default: Cards, Edit: Mixed };
    try {
      const page = mount({}, { sections: [{ key: "mixed", props: PROPS }] });
      page.mark();
      page.send(start({ manifestKey: "mixed" }));
      expect(page.section().querySelector("ul")?.hasAttribute("contenteditable")).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"ul" holds more than text'));
    } finally {
      delete VIEWS.mixed;
    }
  });

  it("read-only: nothing is editable, set changes nothing", () => {
    const page = editing({}, { readOnly: true });
    expect(page.section().querySelector(".title")?.hasAttribute("contenteditable")).toBe(false);
    expect(page.section().querySelector("button")).toBeNull();
    expect(api?.readOnly).toBe(true);
    act(() => api?.set("title", "x"));
    expect(editStore.getSnapshot()?.props.title).toBe("Riverbank");
  });

  it("set takes a field path or a function of the latest props", () => {
    const page = editing();
    act(() => api?.set("items[1].label", "Second"));
    act(() => api?.set((props) => ({ ...props, title: `${props.items[1].label}!` })));
    expect(editStore.getSnapshot()?.props).toEqual({
      title: "Second!",
      items: [{ label: "One" }, { label: "Second" }],
    });
    expect(page.section().querySelectorAll(".label")[1].textContent).toBe("Second");
  });

  it("a change goes to the editor 400 ms after the last edit", () => {
    vi.useFakeTimers();
    const page = editing();
    act(() => api?.set("title", "A"));
    act(() => vi.advanceTimersByTime(CHANGE_DEBOUNCE_MS - 1));
    act(() => api?.set("title", "B"));
    act(() => vi.advanceTimersByTime(CHANGE_DEBOUNCE_MS - 1));
    expect(page.posted).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(page.sent()).toEqual([
      {
        type: "deco:edit:change",
        sectionIndex: 0,
        value: { ...PROPS, title: "B" },
      },
    ]);
  });

  it("the labels follow the editor's locale", () => {
    const page = editing({}, { locale: "pt-BR" });
    expect(page.section().querySelector("button")?.textContent).toBe("Escolher imagem");
  });

  it("Image: picks through the editor when it can, and writes the URL", async () => {
    const page = editing({}, { capabilities: ["pick-asset"] });
    const button = page.section().querySelector("button") as HTMLButtonElement;
    expect(button.textContent).toBe("Choose image");
    act(() => button.click());
    const [request] = page.sent() as {
      type: string;
      requestId: string;
      accept: string;
    }[];
    expect(request).toMatchObject({
      type: "deco:edit:pick-asset",
      accept: "image",
    });
    expect(page.posted.mock.calls[0][1]).toBe(EDITOR);
    page.send({ type: EDIT_MESSAGE.asset, requestId: "other", url: "/x.png" });
    page.send({
      type: EDIT_MESSAGE.asset,
      requestId: request.requestId,
      url: "/assets/a.png",
    });
    await act(async () => {});
    expect(editStore.getSnapshot()?.props.image).toBe("/assets/a.png");
    expect(page.section().querySelector("img")?.getAttribute("src")).toBe("/assets/a.png");
  });

  it("Image: an unsafe URL or no capability picks nothing", async () => {
    const page = editing({}, { capabilities: ["pick-asset"] });
    act(() => (page.section().querySelector("button") as HTMLButtonElement).click());
    const [request] = page.sent() as { requestId: string }[];
    page.send({
      type: EDIT_MESSAGE.asset,
      requestId: request.requestId,
      url: "javascript:alert(1)",
    });
    await act(async () => {});
    expect(editStore.getSnapshot()?.props.image).toBeUndefined();
    cleanup?.();
    const none = editing();
    act(() => (none.section().querySelector("button") as HTMLButtonElement).click());
    await act(async () => {});
    expect(none.posted).not.toHaveBeenCalled();
  });

  it("a stop resolves an open asset request with nothing", async () => {
    const page = editing({}, { capabilities: ["pick-asset"] });
    act(() => (page.section().querySelector("button") as HTMLButtonElement).click());
    const [request] = page.sent() as { requestId: string }[];
    page.send({ type: EDIT_MESSAGE.stop });
    page.send(start({ capabilities: ["pick-asset"] }));
    page.send({
      type: EDIT_MESSAGE.asset,
      requestId: request.requestId,
      url: "/late.png",
    });
    await act(async () => {});
    expect(editStore.getSnapshot()?.props.image).toBeUndefined();
  });

  it("List: hover shows the item's handle and remove; remove and add change the array", () => {
    const page = editing();
    const root = page.section().querySelector("[data-deco-edit-root]") as HTMLElement;
    pointer(root, "pointermove", 150, 350);
    const remove = page.section().querySelector('button[aria-label="Remove item (2)"]');
    expect(page.section().querySelector('button[aria-label="Drag to reorder (2)"]')).not.toBeNull();
    act(() => (remove as HTMLButtonElement).click());
    expect(editStore.getSnapshot()?.props.items).toEqual([{ label: "One" }]);
    expect(page.section().querySelectorAll("li")).toHaveLength(1);
    pointer(root, "pointermove", 150, 250);
    act(() =>
      (page.section().querySelector('button[aria-label="Add item"]') as HTMLButtonElement).click(),
    );
    expect(editStore.getSnapshot()?.props.items).toEqual([{ label: "One" }, { label: "" }]);
    // The new item's text is editable too.
    expect(page.section().querySelectorAll(".label")[1].getAttribute("contenteditable")).toBe(
      "plaintext-only",
    );
  });

  it("List: dragging an item's handle onto another moves it there", () => {
    Object.assign(HTMLElement.prototype, { setPointerCapture() {} });
    try {
      const page = editing(
        {},
        {
          props: {
            ...PROPS,
            items: [{ label: "One" }, { label: "Two" }, { label: "Three" }],
          },
        },
      );
      const root = page.section().querySelector("[data-deco-edit-root]") as HTMLElement;
      pointer(root, "pointermove", 150, 250);
      const handle = page
        .section()
        .querySelector('button[aria-label="Drag to reorder (1)"]') as HTMLElement;
      pointer(handle, "pointerdown", 150, 250);
      pointer(handle, "pointermove", 150, 450);
      pointer(handle, "pointerup", 150, 450);
      expect(editStore.getSnapshot()?.props.items).toEqual([
        { label: "Two" },
        { label: "Three" },
        { label: "One" },
      ]);
    } finally {
      delete (HTMLElement.prototype as { setPointerCapture?: unknown }).setPointerCapture;
    }
  });
});

describe("the ./edit subpath", () => {
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf-8");

  it("package.json maps it to the source and the build", () => {
    expect(JSON.parse(read("../../package.json")).exports["./edit"]).toEqual({
      types: "./dist/edit/index.d.ts",
      source: "./src/edit/index.ts",
      default: "./dist/edit/index.js",
    });
  });

  it("exports exactly the documented runtime names", async () => {
    expect(Object.keys(await import("@decocms/blocks/edit")).sort()).toEqual([
      "EditHost",
      "EditableSection",
      "defineEdit",
    ]);
  });

  it("its components are client modules", () => {
    for (const file of ["./EditHost.tsx", "./EditableSection.tsx", "./define.tsx"]) {
      expect(read(file).startsWith('"use client";'), file).toBe(true);
    }
  });

  it("the protocol subpath exports the edit constants", async () => {
    const protocol = await import("@decocms/blocks/protocol");
    expect(protocol.EDIT_PROTOCOL_VERSION).toBe(1);
    expect(protocol.EDIT_MESSAGE).toEqual({
      ready: "deco:edit:ready",
      start: "deco:edit:start",
      update: "deco:edit:update",
      stop: "deco:edit:stop",
      change: "deco:edit:change",
      error: "deco:edit:error",
      pickAsset: "deco:edit:pick-asset",
      asset: "deco:edit:asset",
    });
    expect(protocol.EDIT_CAPABILITY).toEqual({ pickAsset: "pick-asset" });
    expect(protocol.EDIT_ASSET_KINDS).toEqual(["image", "video", "file"]);
    expect(protocol.EDIT_MAX_CHANGE_BYTES).toBe(1024 * 1024);
    expect(protocol.EDIT_MANIFEST_KEY_ATTRIBUTE).toBe("data-manifest-key");
    expect(protocol.EDIT_SECTION_INDEX_ATTRIBUTE).toBe("data-deco-section-index");
  });
});

describe("the views EditHost takes", () => {
  it("fit a registry whose entries have no Edit, or more than the view", () => {
    const registry = {
      footer: { default: () => null },
      header: { default: () => null, landmark: "header" as const },
      cards: { default: Cards, Edit },
    };
    expect(
      renderToString(<EditHost views={registry} trustedOrigins={[]} location="/" />),
    ).toContain("data-deco-edit-host");
  });
});
