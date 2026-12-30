import { warnIfNoPageviews } from "@decocms/blocks/sdk/pageviewGuard";
import { RequestContext } from "@decocms/blocks/sdk/requestContext";

/**
 * Server-only, renders nothing: one `console.warn` per isolate when a page on a
 * non-local host went out with NO pageview collector — neither Deco Analytics
 * (`Stats`) nor OneDollarStats rendered, and `DECO_ANALYTICS_ENABLED` is not
 * `"false"`. See `@decocms/blocks/sdk/pageviewGuard`.
 *
 * `DecoRootLayout` renders it last in `<body>`, after the outlet and the
 * site's children, so a tracker mounted anywhere in the shell has already
 * rendered (and flagged itself) when this runs. The host comes from the
 * `RequestContext` `createDecoWorkerEntry` opens; without one the host is
 * unknown and nothing is logged.
 *
 * Returns `null` on server and client alike, so it cannot affect hydration.
 */
export function PageviewCollectorCheck() {
  if (typeof window === "undefined") {
    try {
      const url = RequestContext.current?.request.url;
      warnIfNoPageviews(url ? new URL(url).host : undefined);
    } catch {
      // A diagnostic must never break a render.
    }
  }
  return null;
}
