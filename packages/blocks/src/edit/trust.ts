/**
 * Whom a page framed by the deco Editor talks to, shared by the page's side of
 * editing a section in the preview (`./channel.ts`) and the site widgets'
 * host (`../widget/WidgetHost.tsx`). The rules are the Studio channel's:
 * exact origins only (the binding's `studioOrigins()`, read by
 * `exactOrigins` of `../v8/preview/origins.ts`), the parent window only, and
 * once an editor is bound, its origin alone. Pure, so they are tested
 * without a browser.
 */

/**
 * Where the first message goes: the parent's origin alone where the browser
 * names it (`location.ancestorOrigins[0]`, only when trusted), else each
 * trusted origin (the browser delivers it only to a parent at one of them).
 * Not framed: nowhere.
 */
export function readyTargets(
  trusted: readonly string[],
  framed: boolean,
  ancestorOrigins: ArrayLike<string> | undefined,
): readonly string[] {
  if (!framed) return [];
  if (ancestorOrigins && ancestorOrigins.length > 0) {
    return trusted.includes(ancestorOrigins[0]) ? [ancestorOrigins[0]] : [];
  }
  return trusted;
}

/**
 * Whether the page takes a message: from `parent`, at exactly a trusted
 * origin, and, once an editor is bound (`bound`), from that origin alone.
 */
export function acceptsMessage(
  event: { source: unknown; origin: string },
  parent: unknown,
  trusted: readonly string[],
  bound: string | null,
): boolean {
  if (event.source !== parent || !trusted.includes(event.origin)) return false;
  return bound === null || event.origin === bound;
}

const URL_BASE = "https://widget.invalid";

/**
 * An `asset` answer's URL as the page may use it: an absolute http(s) URL,
 * or a root-relative path (`/assets/a.png`) that stays on the page's origin
 * (not `//host`, nor `/\host` and the like, which the URL parser reads as
 * another host). Anything else (empty, `javascript:`, `data:`, a path without
 * the leading `/`) is `null`.
 */
export function assetUrl(url: string | null): string | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url, URL_BASE);
  } catch {
    return null;
  }
  if (url.startsWith("/")) return parsed.origin === URL_BASE ? url : null;
  return /^https?:\/\//i.test(url) ? url : null;
}

let requestCount = 0;

/** Unique within the page and across remounts, so a late answer can't settle a newer request. */
export function newRequestId(): string {
  requestCount += 1;
  return `${requestCount.toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** Whether this window is in a frame (compared with `Object.is`, a form frame-busting rewrites don't match). */
export function isFramed(): boolean {
  return !Object.is(window.parent, window);
}
