// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, type ReactNode, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EDIT_MESSAGE } from "../../protocol/edit.ts";
import { CHANGE_DEBOUNCE_MS, getEditStore } from "../index.ts";
import { defineEdit, type EditApi, loadEditor } from "./define.tsx";
import { EditableSection, type EditableView } from "./EditableSection.tsx";
import { EditHost, type EditHostProps } from "./EditHost.tsx";

const editStore = getEditStore();

/** Lets the lazy pieces load: the editor channel, the editing UI, and React's retries. */
const settle = () =>
  act(async () => {
    await import("./connect.ts");
    await loadEditor();
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });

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
async function mount(
  host: HostProps = {},
  {
    framed = true,
    ancestors,
    sections = [{ key: "cards", props: PROPS }],
    strict = false,
  }: {
    framed?: boolean;
    ancestors?: string[];
    sections?: { key: string; props: unknown }[];
    strict?: boolean;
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
  const page = (props: HostProps, list = sections): ReactNode => {
    const tree = (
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
    return strict ? <StrictMode>{tree}</StrictMode> : tree;
  };
  act(() => root.render(page(host)));
  await settle();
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
    rerender: async (props: HostProps, list = sections) => {
      act(() => root.render(page({ ...host, ...props }, list)));
      await settle();
    },
    section: (index = 0) => container.querySelectorAll("section")[index] as HTMLElement,
  };
}

/** Starts editing section 0 of a mounted page. */
async function editing(host: HostProps = {}, extra: Record<string, unknown> = {}) {
  const page = await mount(host);
  page.mark();
  page.send(start(extra));
  await settle();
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

const ready = (keys: string[]) => ({ type: "deco:edit:ready", version: 1, keys });
const typeOf = (message: unknown) => (message as { type: string }).type;

describe("EditHost", () => {
  it("renders a hidden marker with the trusted origins on the server", () => {
    expect(renderToString(<EditHost views={VIEWS} trustedOrigins={[EDITOR]} location="/" />)).toBe(
      '<span hidden="" data-deco-edit-host="" data-trusted-origins="[&quot;https://editor.decocms.com&quot;]"></span>',
    );
  });

  it("not framed: posts nothing and takes no message", async () => {
    const page = await mount({}, { framed: false });
    expect(page.posted).not.toHaveBeenCalled();
    page.mark();
    page.send(start(), EDITOR, window);
    expect(editStore.getSnapshot()).toBeNull();
  });

  it("framed: posts ready with the keys of the views that have Edit, to each trusted origin", async () => {
    const page = await mount({ trustedOrigins: [`${EDITOR}/`, ...ORIGINS, "https://*.x.com"] });
    // Normalized, invalid ones dropped, each once (in the order first given).
    expect(page.posted.mock.calls).toEqual(
      [EDITOR, STUDIO, "https://studio-stg.decocms.com"].map((origin) => [
        ready(["cards"]),
        origin,
      ]),
    );
  });

  it("where the browser names the parent, ready goes to it alone, and only when trusted", async () => {
    expect((await mount({}, { ancestors: [EDITOR] })).posted.mock.calls).toEqual([
      [ready(["cards"]), EDITOR],
    ]);
    cleanup?.();
    expect(
      (await mount({}, { ancestors: ["https://evil.example"] })).posted,
    ).not.toHaveBeenCalled();
  });

  it("under StrictMode: one ready, one listener (each change is posted once)", async () => {
    const page = await mount({}, { ancestors: [EDITOR], strict: true });
    expect(page.sent()).toEqual([ready(["cards"])]);
    page.mark();
    page.send(start());
    await settle();
    act(() => api?.set("title", "Once"));
    act(() => window.dispatchEvent(new Event("blur")));
    expect(page.sent().filter((m) => typeOf(m) === "deco:edit:change")).toEqual([
      { type: "deco:edit:change", sectionIndex: 0, value: { ...PROPS, title: "Once" } },
    ]);
  });

  it("takes the keys as strings, for a host that can't get the components", async () => {
    const page = await mount(
      { views: undefined, keys: ["cards", "cards", "other"] },
      { ancestors: [EDITOR] },
    );
    expect(page.sent()).toEqual([ready(["cards", "other"])]);
  });

  it("waits for the location, and posts ready again after a navigation, which ends the edit", async () => {
    const page = await mount({ location: undefined }, { ancestors: [EDITOR] });
    expect(page.posted).not.toHaveBeenCalled();
    await page.rerender({ location: "/a" });
    expect(page.sent()).toHaveLength(1);
    page.mark();
    page.send(start());
    expect(editStore.getSnapshot()).not.toBeNull();
    await page.rerender({ location: "/b" });
    expect(editStore.getSnapshot()).toBeNull();
    expect(page.sent().filter((m) => typeOf(m) === "deco:edit:ready")).toHaveLength(2);
  });

  it("start swaps the named section for its Edit, with the editor's props", async () => {
    const page = await mount(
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
    await settle();
    expect(page.section(1).querySelector("[data-deco-edit-root]")).not.toBeNull();
    expect(page.section(1).querySelector(".title")?.textContent).toBe("From the editor");
    expect(page.section(0).querySelector("[data-deco-edit-root]")).toBeNull();
    expect(api?.locale).toBe("en");
  });

  it("start for a key it didn't list answers error", async () => {
    const page = await mount({}, { ancestors: [EDITOR] });
    page.mark();
    page.posted.mockClear();
    page.send(start({ manifestKey: "plain" }));
    expect(page.sent()).toEqual([
      {
        type: "deco:edit:error",
        sectionIndex: 0,
        manifestKey: "plain",
        message: 'The section "plain" can\'t be edited in the preview',
      },
    ]);
    expect(editStore.getSnapshot()).toBeNull();
  });

  it("start waits for the wireframe's mark, then answers error when the section never shows", async () => {
    const page = await mount({}, { ancestors: [EDITOR] });
    vi.useFakeTimers();
    page.posted.mockClear();
    page.send(start());
    expect(editStore.getSnapshot()).toBeNull();
    act(() => vi.advanceTimersByTime(2000));
    expect(page.sent()).toEqual([
      {
        type: "deco:edit:error",
        sectionIndex: 0,
        manifestKey: "cards",
        message: 'Section 0 ("cards") is not in the page',
      },
    ]);
  });

  it("start finds a section the wireframe marks later", async () => {
    const page = await mount({}, { ancestors: [EDITOR] });
    page.send(start());
    page.mark();
    await settle();
    expect(page.section().querySelector("[data-deco-edit-root]")).not.toBeNull();
  });

  it("takes messages only from the parent at a trusted origin, then from the bound origin alone", async () => {
    const page = await mount({});
    page.mark();
    page.send(start(), "https://evil.example");
    page.send(start(), EDITOR, window);
    expect(editStore.getSnapshot()).toBeNull();
    page.send(start());
    await settle();
    expect(editStore.getSnapshot()).not.toBeNull();
    page.send({ type: EDIT_MESSAGE.stop }, STUDIO);
    expect(editStore.getSnapshot()).not.toBeNull();
    page.send({ type: EDIT_MESSAGE.stop });
    expect(editStore.getSnapshot()).toBeNull();
    expect(page.section().querySelector("[data-deco-edit-root]")).toBeNull();
    expect(page.section().querySelector(".title")?.textContent).toBe("Riverbank");
  });

  it("after start, it posts to the bound editor alone", async () => {
    const page = await editing();
    act(() => api?.set("title", "New"));
    act(() => window.dispatchEvent(new Event("blur")));
    expect(page.posted.mock.calls).toEqual([
      [{ type: "deco:edit:change", sectionIndex: 0, value: { ...PROPS, title: "New" } }, EDITOR],
    ]);
  });

  it("update re-renders the section with the editor's props", async () => {
    const page = await editing();
    page.send({ type: EDIT_MESSAGE.update, sectionIndex: 0, props: { ...PROPS, title: "Undo" } });
    expect(page.section().querySelector(".title")?.textContent).toBe("Undo");
    expect(page.posted).not.toHaveBeenCalled();
  });

  it("ignores a malformed editor message, with a warning for a deco:edit: one", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const page = await editing();
    page.send({ type: EDIT_MESSAGE.update, sectionIndex: 0, props: { __resolveType: "cards" } });
    page.send({ type: "something-else" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(page.section().querySelector(".title")?.textContent).toBe("Riverbank");
  });

  it("unmounting ends the edit and sends what is pending", async () => {
    const page = await editing();
    act(() => api?.set("title", "Last"));
    cleanup?.();
    cleanup = undefined;
    expect(editStore.getSnapshot()).toBeNull();
    expect(page.sent()).toEqual([
      { type: "deco:edit:change", sectionIndex: 0, value: { ...PROPS, title: "Last" } },
    ]);
  });
});

describe("acknowledged changes in the page", () => {
  const ack = { capabilities: ["pick-asset", "change-ack"] };

  it("a refused change goes away: the editor's props show again and the reason shows briefly", async () => {
    const page = await editing({}, ack);
    act(() => api?.set("title", "Refused"));
    act(() => window.dispatchEvent(new Event("blur")));
    const [change] = page.sent() as { changeId: string; manifestKey: string }[];
    expect(change).toMatchObject({ manifestKey: "cards", changeId: expect.any(String) });
    expect(page.section().querySelector(".title")?.textContent).toBe("Refused");
    vi.useFakeTimers();
    page.send({
      type: EDIT_MESSAGE.rejected,
      changeId: change.changeId,
      reason: "The schema doesn't list that key",
      props: PROPS,
    });
    expect(page.section().querySelector(".title")?.textContent).toBe("Riverbank");
    const status = page.section().querySelector('[role="status"]');
    expect(status?.textContent).toBe("Not saved: The schema doesn't list that key");
    act(() => vi.advanceTimersByTime(5000));
    expect(status?.textContent).toBe("");
    // A re-select doesn't bring the refused props back.
    vi.useRealTimers();
    page.send(start({ ...ack, props: PROPS }));
    await settle();
    expect(page.section().querySelector(".title")?.textContent).toBe("Riverbank");
  });

  it("a saved change stays", async () => {
    const page = await editing({}, ack);
    act(() => api?.set("title", "Kept"));
    act(() => window.dispatchEvent(new Event("blur")));
    const [change] = page.sent() as { changeId: string }[];
    page.send({ type: EDIT_MESSAGE.saved, changeId: change.changeId });
    expect(page.section().querySelector(".title")?.textContent).toBe("Kept");
    expect(page.section().querySelector('[role="status"]')?.textContent).toBe("");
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

  it("as names another tag for the wrapper", () => {
    expect(
      renderToString(
        <EditableSection as="div" manifestKey="plain" view={VIEWS.plain} props={{ title: "Hi" }} />,
      ),
    ).toBe('<div data-manifest-key="plain"><p>Hi</p></div>');
  });

  it("an Edit that crashes hands the error to the editor and shows the view again", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const Broken = defineEdit<CardsProps>(() => {
      throw new Error("boom");
    });
    VIEWS.broken = { default: Cards, Edit: Broken };
    try {
      const page = await mount(
        {},
        { ancestors: [EDITOR], sections: [{ key: "broken", props: PROPS }] },
      );
      page.mark();
      page.posted.mockClear();
      page.send(start({ manifestKey: "broken" }));
      await settle();
      expect(page.sent()).toEqual([
        {
          type: "deco:edit:error",
          sectionIndex: 0,
          manifestKey: "broken",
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

  it("a section named by keys but with no Edit answers error", async () => {
    const page = await mount(
      { views: undefined, keys: ["plain"] },
      { ancestors: [EDITOR], sections: [{ key: "plain", props: { title: "P" } }] },
    );
    page.mark();
    page.posted.mockClear();
    page.send(start({ manifestKey: "plain" }));
    await settle();
    expect(page.sent()).toEqual([
      {
        type: "deco:edit:error",
        sectionIndex: 0,
        manifestKey: "plain",
        message: 'The section "plain" has no Edit',
      },
    ]);
    expect(page.section().textContent).toBe("P");
  });
});

describe("defineEdit", () => {
  it("Text: the element edits its field; Enter saves at once, Esc undoes", async () => {
    const page = await editing();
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

  it("Text: a textbox named after its field, given back as it was after the edit", async () => {
    const page = await editing();
    const title = page.section().querySelector(".title") as HTMLElement;
    const label = page.section().querySelectorAll(".label")[1] as HTMLElement;
    expect([title.getAttribute("role"), title.getAttribute("aria-label")]).toEqual([
      "textbox",
      "title",
    ]);
    expect(label.getAttribute("aria-label")).toBe("items[1].label");
    page.send({ type: EDIT_MESSAGE.stop });
    const plain = page.section().querySelector(".title") as HTMLElement;
    expect(plain.hasAttribute("role")).toBe(false);
    expect(plain.hasAttribute("aria-label")).toBe(false);
  });

  it("Text: a role the element had comes back after the edit", async () => {
    const Noted = defineEdit<{ title: string }>(({ Section, Text }) => (
      <Section>
        <Text field="title" at="[role=note]" label="Title" />
      </Section>
    ));
    VIEWS.noted = {
      default: ({ title }: { title: string }) => <p role="note">{title}</p>,
      Edit: Noted,
    };
    try {
      const page = await mount({}, { sections: [{ key: "noted", props: { title: "T" } }] });
      page.mark();
      page.send(start({ manifestKey: "noted", props: { title: "T" } }));
      await settle();
      const note = page.section().querySelector("p") as HTMLElement;
      expect([note.getAttribute("role"), note.getAttribute("aria-label")]).toEqual([
        "textbox",
        "Title",
      ]);
      page.send({ type: EDIT_MESSAGE.stop });
      expect(page.section().querySelector("p")?.getAttribute("role")).toBe("note");
    } finally {
      delete VIEWS.noted;
    }
  });

  it("Text: an update waits while the person types", async () => {
    const page = await editing();
    const title = page.section().querySelector(".title") as HTMLElement;
    act(() => title.dispatchEvent(new FocusEvent("focus")));
    page.send({ type: EDIT_MESSAGE.update, sectionIndex: 0, props: { ...PROPS, title: "Other" } });
    expect(title.textContent).toBe("Riverbank");
    expect(editStore.getSnapshot()?.props.title).toBe("Riverbank");
  });

  it("Text: an element with markup inside isn't editable as text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const Mixed = defineEdit<CardsProps>(({ Section, Text }) => (
      <Section>
        <Text field="title" at="ul" />
      </Section>
    ));
    VIEWS.mixed = { default: Cards, Edit: Mixed };
    try {
      const page = await mount({}, { sections: [{ key: "mixed", props: PROPS }] });
      page.mark();
      page.send(start({ manifestKey: "mixed" }));
      await settle();
      expect(page.section().querySelector("ul")?.hasAttribute("contenteditable")).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"ul" holds more than text'));
    } finally {
      delete VIEWS.mixed;
    }
  });

  it("read-only: nothing is editable, set changes nothing", async () => {
    const page = await editing({}, { readOnly: true });
    expect(page.section().querySelector(".title")?.hasAttribute("contenteditable")).toBe(false);
    expect(page.section().querySelector("button")).toBeNull();
    expect(api?.readOnly).toBe(true);
    act(() => api?.set("title", "x"));
    expect(editStore.getSnapshot()?.props.title).toBe("Riverbank");
  });

  it("set takes a field path or a function of the latest props", async () => {
    const page = await editing();
    act(() => api?.set("items[1].label", "Second"));
    act(() => api?.set((props) => ({ ...props, title: `${props.items[1].label}!` })));
    expect(editStore.getSnapshot()?.props).toEqual({
      title: "Second!",
      items: [{ label: "One" }, { label: "Second" }],
    });
    expect(page.section().querySelectorAll(".label")[1].textContent).toBe("Second");
  });

  it("a change goes to the editor 400 ms after the last edit", async () => {
    const page = await editing();
    vi.useFakeTimers();
    act(() => api?.set("title", "A"));
    act(() => vi.advanceTimersByTime(CHANGE_DEBOUNCE_MS - 1));
    act(() => api?.set("title", "B"));
    act(() => vi.advanceTimersByTime(CHANGE_DEBOUNCE_MS - 1));
    expect(page.posted).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(page.sent()).toEqual([
      { type: "deco:edit:change", sectionIndex: 0, value: { ...PROPS, title: "B" } },
    ]);
  });

  it("the labels follow the editor's locale", async () => {
    const page = await editing({}, { locale: "pt-BR" });
    expect(imageButton(page)?.textContent).toBe("Escolher imagem");
  });

  it("Image: picks through the editor when it can, and writes the URL", async () => {
    const page = await editing({}, { capabilities: ["pick-asset"] });
    const button = imageButton(page) as HTMLButtonElement;
    expect(button.textContent).toBe("Choose image");
    expect(button.getAttribute("aria-label")).toBe("Choose image: image");
    act(() => button.click());
    const [request] = page.sent() as { type: string; requestId: string; accept: string }[];
    expect(request).toMatchObject({ type: "deco:edit:pick-asset", accept: "image" });
    expect(page.posted.mock.calls[0][1]).toBe(EDITOR);
    page.send({ type: EDIT_MESSAGE.asset, requestId: "other", url: "/x.png" });
    page.send({ type: EDIT_MESSAGE.asset, requestId: request.requestId, url: "/assets/a.png" });
    await act(async () => {});
    expect(editStore.getSnapshot()?.props.image).toBe("/assets/a.png");
    expect(page.section().querySelector("img")?.getAttribute("src")).toBe("/assets/a.png");
  });

  it("Image: a cancel button while picking ends the request with nothing", async () => {
    const page = await editing({}, { capabilities: ["pick-asset"] });
    act(() => (imageButton(page) as HTMLButtonElement).click());
    const [request] = page.sent() as { requestId: string }[];
    const cancel = page
      .section()
      .querySelector('button[aria-label="Cancel: image"]') as HTMLButtonElement;
    expect(document.activeElement).toBe(cancel);
    await act(async () => cancel.click());
    expect(page.section().querySelector('button[aria-label="Cancel: image"]')).toBeNull();
    expect(imageButton(page)?.hasAttribute("disabled")).toBe(false);
    page.send({ type: EDIT_MESSAGE.asset, requestId: request.requestId, url: "/late.png" });
    await act(async () => {});
    expect(editStore.getSnapshot()?.props.image).toBeUndefined();
  });

  it("Image: an unsafe URL or no capability picks nothing", async () => {
    const page = await editing({}, { capabilities: ["pick-asset"] });
    act(() => (imageButton(page) as HTMLButtonElement).click());
    const [request] = page.sent() as { requestId: string }[];
    page.send({
      type: EDIT_MESSAGE.asset,
      requestId: request.requestId,
      url: "javascript:alert(1)",
    });
    await act(async () => {});
    expect(editStore.getSnapshot()?.props.image).toBeUndefined();
    cleanup?.();
    const none = await editing();
    act(() => (imageButton(none) as HTMLButtonElement).click());
    await act(async () => {});
    expect(none.posted).not.toHaveBeenCalled();
  });

  it("a stop resolves an open asset request with nothing", async () => {
    const page = await editing({}, { capabilities: ["pick-asset"] });
    act(() => (imageButton(page) as HTMLButtonElement).click());
    const [request] = page.sent() as { requestId: string }[];
    page.send({ type: EDIT_MESSAGE.stop });
    page.send(start({ capabilities: ["pick-asset"] }));
    await settle();
    page.send({ type: EDIT_MESSAGE.asset, requestId: request.requestId, url: "/late.png" });
    await act(async () => {});
    expect(editStore.getSnapshot()?.props.image).toBeUndefined();
  });

  it("List: every control is a named button; hover or focus in an item shows its group", async () => {
    const page = await editing();
    const group = (i: number) =>
      page.section().querySelector(`[data-deco-edit-item="${i}"]`) as HTMLElement;
    const labels = [...page.section().querySelectorAll("[data-deco-edit-overlay] button")].map(
      (b) => b.getAttribute("aria-label"),
    );
    expect(labels).toEqual([
      "Choose image: image",
      "Drag to reorder: item 1 of items",
      "Move down: item 1 of items",
      "Remove item: item 1 of items",
      "Drag to reorder: item 2 of items",
      "Move up: item 2 of items",
      "Remove item: item 2 of items",
      "Add item to items",
    ]);
    expect(group(0).hasAttribute("data-active")).toBe(false);
    pointer(root(page), "pointermove", 150, 350);
    expect(group(1).hasAttribute("data-active")).toBe(true);
    expect(group(0).hasAttribute("data-active")).toBe(false);
    pointer(root(page), "pointerleave", 0, 0);
    const first = page.section().querySelectorAll(".label")[0] as HTMLElement;
    act(() => first.focus());
    expect(group(0).hasAttribute("data-active")).toBe(true);
    expect(group(1).hasAttribute("data-active")).toBe(false);
  });

  it("List: remove, add and the move buttons change the array", async () => {
    const page = await editing(
      {},
      { props: { ...PROPS, items: [{ label: "One" }, { label: "Two" }, { label: "Three" }] } },
    );
    const click = (label: string) =>
      act(() =>
        (
          page.section().querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement
        ).click(),
      );
    click("Move down: item 1 of items");
    expect(editStore.getSnapshot()?.props.items).toEqual([
      { label: "Two" },
      { label: "One" },
      { label: "Three" },
    ]);
    click("Move up: item 3 of items");
    expect(editStore.getSnapshot()?.props.items).toEqual([
      { label: "Two" },
      { label: "Three" },
      { label: "One" },
    ]);
    click("Remove item: item 2 of items");
    expect(editStore.getSnapshot()?.props.items).toEqual([{ label: "Two" }, { label: "One" }]);
    expect(page.section().querySelectorAll("li")).toHaveLength(2);
    click("Add item to items");
    expect(editStore.getSnapshot()?.props.items).toEqual([
      { label: "Two" },
      { label: "One" },
      { label: "" },
    ]);
    // The new item's text is editable too.
    expect(page.section().querySelectorAll(".label")[2].getAttribute("contenteditable")).toBe(
      "plaintext-only",
    );
  });

  it("List: dragging an item's handle onto another moves it there", async () => {
    Object.assign(HTMLElement.prototype, { setPointerCapture() {} });
    try {
      const page = await editing(
        {},
        { props: { ...PROPS, items: [{ label: "One" }, { label: "Two" }, { label: "Three" }] } },
      );
      pointer(root(page), "pointermove", 150, 250);
      const handle = page
        .section()
        .querySelector('button[aria-label="Drag to reorder: item 1 of items"]') as HTMLElement;
      expect(handle.tabIndex).toBe(-1);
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

describe("the ./edit/react subpath", () => {
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf-8");

  it("package.json maps it to the source and the build, beside the core", () => {
    const exports = JSON.parse(read("../../../package.json")).exports;
    expect(exports["./edit"]).toEqual({
      types: "./dist/edit/index.d.ts",
      source: "./src/edit/index.ts",
      default: "./dist/edit/index.js",
    });
    expect(exports["./edit/react"]).toEqual({
      types: "./dist/edit/react/index.d.ts",
      source: "./src/edit/react/index.ts",
      default: "./dist/edit/react/index.js",
    });
  });

  it("each subpath exports exactly its documented runtime names", async () => {
    expect(Object.keys(await import("@decocms/blocks/edit/react")).sort()).toEqual([
      "EditHost",
      "EditableSection",
      "defineEdit",
    ]);
    expect(Object.keys(await import("@decocms/blocks/edit")).sort()).toEqual([
      "CHANGE_DEBOUNCE_MS",
      "EditStore",
      "FIND_SECTION_MS",
      "MAX_LIST_INDEX",
      "PICK_ASSET_TIMEOUT_MS",
      "addItem",
      "blankLike",
      "connectEditor",
      "dropIndex",
      "getEditStore",
      "getPath",
      "inRow",
      "moveItem",
      "parseEditorMessage",
      "parsePath",
      "propsProblem",
      "removeItem",
      "sectionSelector",
      "setPath",
    ]);
  });

  it("its components are client modules", () => {
    for (const file of [
      "./EditHost.tsx",
      "./EditableSection.tsx",
      "./define.tsx",
      "./editor.tsx",
    ]) {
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
      saved: "deco:edit:saved",
      rejected: "deco:edit:rejected",
    });
    expect(protocol.EDIT_CAPABILITY).toEqual({ pickAsset: "pick-asset", changeAck: "change-ack" });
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

function root(page: { section: (i?: number) => HTMLElement }) {
  return page.section().querySelector("[data-deco-edit-root]") as HTMLElement;
}

function imageButton(page: { section: (i?: number) => HTMLElement }) {
  return page
    .section()
    .querySelector(
      'button[aria-label^="Choose image"], button[aria-label^="Escolher imagem"], button[aria-label^="Change image"]',
    );
}
