import { describe, expect, it } from "vitest";
import { exactOrigins } from "../v8/preview/origins.ts";
import { acceptsMessage, assetUrl, newRequestId, readyTargets } from "./trust.ts";

const EDITOR = "https://editor.decocms.com";
const STUDIO = "https://studio.decocms.com";
const trusted = [EDITOR, STUDIO];

describe("whom a framed page talks to (site widgets, editing in the preview)", () => {
  it("exactOrigins keeps exact http(s) origins only", () => {
    expect(
      exactOrigins([
        EDITOR,
        `${STUDIO}/`,
        EDITOR,
        "http://localhost:3000",
        "https://*.decocms.com",
        "https://editor.decocms.com/path",
        "javascript:alert(1)",
        "'self'",
        "",
      ]),
    ).toEqual([EDITOR, STUDIO, "http://localhost:3000"]);
    expect(exactOrigins("https://editor.decocms.com" as unknown as string[])).toEqual([]);
    expect(exactOrigins(undefined)).toEqual([]);
  });

  it("the first message goes nowhere unframed, to the named parent when trusted, else to every trusted origin", () => {
    expect(readyTargets(trusted, false, [EDITOR])).toEqual([]);
    expect(readyTargets(trusted, true, [EDITOR, "https://other.example"])).toEqual([EDITOR]);
    expect(readyTargets(trusted, true, ["https://evil.example"])).toEqual([]);
    expect(readyTargets(trusted, true, undefined)).toEqual(trusted);
    expect(readyTargets(trusted, true, [])).toEqual(trusted);
    expect(readyTargets([], true, undefined)).toEqual([]);
  });

  it("a message is accepted from the parent at a trusted origin, then from the bound one alone", () => {
    const parent = {};
    expect(acceptsMessage({ source: parent, origin: EDITOR }, parent, trusted, null)).toBe(true);
    expect(acceptsMessage({ source: {}, origin: EDITOR }, parent, trusted, null)).toBe(false);
    expect(acceptsMessage({ source: null, origin: EDITOR }, parent, trusted, null)).toBe(false);
    expect(
      acceptsMessage({ source: parent, origin: "https://evil.example" }, parent, trusted, null),
    ).toBe(false);
    expect(acceptsMessage({ source: parent, origin: `${EDITOR}:443` }, parent, trusted, null)).toBe(
      false,
    );
    expect(acceptsMessage({ source: parent, origin: STUDIO }, parent, trusted, EDITOR)).toBe(false);
    expect(acceptsMessage({ source: parent, origin: EDITOR }, parent, trusted, EDITOR)).toBe(true);
  });

  it("an asset URL is used only when absolute http(s) or root-relative on the page", () => {
    expect(assetUrl("https://cdn.example/a.png")).toBe("https://cdn.example/a.png");
    expect(assetUrl("/assets/a.png")).toBe("/assets/a.png");
    for (const url of [
      null,
      "",
      "javascript:alert(1)",
      "data:image/png;base64,AA",
      "a.png",
      "//evil.example/a.png",
      "/\\evil.example/a.png",
    ]) {
      expect(assetUrl(url), String(url)).toBeNull();
    }
  });

  it("request ids are unique and at most 64 characters", () => {
    const ids = Array.from({ length: 50 }, newRequestId);
    expect(new Set(ids).size).toBe(50);
    for (const id of ids) expect(id.length).toBeLessThanOrEqual(64);
  });
});
