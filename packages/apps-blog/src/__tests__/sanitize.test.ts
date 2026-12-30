import { describe, expect, it } from "vitest";
import { hardSanitize } from "../utils/hardSanitize";
import { sanitizeHtml } from "../utils/sanitizeHtml";

// Regression coverage for the reflected-XSS bypasses of the former lightweight
// `sanitizeHtml` (V7-8). Every rich-text block renders through `sanitizeHtml`,
// which now delegates to `hardSanitize`; both must neutralize these vectors.
describe.each([
  ["sanitizeHtml", sanitizeHtml],
  ["hardSanitize", hardSanitize],
])("%s", (_name, sanitize) => {
  it("strips both tags of a <script> whose close tag is mangled", () => {
    // In a browser `</script/x>` and `</script foo>` still close the element,
    // so leaving the opening `<script>` would execute. Both tags must go; the
    // leftover body is then inert text.
    for (const close of ["</script/x>", "</script foo>", "</script\n>"]) {
      const out = sanitize(`before<script>alert(1)${close}after`);
      expect(out.toLowerCase()).not.toContain("<script");
      expect(out.toLowerCase()).not.toContain("</script");
    }
  });

  it("removes svg carrying a slash-separated onload", () => {
    const out = sanitize('<svg/onload=alert(1)>x</svg>');
    expect(out.toLowerCase()).not.toContain("onload");
    expect(out.toLowerCase()).not.toContain("<svg");
  });

  it("strips slash-separated event handlers on retained elements", () => {
    const out = sanitize('<img/onerror=alert(1) src=x>');
    expect(out.toLowerCase()).not.toContain("onerror");
  });

  it("strips whitespace-separated event handlers", () => {
    const out = sanitize('<a href="/ok" onclick="steal()">x</a>');
    expect(out.toLowerCase()).not.toContain("onclick");
  });

  it("neutralizes javascript: urls", () => {
    const out = sanitize('<a href="javascript:alert(1)">x</a>');
    expect(out.toLowerCase()).not.toContain("javascript:");
  });

  it("keeps benign inline markup and safe links", () => {
    const out = sanitize('<p>hello <strong>world</strong> <a href="/path">link</a></p>');
    expect(out).toContain("<strong>world</strong>");
    expect(out).toContain('href="/path"');
  });
});
