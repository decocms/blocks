/**
 * Stricter, dependency-free HTML sanitizer for blocks that render CMS-provided
 * markup (Table cells, and — via `sanitizeHtml` — every rich-text block). It is
 * the single hardening sink: hardening it once protects every consumer.
 *
 * Security posture — it neutralizes the execution/navigation vectors:
 *  - Removes dangerous elements together with their content (script, style,
 *    object, embed, applet, form, svg, math, template, noscript, base, link,
 *    meta, frame, frameset), plus any leftover open/close/self-closing tags
 *  - Strips inline event-handler attributes (on*) and `srcdoc`
 *  - Neutralizes javascript:, data: and vbscript: protocols in url-bearing
 *    attributes (href, src, action, formaction, xlink:href), decoding entities
 *    and stripping whitespace/control chars first so obfuscated schemes are
 *    caught, while harmless values like "data-*" or "javascriptX" are preserved
 *
 * Content posture — it PRESERVES legitimate rich-text instead of flattening it:
 *  - `<iframe>` is kept ONLY when its `src` host is on an embed allowlist
 *    (YouTube/Vimeo/Google Maps/Spotify/SoundCloud); the kept frame is rebuilt
 *    with a safe attribute set (forced `sandbox`, `loading=lazy`, no srcdoc,
 *    no on-handlers, no style). Any other iframe is removed. This saves embedded
 *    videos/maps, which
 *    are first-class blog content, without reopening the arbitrary-frame vector.
 *  - inline `style=` is kept but its value is filtered to a safe property
 *    allowlist (typography/color/spacing), dropping anything that enables
 *    clickjacking/overlays (position, z-index, transform) or smuggles a scheme
 *    (`url(`, `expression`, `behavior`, `@import`). A rich-text editor emits
 *    inline styles for font-size/color/alignment; stripping them all silently
 *    reformats existing content.
 *
 * Note: this is a pragmatic denylist — not a full HTML parser. Keep the content
 * model simple (text + basic inline/formatting markup + allowlisted embeds).
 */
const DANGEROUS_ELEMENTS = [
  "script",
  "style",
  "object",
  "embed",
  "applet",
  "form",
  "svg",
  "math",
  "template",
  "noscript",
  "base",
  "link",
  "meta",
  "frame",
  "frameset",
];

const URL_ATTRS = "href|src|action|formaction|xlink:href";
const DANGEROUS_PROTOCOLS = "javascript|data|vbscript";

// Captures a url-bearing attribute and its value (double/single-quoted or bare).
const URL_ATTR_RE = new RegExp(`\\b(${URL_ATTRS})\\s*=\\s*("[^"]*"|'[^']*'|[^\\s>]+)`, "gi");
// A dangerous scheme must be a real scheme: name immediately followed by ":".
const DANGEROUS_SCHEME_RE = new RegExp(`^(?:${DANGEROUS_PROTOCOLS}):`, "i");

function toCodePoint(n: number): string {
  return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
}

/** Decode the HTML entities most commonly used to smuggle a scheme past a filter. */
function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => toCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (_, dec) => toCodePoint(parseInt(dec, 10)))
    .replace(/&colon;/gi, ":")
    .replace(/&tab;/gi, "\t")
    .replace(/&newline;/gi, "\n");
}

/**
 * True when an attribute value resolves to a dangerous URL scheme. The value is
 * decoded and stripped of whitespace/control chars first, since browsers ignore
 * those within a scheme (e.g. `java\tscript:` and `&#106;avascript:`).
 */
function hasDangerousScheme(value: string): boolean {
  const normalized = decodeEntities(value)
    // Control chars are intentional: browsers strip C0 controls/whitespace from
    // a URL scheme, so an attacker can hide one inside `javascript:`.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: see above
    .replace(/[\s\u0000-\u001f]+/g, "")
    .toLowerCase();
  return DANGEROUS_SCHEME_RE.test(normalized);
}

// -------------------------------------------------------------------------
// <iframe> embed allowlist
// -------------------------------------------------------------------------

/** Hosts whose iframes are legitimate embedded content (video/map/audio). */
function isAllowedEmbedHost(host: string, pathname: string): boolean {
  const h = host.toLowerCase();
  if (/(^|\.)youtube\.com$/.test(h) || /(^|\.)youtube-nocookie\.com$/.test(h)) return true;
  if (/(^|\.)vimeo\.com$/.test(h)) return true; // player.vimeo.com
  if (/(^|\.)spotify\.com$/.test(h)) return true; // open.spotify.com
  if (/(^|\.)soundcloud\.com$/.test(h)) return true; // w.soundcloud.com
  // Google Maps embed only — not the whole google.com surface.
  if (/(^|\.)google\.(com|[a-z]{2,3}(\.[a-z]{2})?)$/.test(h) && /\/maps\b/.test(pathname)) {
    return true;
  }
  return false;
}

/** Extract a single attribute's value from a start-tag string. */
function attrValue(tag: string, name: string): string | undefined {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  if (!m) return undefined;
  return (m[2] ?? m[3] ?? m[4] ?? "").trim();
}

/** Keep allowlisted embeds (rebuilt with a safe attribute set); drop the rest. */
function sanitizeIframes(html: string): string {
  // Match the whole element (with optional content/close tag) so a dropped
  // iframe leaves nothing behind.
  return html.replace(/<iframe\b[^>]*>(?:[\s\S]*?<\/iframe\s*>)?/gi, (match) => {
    const startTag = match.match(/<iframe\b[^>]*>/i)?.[0] ?? match;
    const rawSrc = attrValue(startTag, "src");
    if (!rawSrc) return "";
    const src = decodeEntities(rawSrc);
    // Reject anything that could break out of the attribute or isn't a plain URL.
    if (/["'<>]/.test(src) || hasDangerousScheme(src)) return "";
    let url: URL;
    try {
      url = new URL(src);
    } catch {
      return ""; // relative/invalid src is never a legit cross-origin embed
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    if (!isAllowedEmbedHost(url.hostname, url.pathname)) return "";

    const dim = (n: string | undefined) => (n && /^\d{1,4}$/.test(n) ? n : undefined);
    const w = dim(attrValue(startTag, "width"));
    const h = dim(attrValue(startTag, "height"));
    const title = attrValue(startTag, "title");
    const parts = [
      `<iframe src="${url.href}"`,
      w ? ` width="${w}"` : "",
      h ? ` height="${h}"` : "",
      title ? ` title="${title.replace(/"/g, "&quot;").replace(/[<>]/g, "")}"` : "",
      ` loading="lazy" referrerpolicy="no-referrer"`,
      ` sandbox="allow-scripts allow-same-origin allow-popups allow-presentation"`,
      ` allowfullscreen></iframe>`,
    ];
    return parts.join("");
  });
}

// -------------------------------------------------------------------------
// inline style= allowlist
// -------------------------------------------------------------------------

/** CSS properties that are safe presentational formatting for rich text. */
const STYLE_PROP_ALLOW = new Set([
  "text-align",
  "text-decoration",
  "text-transform",
  "text-indent",
  "text-wrap",
  "font",
  "font-size",
  "font-weight",
  "font-style",
  "font-family",
  "font-variant",
  "color",
  "background",
  "background-color",
  "line-height",
  "letter-spacing",
  "word-spacing",
  "white-space",
  "vertical-align",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "padding",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "list-style",
  "list-style-type",
  "width",
  "max-width",
  "height",
  "max-height",
]);

/** Value tokens that can smuggle script/behavior into an otherwise-safe prop. */
const DANGEROUS_STYLE_VALUE =
  /url\s*\(|expression\s*\(|javascript:|vbscript:|behavior\s*:|@import|\/\*|-moz-binding/i;

/** Keep only allowlisted, non-dangerous declarations; return "" to drop the attr. */
function sanitizeStyleValue(value: string): string {
  const kept: string[] = [];
  for (const decl of decodeEntities(value).split(";")) {
    const idx = decl.indexOf(":");
    if (idx === -1) continue;
    const prop = decl.slice(0, idx).trim().toLowerCase();
    const val = decl.slice(idx + 1).trim();
    if (!prop || !val) continue;
    if (!STYLE_PROP_ALLOW.has(prop)) continue;
    if (DANGEROUS_STYLE_VALUE.test(val)) continue;
    if (/["'<>]/.test(val)) continue; // never let a value break the attribute
    kept.push(`${prop}: ${val}`);
  }
  return kept.join("; ");
}

export function hardSanitize(raw: string | null | undefined): string {
  if (!raw) return "";

  let html = raw;

  for (const tag of DANGEROUS_ELEMENTS) {
    // Remove the element with its content, then any stray open/close/self-closing tag.
    html = html
      .replace(new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}\\s*>`, "gi"), "")
      .replace(new RegExp(`<\\/?${tag}\\b[^>]*>`, "gi"), "");
  }

  // Keep allowlisted embeds, drop the rest, before the attribute passes below
  // (the rebuilt frames carry none of the attributes those passes target).
  html = sanitizeIframes(html);

  return (
    html
      // Inline event handlers (onclick, onerror, …). `/` is an attribute-name
      // separator too, so `<img/onerror=…>` must be caught — match `[\s/]+`.
      .replace(/[\s/]+on\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
      // srcdoc smuggles an inline document into iframes — always strip it.
      .replace(/[\s/]+srcdoc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
      // Inline style: keep a safe formatting subset, drop the rest.
      .replace(/[\s/]+style\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi, (_m, dq, sq, bare) => {
        const clean = sanitizeStyleValue(dq ?? sq ?? bare ?? "");
        return clean ? ` style="${clean}"` : "";
      })
      // Neutralize dangerous protocols in url-bearing attributes. One pass handles
      // quoted and unquoted values identically: decode/normalize, then require a
      // real dangerous scheme followed by ":" (so harmless "data-*"/"javascriptX"
      // values are left intact).
      .replace(URL_ATTR_RE, (match, attr, value) => {
        const quote = value[0] === '"' || value[0] === "'" ? value[0] : "";
        const inner = quote ? value.slice(1, -1) : value;
        if (!hasDangerousScheme(inner)) return match;
        const q = quote || '"';
        return `${attr}=${q}#${q}`;
      })
  );
}
