const ADMIN_ORIGINS = new Set([
  "https://admin.deco.cx",
  "https://v0-admin.deco.cx",
  "https://play.deco.cx",
  "https://admin-cx.deco.page",
  "https://deco.chat",
  "https://admin.decocms.com",
  "https://decocms.com",
]);

/**
 * Register additional allowed admin origins.
 * Useful for self-hosted admin UIs or custom dashboards.
 */
export function registerAdminOrigin(origin: string): void {
  ADMIN_ORIGINS.add(origin);
}

/**
 * Register multiple additional allowed admin origins.
 */
export function registerAdminOrigins(origins: string[]): void {
  for (const origin of origins) {
    ADMIN_ORIGINS.add(origin);
  }
}

/** Parse an Origin/Referer header value to a hostname, or "" if it is not a URL. */
function hostnameOf(value: string): string {
  try {
    return new URL(value).hostname;
  } catch {
    return "";
  }
}

/**
 * True when `value` (an Origin or Referer header) is an exact allowed admin
 * origin or a loopback dev origin.
 *
 * Matching is by parsed hostname equality, NOT substring/prefix. The previous
 * `origin.includes("localhost")` / `origin.startsWith(domain)` checks accepted
 * attacker-controlled lookalikes — `https://localhost.attacker.tld` and
 * `https://admin.deco.cx.attacker.tld` both passed — which, combined with the
 * credentialed CORS below, let any site read admin/preview responses with the
 * victim's cookies.
 */
export function isAllowedAdminOrigin(value: string | null | undefined): boolean {
  if (!value) return false;
  const host = hostnameOf(value);
  if (!host) return false;
  // `*.localhost` and loopback are reserved (RFC 6761 / RFC 5735): not publicly
  // registrable, so they cannot be spoofed by an external origin.
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "127.0.0.1" || host === "::1") return true;
  for (const domain of ADMIN_ORIGINS) {
    if (hostnameOf(domain) === host) return true;
  }
  return false;
}

export function isAdminOrLocalhost(request: Request): boolean {
  const origin = request.headers.get("origin") || request.headers.get("referer") || "";
  return isAllowedAdminOrigin(origin);
}

/**
 * CORS headers for the admin protocol routes (`/live/_meta`, `/.decofile`,
 * `/deco/render`, `/deco/invoke`).
 *
 * Credentialed CORS (`Access-Control-Allow-Credentials: true`) is emitted ONLY
 * for an exact allowed admin origin. For any other origin no
 * `Access-Control-Allow-Origin` is returned, so a browser blocks the
 * cross-origin read. Reflecting an arbitrary Origin together with
 * `Allow-Credentials: true` (the previous behavior) let any website read these
 * credentialed responses — including preview/render output produced by
 * request-scoped loaders running under the victim's session cookies.
 */
export function corsHeaders(request: Request): Record<string, string> {
  const base: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, If-None-Match",
    Vary: "Origin",
  };

  const origin = request.headers.get("origin");
  if (origin && isAllowedAdminOrigin(origin)) {
    base["Access-Control-Allow-Origin"] = origin;
    base["Access-Control-Allow-Credentials"] = "true";
  }
  return base;
}
