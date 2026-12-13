import { hardSanitize } from "./hardSanitize";

/**
 * Allowlist-based HTML sanitizer for CMS-provided markup, usable in both server
 * (SSR) and browser contexts without external dependencies.
 *
 * This now delegates to `hardSanitize`. The previous lightweight implementation
 * only stripped `<script>`/`<style>` pairs and whitespace-prefixed `on*`
 * handlers, which is bypassable: a mangled close tag (`</script/x>`,
 * `</script foo>`) left the opening `<script>` intact, and `<svg/onload=…>` or
 * `<img/onerror=…>` slipped past both the element and handler filters because
 * `/` is an attribute separator the regex did not treat as whitespace. Every
 * block that renders rich text (`Paragraph`, `Heading`, `List`, `Callout`, …)
 * reaches this sink with caller-controlled props via `/deco/render`, so the
 * weaker variant was a reflected-XSS primitive. Delegating keeps one audited
 * sanitizer behind this stable export.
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
