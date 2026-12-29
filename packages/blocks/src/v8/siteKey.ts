/**
 * A site's two keys, told apart by what their payload says. Both are JWTs under one signing key:
 *
 * - private: `{ site, kid, iat }`, a server secret, for `createCMS({ privateKey })`;
 * - public: `{ use: "analytics", site_id, site_slug, kid, iat }`, for the browser's
 *   `createAnalytics({ publicKey })`. Never a `site`: a key that has one works as a server key.
 *
 * It decodes and never verifies: the collectors check signatures. This only catches a key used in
 * the other one's place, before it is sent anywhere.
 */

/** `dq`: an older browser key. `private`: any token that isn't surely a public key. `other`: no key we know. */
export type SiteKeyKind = "public" | "private" | "dq" | "other";

export function siteKeyKind(key: unknown): SiteKeyKind {
  if (typeof key !== "string") return "other";
  if (key.startsWith("dq_")) return "dq";
  if (!key.includes(".")) return "other";
  const claims = siteKeyClaims(key);
  const isPublic =
    claims?.use === "analytics" && typeof claims.site_id === "string" && !("site" in claims);
  return isPublic ? "public" : "private";
}

/** A key for the browser, signed or `dq_`: never a server credential. */
export function isBrowserKey(key: unknown): boolean {
  const kind = siteKeyKind(key);
  return kind === "public" || kind === "dq";
}

/** What a signed key says, not verified; `null` when it isn't a JWT. */
export function siteKeyClaims(token: string): Record<string, unknown> | null {
  const segments = token.split(".");
  if (segments.length !== 3 || !segments.every((s) => /^[\w-]+$/.test(s))) return null;
  try {
    const value: unknown = JSON.parse(
      atob((segments[1] as string).replaceAll("-", "+").replaceAll("_", "/")),
    );
    return typeof value === "object" ? (value as Record<string, unknown> | null) : null;
  } catch {
    return null;
  }
}
