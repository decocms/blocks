/**
 * Refuse a section preview requested as a top-level document.
 *
 * `handleRender` renders any registered section with props taken from the
 * request (`?props=` JSON or base64, the POST body, `__decofile`). Sections that
 * write a prop as HTML (rich-text fields, embeds, custom scripts) then put
 * request-controlled markup into a page served from the storefront's own origin:
 * a link to `/live/previews/<section>?props=…` (or `/deco/render/…`) ran the
 * link author's HTML and scripts on the store, logged-in shopper included.
 *
 * The admin never needs that. It loads the preview inside an iframe — bounded
 * by the `frame-ancestors` CSP the worker entry enforces — or fetches it. So
 * Fetch Metadata decides:
 *
 * - `Sec-Fetch-Dest: iframe` / `frame`: the admin preview.
 * - `Sec-Fetch-Dest: empty`: `fetch()`/XHR; the HTML is data to the caller and
 *   is not rendered as a document of this origin.
 * - `Sec-Fetch-Site: same-origin`: a navigation started by the store itself.
 * - no `Sec-Fetch-Dest`: non-browser callers (Next's server-side preview page
 *   fetch, curl, tests) and browsers older than Fetch Metadata.
 *
 * Anything else — `document` (a link, `window.open`, a cross-site form POST),
 * `object`, `embed` — gets a 403 before any section is resolved.
 */

const ALLOWED_DESTS = new Set(["iframe", "frame", "empty"]);

export function isTopLevelPreviewNavigation(request: Request): boolean {
  const dest = request.headers.get("sec-fetch-dest");
  if (!dest || ALLOWED_DESTS.has(dest)) return false;
  return request.headers.get("sec-fetch-site") !== "same-origin";
}

export function topLevelPreviewForbidden(): Response {
  return new Response("Forbidden: section previews render only inside the admin.", {
    status: 403,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
