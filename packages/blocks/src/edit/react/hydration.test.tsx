// @vitest-environment jsdom
// A production page: no editor ever framed it, so no edit store exists (this file starts clean).
import { act } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EditableSection, type EditableView } from "./EditableSection.tsx";

describe("EditableSection on a production page", () => {
  it("renders the view once on hydration (no extra render to keep its node)", async () => {
    let renders = 0;
    function Counted({ title }: { title: string }) {
      renders++;
      return <h2>{title}</h2>;
    }
    const view: EditableView<{ title: string }> = { default: Counted };
    const tree = <EditableSection manifestKey="counted" view={view} props={{ title: "Hi" }} />;
    const host = document.createElement("div");
    host.innerHTML = renderToString(tree);
    document.body.append(host);
    renders = 0;
    let root: ReturnType<typeof hydrateRoot> | undefined;
    await act(async () => {
      root = hydrateRoot(host, tree);
    });
    expect(renders).toBe(1);
    expect(host.querySelector('[data-manifest-key="counted"] h2')?.textContent).toBe("Hi");
    await act(async () => root?.unmount());
    host.remove();
  });
});
