// @vitest-environment jsdom
/**
 * `DecoPreview` (and so `DecoDocument`) with the site's views: in the
 * editor's frame, `EditHost` posts `ready` with the editable sections' keys
 * once the router has resolved the page, and again after a navigation.
 */
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { DecoPreview } from "./DecoDocument.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EDITOR = "https://editor.decocms.com";
const realParent = window.parent;

afterEach(() => {
  Object.defineProperty(window, "parent", { value: realParent, configurable: true });
  vi.restoreAllMocks();
});

it("posts ready with the views that have Edit, after each navigation", async () => {
  const frame = document.body.appendChild(document.createElement("iframe"));
  const parent = frame.contentWindow as Window;
  const posted = vi.spyOn(parent, "postMessage").mockImplementation(() => {});
  Object.defineProperty(window, "parent", { value: parent, configurable: true });
  Object.defineProperty(window.location, "ancestorOrigins", {
    value: [EDITOR],
    configurable: true,
  });

  const views = {
    hero: { default: () => null, Edit: () => null },
    footer: { default: () => null },
  };
  const rootRoute = createRootRoute({
    component: () => (
      <>
        <Outlet />
        <DecoPreview site="acme" views={views} studioOrigins={[EDITOR]} />
      </>
    ),
  });
  const page = createRoute({ getParentRoute: () => rootRoute, path: "$", component: () => null });
  const router = createRouter({
    routeTree: rootRoute.addChildren([page]),
    history: createMemoryHistory({ initialEntries: ["/a"] }),
  });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    const ready = () =>
      posted.mock.calls.filter(
        ([message]) => (message as { type: string }).type === "deco:edit:ready",
      );
    await vi.waitFor(() => expect(ready()).toHaveLength(1));
    expect(ready()[0]).toEqual([{ type: "deco:edit:ready", version: 1, keys: ["hero"] }, EDITOR]);
    await act(async () => router.navigate({ to: "/b" }));
    await vi.waitFor(() => expect(ready()).toHaveLength(2));
  } finally {
    act(() => root.unmount());
    frame.remove();
    delete (window.location as { ancestorOrigins?: unknown }).ancestorOrigins;
  }
});
