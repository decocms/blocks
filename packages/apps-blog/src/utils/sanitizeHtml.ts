import { hardSanitize } from "./hardSanitize";

/**
 * HTML sanitizer for CMS-provided rich-text, safe in both SSR and browser
 * without external dependencies.
 *
 * This is now a thin alias over the single, audited `hardSanitize`: one sink
 * behind the stable export so every rich-text block (Paragraph, Heading, List,
 * Callout, Checklist, Comparison, CardGroup, Steps) is covered identically. The
 * previous lightweight regex missed mangled close tags (`</script/x>`) and
 * slash-separated handlers (`<img/onerror=…>`), which were reflected-XSS
 * primitives over the unauthenticated `/deco/render` surface.
 *
 * `hardSanitize` removes execution/navigation vectors while PRESERVING benign
 * rich-text: allowlisted embeds (YouTube/Vimeo/Maps) and a safe inline-`style`
 * subset survive, so this does not flatten existing content.
 */
export function sanitizeHtml(raw: string | null | undefined): string {
  return hardSanitize(raw);
}

/**
 * Returns a safe href: allows http, https, mailto, tel, and hash-only links.
 * Falls back to "#" for anything else (e.g. javascript: URIs).
 */
export function sanitizeHref(href: string | null | undefined): string {
  if (!href) return "#";
  const trimmed = href.trim();
  if (
    /^https?:\/\//i.test(trimmed) ||
    /^mailto:/i.test(trimmed) ||
    /^tel:/i.test(trimmed) ||
    /^#/.test(trimmed) ||
    /^\//.test(trimmed)
  ) {
    return trimmed;
  }
  return "#";
}
