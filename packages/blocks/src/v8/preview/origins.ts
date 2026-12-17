/**
 * The exact Studio origins a page trusts, as the binding passed them: shared
 * by the Studio channel (`StudioChannel.ts`) and the site widgets' host
 * (`src/widget/WidgetHost.tsx`), so both read one list the same way.
 */

/** `value` as an exact http(s) origin (`https://host[:port]`; no wildcard), or `""`. */
function asOrigin(value: unknown): string {
  if (typeof value !== "string") return "";
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    // A host name or an IP address: a URL parser accepts `*` in a host, which a
    // CSP source would read as a wildcard.
    if (!/^(\[[0-9a-f:.]+\]|[a-z0-9_.-]+)$/.test(url.hostname)) return "";
    return value === url.origin || value === `${url.origin}/` ? url.origin : "";
  } catch {
    return "";
  }
}

/** The valid origins of `list`, normalized, each once. */
export function exactOrigins(list: readonly string[] | undefined): string[] {
  return [...new Set((Array.isArray(list) ? list : []).map(asOrigin).filter(Boolean))];
}
