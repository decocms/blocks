import { describe, expect, it } from "vitest";
import { hardSanitize } from "./hardSanitize";

describe("hardSanitize — execution/XSS vectors stay blocked", () => {
  it("drops <script> with its content", () => {
    expect(hardSanitize('a<script>alert(1)</script>b')).toBe("ab");
  });

  it("drops a mangled close tag that browsers still close (</script/x>)", () => {
    // The security property is that no <script> element survives; any leftover
    // `alert(1)` is then inert text, not an executable script body.
    const out = hardSanitize("<script>alert(1)</script/x>");
    expect(out.toLowerCase()).not.toMatch(/<\/?script/);
  });

  it("strips inline event handlers, keeping the element", () => {
    expect(hardSanitize('<img src="/a.png" onerror="alert(1)">')).not.toMatch(/onerror/i);
  });

  it("strips slash-separated event handlers (<img/onerror=…>)", () => {
    expect(hardSanitize('<img/onerror=alert(1) src=x>')).not.toMatch(/onerror/i);
  });

  it("neutralizes javascript: in href", () => {
    expect(hardSanitize('<a href="javascript:alert(1)">x</a>')).toContain('href="#"');
  });

  it("removes <svg> (can carry script/handlers)", () => {
    expect(hardSanitize('<svg onload="alert(1)"></svg>')).toBe("");
  });

  it("removes <form>/<object>/<embed> with content", () => {
    expect(hardSanitize('<form action="/x"><input></form>')).toBe("");
    expect(hardSanitize('<object data="x.swf"></object>')).toBe("");
  });

  it("strips srcdoc even on an otherwise-allowed embed", () => {
    const out = hardSanitize(
      '<iframe src="https://www.youtube.com/embed/abc" srcdoc="<script>alert(1)</script>"></iframe>',
    );
    expect(out).not.toMatch(/srcdoc/i);
  });
});

describe("hardSanitize — <iframe> embed allowlist", () => {
  it("keeps a YouTube embed, rebuilt with a safe attribute set", () => {
    const out = hardSanitize(
      '<iframe width="560" height="315" src="https://www.youtube.com/embed/abc123" allowfullscreen></iframe>',
    );
    expect(out).toContain('src="https://www.youtube.com/embed/abc123"');
    expect(out).toContain('width="560"');
    expect(out).toContain('height="315"');
    expect(out).toContain('sandbox="allow-scripts allow-same-origin allow-popups allow-presentation"');
    expect(out).toContain('loading="lazy"');
  });

  it("keeps Vimeo / Spotify / Google Maps embeds", () => {
    expect(hardSanitize('<iframe src="https://player.vimeo.com/video/1"></iframe>')).toContain(
      "player.vimeo.com",
    );
    expect(hardSanitize('<iframe src="https://open.spotify.com/embed/track/1"></iframe>')).toContain(
      "open.spotify.com",
    );
    expect(
      hardSanitize('<iframe src="https://www.google.com/maps/embed?pb=1"></iframe>'),
    ).toContain("google.com/maps");
  });

  it("drops an iframe from a non-allowlisted host, with its content", () => {
    expect(hardSanitize('<iframe src="https://evil.example.com/x"></iframe>')).toBe("");
  });

  it("drops google.com iframes that are not /maps", () => {
    expect(hardSanitize('<iframe src="https://www.google.com/search?q=x"></iframe>')).toBe("");
  });

  it("drops an iframe whose src is javascript:/relative/missing", () => {
    expect(hardSanitize('<iframe src="javascript:alert(1)"></iframe>')).toBe("");
    expect(hardSanitize('<iframe src="/local"></iframe>')).toBe("");
    expect(hardSanitize("<iframe></iframe>")).toBe("");
  });
});

describe("hardSanitize — inline style is preserved but filtered", () => {
  it("keeps safe typography/color/alignment declarations", () => {
    const out = hardSanitize(
      '<p style="text-align:center;font-size:18pt;color:#c00">hi</p>',
    );
    expect(out).toContain("text-align: center");
    expect(out).toContain("font-size: 18pt");
    expect(out).toContain("color: #c00");
  });

  it("drops clickjacking/overlay props (position, z-index, transform)", () => {
    const out = hardSanitize(
      '<div style="position:fixed;top:0;z-index:9999;color:red">x</div>',
    );
    expect(out).toContain("color: red");
    expect(out).not.toMatch(/position/i);
    expect(out).not.toMatch(/z-index/i);
  });

  it("drops declarations that smuggle a scheme or expression", () => {
    const out = hardSanitize(
      `<p style="background:url(javascript:alert(1));color:blue">x</p>`,
    );
    expect(out).not.toMatch(/url\(/i);
    expect(out).not.toMatch(/javascript:/i);
    expect(out).toContain("color: blue");
  });

  it("removes the style attribute entirely when nothing survives", () => {
    expect(hardSanitize('<p style="position:absolute">x</p>')).toBe("<p>x</p>");
  });
});

describe("hardSanitize — benign content survives unchanged", () => {
  it("keeps basic inline formatting and safe links", () => {
    const input = '<p>Hello <strong>world</strong> <a href="https://x.com">link</a></p>';
    expect(hardSanitize(input)).toBe(input);
  });
});
