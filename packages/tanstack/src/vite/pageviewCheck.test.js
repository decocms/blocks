// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  evaluatePageviewSources,
  parseJsonc,
  readWranglerVars,
  scanSource,
  statsConfigured,
} from "./pageviewCheck.js";
import { decoVitePlugin } from "./plugin.js";

let root;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "pv-check-"));
  mkdirSync(path.join(root, "src", "routes"), { recursive: true });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const LAYOUT_ID = "/repo/node_modules/@decocms/tanstack/src/hooks/DecoRootLayout.tsx";
function siteFile(rel, code) {
  const f = path.join(root, rel);
  writeFileSync(f, code);
  return f;
}
const PLAIN_ROOT = `import { DecoRootLayout } from "@decocms/tanstack";
export function R() { return <DecoRootLayout siteName="x" />; }`;

describe("scanSource", () => {
  it.each([
    ['<DecoRootLayout siteName="x" oneDollarStats />', true],
    ['<DecoRootLayout siteName="x"\n  oneDollarStats\n/>', true],
    ["<DecoRootLayout oneDollarStats={true} />", true],
    ['<DecoRootLayout oneDollarStats={{ collectorAddress: "x" }} />', true],
    ["<DecoRootLayout oneDollarStats={false} />", false],
    ['<DecoRootLayout siteName="x" />', false],
    ["// <DecoRootLayout oneDollarStats />\n<DecoRootLayout />", false],
  ])("layout flag: %s → %s", (code, expected) => {
    expect(scanSource(code).layoutFlag).toBe(expected);
  });
  it("hand-mounted component, but not one only mentioned in a comment", () => {
    expect(scanSource("<OneDollarStats />").handMounted).toBe(true);
    expect(scanSource("/* mount <OneDollarStats /> */").handMounted).toBe(false);
  });
});

describe("wrangler vars", () => {
  it("jsonc with comments, URLs in strings and trailing commas; env.* vars count", () => {
    writeFileSync(
      path.join(root, "wrangler.jsonc"),
      `{
        // site
        "name": "x", /* block */
        "vars": { "DECO_ANALYTICS_ORIGIN": "https://a.example/x", },
        "env": { "staging": { "vars": { "DECO_ANALYTICS_SITE_KEY": "dq_k" } } },
      }`,
    );
    expect(readWranglerVars(root)).toEqual({
      DECO_ANALYTICS_ORIGIN: "https://a.example/x",
      DECO_ANALYTICS_SITE_KEY: "dq_k",
    });
  });
  it("toml [vars]", () => {
    writeFileSync(
      path.join(root, "wrangler.toml"),
      `name = "x"\n[vars]\nDECO_ANALYTICS_SITE_KEY = "dq_t"\n[other]\nFOO = "1"\n`,
    );
    expect(readWranglerVars(root)).toEqual({ DECO_ANALYTICS_SITE_KEY: "dq_t" });
  });
  it("parseJsonc keeps // inside strings", () => {
    expect(parseJsonc('{"a":"http://x//y"}')).toEqual({ a: "http://x//y" });
  });
});

describe("statsConfigured mirrors Stats' gate", () => {
  it.each([
    [{}, false],
    [{ DECO_ANALYTICS_SITE_KEY: "k" }, true],
    [{ DECO_ANALYTICS_FIRST_PARTY: "true" }, true],
    [{ DECO_ANALYTICS_ORIGIN: "" }, true],
    [{ DECO_ANALYTICS_ENABLED: "false", DECO_ANALYTICS_SITE_KEY: "k" }, false],
  ])("%j → %s", (env, expected) => expect(statsConfigured(env)).toBe(expected));
});

describe("evaluatePageviewSources", () => {
  it("null when DecoRootLayout is not in the graph", () => {
    expect(
      evaluatePageviewSources({ moduleIds: [siteFile("src/a.tsx", "x")], root, env: {} }),
    ).toBeNull();
  });
  it("not ok: plain root, no key", () => {
    const ids = [LAYOUT_ID, siteFile("src/routes/__root.tsx", PLAIN_ROOT)];
    expect(evaluatePageviewSources({ moduleIds: ids, root, env: {} })?.ok).toBe(false);
  });
  it("ok: layout flag", () => {
    const ids = [
      LAYOUT_ID,
      siteFile("src/routes/__root.tsx", PLAIN_ROOT.replace("/>", "oneDollarStats />")),
    ];
    expect(evaluatePageviewSources({ moduleIds: ids, root, env: {} })?.ok).toBe(true);
  });
  it("ok: hand-mounted anywhere in site src", () => {
    const ids = [
      LAYOUT_ID,
      siteFile("src/routes/__root.tsx", PLAIN_ROOT),
      siteFile("src/A.tsx", "<OneDollarStats />"),
    ];
    expect(evaluatePageviewSources({ moduleIds: ids, root, env: {} })?.ok).toBe(true);
  });
  it("not ok: mounted but ONEDOLLAR_ENABLED=false", () => {
    const ids = [LAYOUT_ID, siteFile("src/A.tsx", "<OneDollarStats />")];
    const r = evaluatePageviewSources({
      moduleIds: ids,
      root,
      env: { ONEDOLLAR_ENABLED: "false" },
    });
    expect(r?.ok).toBe(false);
    expect(r?.odsKilled).toBe(true);
  });
  it("ok: key / explicit opt-out", () => {
    const ids = [LAYOUT_ID, siteFile("src/routes/__root.tsx", PLAIN_ROOT)];
    expect(
      evaluatePageviewSources({ moduleIds: ids, root, env: { DECO_ANALYTICS_SITE_KEY: "k" } })?.ok,
    ).toBe(true);
    expect(
      evaluatePageviewSources({ moduleIds: ids, root, env: { DECO_ANALYTICS_ENABLED: "false" } })
        ?.ok,
    ).toBe(true);
  });
  it("ignores node_modules and files outside the root (the framework's own sources mention the component)", () => {
    const ids = [
      LAYOUT_ID,
      "/elsewhere/packages/tanstack/src/hooks/DecoRootLayout.tsx",
      siteFile("src/routes/__root.tsx", PLAIN_ROOT),
    ];
    const readFile = vi.fn((f) =>
      f.startsWith(root) ? PLAIN_ROOT : "<OneDollarStats /> oneDollarStats",
    );
    expect(evaluatePageviewSources({ moduleIds: ids, root, env: {}, readFile })?.ok).toBe(false);
    expect(readFile).toHaveBeenCalledTimes(1);
  });
});

describe("decoVitePlugin buildEnd analytics check", () => {
  const ENV_KEYS = [
    "DECO_ANALYTICS_SITE_KEY",
    "DECO_ANALYTICS_ENABLED",
    "DECO_ANALYTICS_STRICT",
    "DECO_ANALYTICS_FIRST_PARTY",
    "DECO_ANALYTICS_ORIGIN",
    "ONEDOLLAR_ENABLED",
  ];
  const saved = {};
  beforeEach(() => {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  async function runBuildEnd(opts, ids, command = "build") {
    const plugin = decoVitePlugin(opts);
    plugin.config({}, { command });
    plugin.configResolved({ root, mode: "production", environments: {} });
    const ctx = {
      getModuleIds: () => ids,
      error: vi.fn((m) => {
        throw new Error(m);
      }),
    };
    await plugin.buildEnd.call(ctx);
    return ctx;
  }

  it("warns (does not fail) on a plain root with no key", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ctx = await runBuildEnd({}, [LAYOUT_ID, siteFile("src/routes/__root.tsx", PLAIN_ROOT)]);
    expect(warn.mock.calls.flat().join("\n")).toMatch(/NO pageview collector/);
    expect(ctx.error).not.toHaveBeenCalled();
  });
  it("DECO_ANALYTICS_STRICT=true turns it into a build error", async () => {
    process.env.DECO_ANALYTICS_STRICT = "true";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      runBuildEnd({}, [LAYOUT_ID, siteFile("src/routes/__root.tsx", PLAIN_ROOT)]),
    ).rejects.toThrow(/NO pageview collector/);
  });
  it("silent with the layout flag, with analyticsCheck:false, and in dev", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await runBuildEnd({}, [
      LAYOUT_ID,
      siteFile("src/routes/__root.tsx", PLAIN_ROOT.replace("/>", "oneDollarStats />")),
    ]);
    await runBuildEnd({ analyticsCheck: false }, [
      LAYOUT_ID,
      siteFile("src/routes/r2.tsx", PLAIN_ROOT),
    ]);
    await runBuildEnd({}, [LAYOUT_ID, siteFile("src/routes/r3.tsx", PLAIN_ROOT)], "serve");
    expect(warn.mock.calls.flat().join("\n")).not.toMatch(/NO pageview collector/);
  });
  it("reads the key from wrangler vars", async () => {
    writeFileSync(
      path.join(root, "wrangler.jsonc"),
      '{ "vars": { "DECO_ANALYTICS_SITE_KEY": "dq_w" } }',
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await runBuildEnd({}, [LAYOUT_ID, siteFile("src/routes/__root.tsx", PLAIN_ROOT)]);
    expect(warn.mock.calls.flat().join("\n")).not.toMatch(/NO pageview collector/);
  });
});
