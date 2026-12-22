import { DecoDocument } from "@decocms/tanstack/react";
import { createRootRoute } from "@tanstack/react-router";
import { views } from "../views";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "Deco example" },
    ],
  }),
  // With the views, the deco Editor can edit a section that exports `Edit` in place, in its preview.
  component: () => <DecoDocument site="tanstack-worker-smoke" views={views} />,
});
