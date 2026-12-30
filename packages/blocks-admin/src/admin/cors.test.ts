import { describe, expect, it } from "vitest";
import { corsHeaders, isAdminOrLocalhost, isAllowedAdminOrigin } from "./cors";

const req = (origin?: string, referer?: string) =>
  new Request("https://site.example/deco/render", {
    headers: {
      ...(origin ? { origin } : {}),
      ...(referer ? { referer } : {}),
    },
  });

describe("isAllowedAdminOrigin", () => {
  it("accepts exact admin origins and loopback", () => {
    for (const o of [
      "https://admin.deco.cx",
      "https://decocms.com",
      "http://localhost:3000",
      "http://127.0.0.1:8787",
      "http://site.localhost:5173",
    ]) {
      expect(isAllowedAdminOrigin(o)).toBe(true);
    }
  });

  it("rejects lookalike hosts (prefix/substring bypass)", () => {
    for (const o of [
      "https://localhost.attacker.tld",
      "https://admin.deco.cx.attacker.tld",
      "https://decocms.com.evil.example",
      "https://evil.example",
      "https://notdecocms.com",
    ]) {
      expect(isAllowedAdminOrigin(o)).toBe(false);
    }
    expect(isAllowedAdminOrigin("")).toBe(false);
    expect(isAllowedAdminOrigin(null)).toBe(false);
  });
});

describe("corsHeaders", () => {
  it("emits credentialed CORS only for an allowed origin", () => {
    const h = corsHeaders(req("https://admin.deco.cx"));
    expect(h["Access-Control-Allow-Origin"]).toBe("https://admin.deco.cx");
    expect(h["Access-Control-Allow-Credentials"]).toBe("true");
  });

  it("does not reflect an arbitrary origin or allow credentials", () => {
    const h = corsHeaders(req("https://evil.example"));
    expect(h["Access-Control-Allow-Origin"]).toBeUndefined();
    expect(h["Access-Control-Allow-Credentials"]).toBeUndefined();
    expect(h.Vary).toBe("Origin");
  });

  it("returns no ACAO when there is no Origin header", () => {
    const h = corsHeaders(req());
    expect(h["Access-Control-Allow-Origin"]).toBeUndefined();
  });
});

describe("isAdminOrLocalhost", () => {
  it("falls back to Referer and matches by hostname", () => {
    expect(isAdminOrLocalhost(req(undefined, "https://admin.deco.cx/some/path"))).toBe(true);
    expect(isAdminOrLocalhost(req(undefined, "https://admin.deco.cx.attacker.tld/x"))).toBe(false);
  });
});
