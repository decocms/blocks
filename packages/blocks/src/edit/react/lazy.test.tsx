// @vitest-environment jsdom
/**
 * What a visitor downloads: outside a frame, `EditHost`, `EditableSection` and a `defineEdit`
 * section never import the editor channel (`./connect.ts`, the core) or the editing UI
 * (`./editor.tsx`). In a trusted editor's frame, both load.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const loaded = vi.hoisted(() => ({ connect: 0, editor: 0 }));

vi.mock("./connect.ts", async (original) => {
  loaded.connect += 1;
  return await original();
});
vi.mock("./editor.tsx", async (original) => {
  loaded.editor += 1;
  return await original();
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { defineEdit, EditableSection, EditHost } = await import("./index.ts");

const EDITOR = "https://editor.decocms.com";
const realParent = window.parent;

afterEach(() => {
  Object.defineProperty(window, "parent", {
    value: realParent,
    configurable: true,
  });
  delete (window.location as { ancestorOrigins?: unknown }).ancestorOrigins;
  vi.restoreAllMocks();
});

const View = ({ title }: { title: string }) => <h1>{title}</h1>;
const Edit = defineEdit<{ title: string }>(({ Section, Text }) => (
  <Section>
    <Text field="title" at="h1" />
  </Section>
));
const views = { hero: { default: View, Edit } };

async function render() {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <>
        <EditHost views={views} trustedOrigins={[EDITOR]} location="/" />
        <EditableSection manifestKey="hero" view={views.hero} props={{ title: "Hi" }} />
      </>,
    ),
  );
  // Long enough for any dynamic import to have started and finished.
  await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  return () => {
    act(() => root.unmount());
    container.remove();
  };
}

it("a visitor (not framed) loads neither the editor channel nor the editing UI", async () => {
  const unmount = await render();
  expect(loaded).toEqual({ connect: 0, editor: 0 });
  expect(document.querySelector("h1")?.textContent).toBe("Hi");
  unmount();
});

function frameBy(ancestor: string) {
  const frame = document.body.appendChild(document.createElement("iframe"));
  const parent = frame.contentWindow as Window;
  vi.spyOn(parent, "postMessage").mockImplementation(() => {});
  Object.defineProperty(window, "parent", { value: parent, configurable: true });
  Object.defineProperty(window.location, "ancestorOrigins", {
    value: [ancestor],
    configurable: true,
  });
  return frame;
}

it("framed by an origin it doesn't trust: the channel decides, the editing UI never loads", async () => {
  const frame = frameBy("https://evil.example");
  const unmount = await render();
  expect(loaded).toEqual({ connect: 1, editor: 0 });
  unmount();
  frame.remove();
});

it("in a trusted editor's frame, the editing UI loads too", async () => {
  const frame = frameBy(EDITOR);
  const unmount = await render();
  expect(loaded).toEqual({ connect: 1, editor: 1 }); // the channel's module, imported once
  unmount();
  frame.remove();
});
