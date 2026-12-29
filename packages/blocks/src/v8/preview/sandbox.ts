/**
 * Where deco.chat runs MCP apps: each one in a sandbox at its own origin,
 * `https://<label>.apps.decocms.com`, with a label that changes. An editor that
 * runs as an MCP app frames the site from there, so the Studio channel
 * (`StudioChannel.ts`) lets a parent at such an origin connect.
 *
 * Anyone's MCP app gets an origin of this shape: it says where the parent runs,
 * never whose code it is. Don't import code from it, and don't add it to a
 * `script-src`. No imports: the protocol re-exports it.
 *
 * Tests an exact origin (`MessageEvent.origin`): https, the default port, one
 * label. The channel's inline script embeds it as its source, so no flags.
 */
export const MCP_APP_SANDBOX_ORIGIN = /^https:\/\/[a-z0-9-]+\.apps\.decocms\.com$/;

/**
 * The only paths, on a trusted origin, an app in that sandbox may name as a
 * module: Studio's and deco Editor's built modules. Studio's origin also serves
 * files its users upload, so the origin alone doesn't say whose code a URL is.
 * Tests a parsed URL's `pathname`; no `%`, so nothing a server may decode into
 * another path. Embedded in the inline script as well: no flags.
 */
export const STUDIO_MODULES_PATH = /^\/studio-modules\/[A-Za-z0-9_./-]+$/;
