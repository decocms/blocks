// @vitest-environment node
/**
 * `deco telemetry` against a fake of the deco Editor's data route (made-up numbers): what each view asks and prints,
 * missing data, failures, narrow terminals, hostile text and the token, which is never printed.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { paint } from "../color";
import { runCli } from "../run";
import { cut, renderTable, textWidth, wrap } from "../table";
import { createFixture, type Fixture, recorder } from "./fixture";

const TOKEN = "tok_secret_value";
const EDITOR = "https://editor.test";
const DATA = "/api/cli/v1/acme/store/data/";
const T = Date.parse("2026-12-29T12:00:00Z");

let fixture: Fixture;
let requests: { url: URL; authorization: string | null }[];
/** The answer per `<path>?<view>`; a Response is sent as it is. */
let data: Record<string, unknown>;

const rolling = { startMs: T - 86400_000, endMs: T, stepS: 900 };
const visitors = (
  view: string,
  rest: object,
  window: object = { kind: "calendar", since: "2026-12-29", until: "2026-12-29" },
) => ({
  available: true,
  source: "deco-analytics",
  range: "24h",
  window,
  data: { view, ...rest },
});
const site = (view: string, body: unknown, reason?: string) => ({
  available: true,
  view,
  range: "24h",
  window: rolling,
  data: body,
  ...(reason ? { reason } : {}),
});
const LONG = "/departamento/very-long-category-name/another-long-name/$slug";

beforeEach(() => {
  fixture = createFixture({ ".env": "DECO_SITE=store\n" });
  requests = [];
  data = {
    "site/data?summary": site("summary", {
      current: {
        requests: 48210,
        errors5xx: 12,
        errorRate: 12 / 48210,
        p50Ms: 84,
        p95Ms: 1240,
        cacheHitRate: 0.913,
      },
      previous: {
        requests: 46002,
        errors5xx: 0,
        errorRate: 0,
        p50Ms: 90,
        p95Ms: 1310,
        cacheHitRate: 0.9,
      },
      perSecond: 0.55,
    }),
    "site/data?routes": site("routes", [
      { route: "/", requests: 20100, p50Ms: 60, p95Ms: 410, errorRate: 0 },
      { route: LONG, requests: 9800, p50Ms: 120, p95Ms: 1900, errorRate: 0.0123 },
    ]),
    "site/data?errors": site("errors", [
      {
        message: "Catalog answered 503\n  at load",
        route: "/$slug/p",
        code: "",
        source: "loader",
        count: 9,
        lastSeenMs: T,
      },
    ]),
    "site/events?": {
      total: 2,
      events: [
        {
          timestamp: "2026-12-29T11:59:58.000Z",
          kind: "log",
          level: "error",
          message: "Catalog answered 503",
          attributes: { "http.route": "/$slug/p" },
        },
        {
          timestamp: "2026-12-29T11:59:01.000Z",
          kind: "log",
          level: "warn",
          message: "slow loader",
          attributes: {},
        },
      ],
      nextCursor: "eyJ0IjoiMSJ9",
    },
    "visitors?summary": visitors("summary", {
      summary: {
        visitors: 3120,
        pageviews: 9875,
        sessions: 3480,
        bounceRate: 41.27,
        visitDurationS: 132.4,
      },
      previous: null,
    }),
    "visitors?pages": visitors("pages", {
      rows: Array.from({ length: 12 }, (_, i) => ({ key: `/page-${i}`, count: 100 - i })),
    }),
    "visitors?sources": visitors("sources", {
      rows: [
        { key: "search.example.com", count: 900 },
        { key: "", count: 400 },
      ],
    }),
    "visitors?countries": visitors("countries", { rows: [{ key: "BR", count: 3000 }] }),
    "visitors?devices": visitors("devices", { rows: [{ key: "mobile", count: 2200 }] }),
    "visitors?events": visitors("events", {
      rows: [
        { name: "banner_click", count: 230, visitors: 180, custom: true },
        { name: "$scroll", count: 8000, visitors: 2900, custom: false },
      ],
    }),
    "visitors?vitals": visitors(
      "vitals",
      {
        vitals: [
          {
            lcp_p75: 2100,
            inp_p75: 260,
            cls_p75: 0.31,
            ttfb_p75: null,
            fcp_p75: 1500,
            samples: 812,
          },
        ],
      },
      { kind: "rolling", ...rolling },
    ),
    "visitors?vitals-pages": visitors(
      "vitals-pages",
      {
        rows: [
          {
            path: LONG,
            lcp_p75: 3100,
            inp_p75: 90,
            cls_p75: 0,
            ttfb_p75: 700,
            fcp_p75: 1500,
            samples: 40,
          },
        ],
      },
      { kind: "rolling", ...rolling },
    ),
    "visitors?errors": visitors(
      "errors",
      {
        rows: [
          {
            id: "f1",
            type: "TypeError",
            message: "x is undefined",
            file: "/a.js",
            line: 12,
            count: 4,
            visitors: 3,
            lastSeenMs: T,
          },
        ],
      },
      { kind: "rolling", ...rolling },
    ),
  };
});
afterEach(() => fixture.remove());

async function deco(
  argv: string[],
  extra: { columns?: number; env?: Record<string, string | undefined>; run?: string } = {},
) {
  const out = recorder();
  const stdout: string[] = [];
  const code = await runCli(["telemetry", ...argv], {
    cwd: fixture.root,
    reporter: out,
    columns: extra.columns,
    env: { DECO_EDITOR_URL: EDITOR, DECO_ORG: "acme", DECO_TOKEN: TOKEN, ...extra.env },
    stdout: (text) => stdout.push(text),
    runCommand: async () => {
      if (extra.run !== undefined) return extra.run;
      throw Object.assign(new Error("exit 1"), { stderr: "Not logged in." });
    },
    fetch: async (input, init) => {
      const url = new URL(String(input));
      requests.push({ url, authorization: new Headers(init?.headers).get("authorization") });
      if (url.pathname === "/api/cli/v1/sites/store")
        return Response.json({ org: "acme", site: "store" });
      const answer =
        data[`${url.pathname.replace(DATA, "")}?${url.searchParams.get("view") ?? ""}`];
      if (answer instanceof Error) throw answer;
      return answer instanceof Response ? answer.clone() : Response.json(answer);
    },
  });
  const text = out.text();
  // Whatever happens, the credential is never printed.
  for (const printed of [text, ...stdout]) expect(printed).not.toContain(TOKEN);
  return { code, text, json: stdout[0] === undefined ? undefined : JSON.parse(stdout[0]), stdout };
}

const reads = () =>
  requests.map((r) => `${r.url.pathname.replace(DATA, "")}${r.url.search}`).sort();
const unavailable = (reason: string, detail?: string) => {
  for (const key of Object.keys(data))
    if (key.startsWith("visitors?"))
      data[key] = { available: false, reason, detail, source: "analytics" };
};

describe("deco telemetry: the views", () => {
  it("no view is an overview of the server and the browsers, for the last 24h", async () => {
    const r = await deco([]);
    expect(r.code).toBe(0);
    expect(reads()).toEqual([
      "site/data?view=summary&range=24h",
      "visitors?view=summary&range=24h",
      "visitors?view=vitals&range=24h",
    ]);
    expect(requests.every((q) => q.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(r.text).toMatch(/Requests +48,210 +46,002/);
    expect(r.text).toMatch(/5xx rate +0\.02% +0%/);
    expect(r.text).toMatch(/Cache hits +91\.3% +90%/);
    expect(r.text).toMatch(/Visitors +3,120\n/);
    expect(r.text).toMatch(/Bounce rate +41\.3%/);
    expect(r.text).toMatch(/Visit length +2m 12s/);
    expect(r.text).toMatch(/LCP +2,100 ms +good/);
    expect(r.text).toMatch(/INP +260 ms +needs work/);
    expect(r.text).toMatch(/CLS +0\.31 +poor/);
    expect(r.text).toMatch(/TTFB +-/);
    expect(r.text).toContain("2026-12-28 12:00 to 2026-12-29 12:00 UTC");
    expect(r.text).toContain("2026-12-29, UTC day");
  });

  it("requests, visitors, vitals, events and browser errors ask the range given", async () => {
    const requestsView = await deco(["requests", "--range=7d"]);
    expect(reads()).toEqual(["site/data?view=routes&range=7d", "site/data?view=summary&range=7d"]);
    expect(requestsView.text).toContain(LONG);
    expect(requestsView.text).toContain("1.2%");
    const v = await deco(["visitors", "--range", "30d"]);
    expect(v.text).toContain("(direct)");
    expect(v.text).toContain("/page-9");
    expect(v.text).not.toContain("/page-10");
    expect(v.text).toContain("2 more with --json");
    expect((await deco(["vitals", "--range=1h"])).text).toMatch(
      /3,100 ms +90 ms +0 +700 ms +1,500 ms +40/,
    );
    const events = (await deco(["events"])).text;
    expect(events.indexOf("banner_click")).toBeLessThan(events.indexOf("Automatic events"));
    expect(events.indexOf("$scroll")).toBeGreaterThan(events.indexOf("Automatic events"));
    const errors = await deco(["errors", "--browser", "--range=30d"]);
    expect(errors.text).toMatch(/4 +TypeError: x is undefined +3 +2026-12-29 12:00 +\/a\.js:12/);
    expect(requests.at(-1)!.url.search).toBe("?view=errors&range=30d");
  });

  it("logs filter by level and text, and print the command for the next page", async () => {
    const r = await deco(["logs", "--level=error,warn", "--search=it's 503", "--range=1h"]);
    expect(Object.fromEntries(requests[0]!.url.searchParams)).toEqual({
      kinds: "log",
      levels: "error,warn",
      q: "it's 503",
      range: "1h",
    });
    expect(r.text).toMatch(/2026-12-29 11:59:58 +error +Catalog answered 503 +\/\$slug\/p/);
    expect(r.text).toContain(
      `more: deco telemetry logs --range=1h --level=error,warn --search='it'\\''s 503' --cursor=eyJ0IjoiMSJ9`,
    );
    await deco(["logs", "--cursor=eyJ0IjoiMSJ9"]);
    expect(requests.at(-1)!.url.searchParams.get("cursor")).toBe("eyJ0IjoiMSJ9");
  });

  it("--json is one object with the editor's answers as they are", async () => {
    const r = await deco(["requests", "--json"]);
    expect(r.stdout).toHaveLength(1);
    expect(r.json).toEqual({
      ok: true,
      site: "store",
      view: "requests",
      range: "24h",
      answers: { summary: data["site/data?summary"], routes: data["site/data?routes"] },
    });
  });

  it("finds the organization as the other commands do", async () => {
    await deco(["events"], { env: { DECO_ORG: undefined } });
    expect(requests.map((r) => r.url.pathname)).toEqual([
      "/api/cli/v1/sites/store",
      `${DATA}visitors`,
    ]);
  });
});

describe("deco telemetry: missing data", () => {
  it("browser data that is not connected says what to do, once, and the server's still shows", async () => {
    unavailable("not_connected");
    const r = await deco([]);
    expect(r.code).toBe(0);
    expect(r.text).toContain("48,210");
    expect(r.text.match(/Browser data is not connected/g)).toHaveLength(1);
    expect(r.text).toContain("Settings, Site data");
    // Creating the keys may be refused for the same reason: it is not promised as the solution.
    expect(r.text).toContain("deco Studio refuses that too");
    expect(r.text).toContain("ask deco support to confirm that store belongs to your organization");
    expect(r.text).toContain("instead of DECO_TOKEN");
    const json = (await deco(["visitors", "--json"])).json;
    expect(json).toMatchObject({
      ok: true,
      answers: { summary: { available: false, reason: "not_connected" } },
    });
  });

  it("not connected says what to do for each detail, and the general text for one it does not know", async () => {
    const text = async (
      detail?: string,
      login?: { env: { DECO_TOKEN: undefined }; run: string },
    ) => {
      unavailable("not_connected", detail);
      const r = await deco(["visitors"], login);
      expect(r.code).toBe(0);
      return r.text;
    };
    const today = await text();
    expect(today).toContain("Settings, Site data");
    expect(await text("new_detail")).toBe(today);

    for (const detail of ["unproven", "in_doubt"])
      expect(await text(detail)).toContain("ask deco support to confirm that store belongs");

    const denied = await text("no_permission");
    expect(denied).toContain(
      "DECO_TOKEN has no permission to read the analytics of store, or of the other site",
    );
    expect(denied).toContain("npx decocms auth login");
    expect(denied).toContain("an API key with the analytics permissions");
    const login = await text("no_permission", { env: { DECO_TOKEN: undefined }, run: TOKEN });
    expect(login).toContain(
      "your deco Studio login has no permission to read the analytics of store, or of the other site",
    );
    expect(login).toContain("ask an owner or admin of the organization for access");
    expect(login).not.toContain("DECO_TOKEN");
    const app = await text("app_token");
    expect(app).toContain("use your Studio login instead of DECO_TOKEN (npx decocms auth login");
    const off = await text("unknown_app");
    expect(off).toContain("nothing to change in the site, and trying again does not help");
    for (const t of [denied, login, app, off]) expect(t).not.toContain("deco support");
  });

  it("not available is another text, in every browser view", async () => {
    for (const [reason, text] of [
      ["not_configured", "nothing to change in the site"],
      ["not_available", "Try again in a few minutes"],
      ["new_reason", "(new_reason)"],
    ] as const) {
      unavailable(reason);
      for (const argv of [["visitors"], ["vitals"], ["events"], ["errors", "--browser"]]) {
        const r = await deco(argv);
        expect([
          argv,
          r.code,
          r.text.includes("Browser data is not available"),
          r.text.includes(text),
        ]).toEqual([argv, 0, true, true]);
      }
    }
  });

  it("no server data, and a site with no request in the time", async () => {
    for (const [reason, text] of [
      ["no_telemetry", "createCMS({ site, privateKey })"],
      ["server_metric_missing", "createDecoWorker"],
      ["no_requests", "longer --range"],
    ] as const) {
      data["site/data?summary"] = site("summary", null, reason);
      data["site/data?routes"] = site("routes", null, reason);
      const r = await deco(["requests"]);
      expect(r.code).toBe(0);
      expect(r.text).toContain(text);
      expect(r.text).not.toContain("Routes");
    }
  });

  it("connected and empty: zero is said in words, with no empty table", async () => {
    data["visitors?summary"] = visitors("summary", {
      summary: { visitors: 0, pageviews: 0, sessions: 0, bounceRate: null, visitDurationS: null },
      previous: null,
    });
    data["visitors?vitals"] = visitors("vitals", {
      vitals: [
        { lcp_p75: null, inp_p75: null, cls_p75: null, ttfb_p75: null, fcp_p75: null, samples: 0 },
      ],
    });
    data["visitors?events"] = visitors("events", { rows: [] });
    data["visitors?errors"] = visitors("errors", { rows: [] });
    data["site/data?errors"] = site("errors", []);
    data["site/events?"] = { total: 0, events: [], nextCursor: null };
    expect((await deco(["visitors"])).text).toContain("No visits in this time");
    expect((await deco(["vitals"])).text).toContain("No Web Vitals in this time");
    expect((await deco(["events"])).text).toContain('analytics.track("name"');
    expect((await deco(["errors", "--browser"])).text).toContain("No browser errors in this time");
    expect((await deco(["errors"])).text).toContain("No server errors in this time");
    expect((await deco(["logs", "--level=debug"])).text).toContain("No logs like these");
  });
});

describe("deco telemetry: failures", () => {
  const failing = async (answer: unknown) => {
    data["visitors?events"] = answer;
    const r = await deco(["events", "--json"]);
    expect(r.stdout).toHaveLength(1);
    return [r.code, r.json.ok, r.json.error.code];
  };
  const refusal = (status: number, code: string) =>
    Response.json({ error: "No.", code }, { status });

  it("each refusal keeps its code and the CLI's exit codes", async () => {
    expect(await failing(refusal(401, "unauthenticated"))).toEqual([3, false, "unauthenticated"]);
    expect(await failing(refusal(403, "forbidden"))).toEqual([3, false, "forbidden"]);
    expect(await failing(refusal(404, "site_not_found"))).toEqual([1, false, "site_not_found"]);
    expect(await failing(refusal(429, "rate_limited"))).toEqual([5, false, "rate_limited"]);
    expect(await failing(refusal(502, "analytics_failed"))).toEqual([4, false, "analytics_failed"]);
    expect(await failing(new TypeError("fetch failed"))).toEqual([4, false, "network"]);
  });

  it("an editor from before the route is said so, whether it answers a 404 or its page", async () => {
    for (const status of [200, 404])
      expect(await failing(new Response("<!doctype html>", { status }))).toEqual([
        1,
        false,
        "telemetry_unsupported",
      ]);
  });

  it("wrong flags stop before any request (64)", async () => {
    for (const argv of [
      ["traffic"],
      ["requests", "extra"],
      ["requests", "--range=30d"],
      ["visitors", "--range=1h"],
      ["--range=30d"],
      ["errors", "--range=30d"],
      ["events", "--range=2h"],
      ["visitors", "--browser"],
      ["errors", "--level=error"],
      ["logs", "--level=fatal"],
      ["logs", "--level="],
      ["events", "--cursor=x"],
    ])
      expect([argv, (await deco(argv)).code]).toEqual([argv, 64]);
    expect(requests).toHaveLength(0);
  });

  it("a token that can't be a header is refused without being printed", async () => {
    const broken = await deco(["events"], { env: { DECO_TOKEN: `warning\n${TOKEN}` } });
    expect(broken.code).toBe(3);
    const login = await deco(["events"], {
      env: { DECO_TOKEN: undefined },
      run: `warning\n${TOKEN}\n`,
    });
    expect(login.code).toBe(3);
    expect((await deco(["events"], { env: { DECO_TOKEN: undefined } })).text).toContain(
      "npx decocms auth login",
    );
    expect(requests).toHaveLength(0);
  });
});

describe("deco telemetry: the terminal", () => {
  const VIEWS = [
    [],
    ["requests"],
    ["errors"],
    ["errors", "--browser"],
    ["visitors"],
    ["vitals"],
    ["events"],
    ["logs"],
  ];

  it("no line is wider than the terminal, and the main column stays", async () => {
    for (const columns of [80, 50, 32]) {
      for (const argv of VIEWS) {
        const r = await deco(argv, { columns });
        expect(r.code).toBe(0);
        for (const line of r.text.split("\n")) {
          // Commands and words are not broken.
          if (line.startsWith("more: ") || !line.includes(" ")) continue;
          expect([columns, argv, line, textWidth(line) <= columns]).toEqual([
            columns,
            argv,
            line,
            true,
          ]);
        }
      }
    }
    const narrow = (await deco(["requests"], { columns: 40 })).text;
    expect(narrow).toMatch(/\/departamento.*…/);
    expect(narrow).toContain("Hidden");
    expect(narrow).toContain("--json has everything");
    // The missing-data text too.
    unavailable("not_connected");
    for (const line of (await deco(["visitors"], { columns: 40 })).text.split("\n"))
      expect(textWidth(line)).toBeLessThanOrEqual(40);
  });

  it("nothing is cut when the width is not known (a pipe)", async () => {
    const r = await deco(["requests"]);
    expect(r.text).toContain(LONG);
    expect(r.text).not.toContain("…");
  });

  it("text from the site can't move the cursor, colour the terminal or add lines", async () => {
    data["visitors?events"] = visitors("events", {
      rows: [{ name: "a\u001b[2J\u009b31m\u202eb\nc\u0007", count: 1, visitors: 1, custom: true }],
    });
    const r = await deco(["events"]);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this looks for
    expect(r.text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/);
    expect(r.text).toContain("a[2J31mb c");
  });

  it("--json escapes what JSON.stringify leaves, and the data is the same", async () => {
    const name = "a\u001b\u007f\u009b31m\u061c\u200e\u2028\u202e\u2066é日😀";
    data["visitors?events"] = visitors("events", {
      rows: [{ name, count: 1, visitors: 1, custom: true }],
    });
    const ok = await deco(["events", "--json"]);
    expect(ok.stdout[0]).toMatch(/^[^\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]+$/u);
    expect(ok.stdout[0]).toContain("\\u009b31m");
    expect(ok.json.answers.events.data.rows[0].name).toBe(name);
    data["visitors?events"] = Response.json({ error: name, code: "x" }, { status: 400 });
    const failed = await deco(["events", "--json"]);
    expect(failed.stdout[0]).toMatch(/^[^\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]+$/u);
    expect(failed.json.error.message).toContain(name);
  });

  it("a visit's length is rounded before it is split into minutes and seconds", async () => {
    for (const [length, shown] of [
      [119.7, "2m 0s"],
      [59.4, "0m 59s"],
      [0, "0m 0s"],
    ] as const) {
      data["visitors?summary"] = visitors("summary", {
        summary: { visitors: 1, pageviews: 1, sessions: 1, bounceRate: 0, visitDurationS: length },
        previous: null,
      });
      expect((await deco(["visitors"])).text).toMatch(new RegExp(`Visit length +${shown}`));
    }
  });

  it("colour only when asked", async () => {
    expect((await deco(["logs", "--color"])).text).toContain("\u001b[31merror");
    expect((await deco(["logs"])).text).not.toContain("\u001b");
  });
});

describe("tables", () => {
  it("measures wide characters, cuts and wraps", () => {
    expect(textWidth("日本e\u0301")).toBe(5);
    expect(cut("日本語", 4)).toBe("日…");
    expect(cut("abc", 3)).toBe("abc");
    expect(cut("abcd", 3)).toBe("ab…");
    expect(wrap("one two three", 7)).toBe("one two\nthree");
  });

  it("shrinks the long columns, then drops the optional ones, the last first", () => {
    const columns = [
      { title: "name", value: (r: string) => r, flex: true },
      { title: "n", value: () => "12345", right: true },
      { title: "a", value: () => "12345", right: true, optional: true },
      { title: "b", value: () => "12345", right: true, optional: true },
    ];
    const at = (width?: number) =>
      renderTable(columns, ["x".repeat(30)], { width, paint: paint(false) });
    expect(at().hidden).toEqual([]);
    expect(at(40).hidden).toEqual([]);
    expect(at(32).hidden).toEqual(["b"]);
    expect(at(25).hidden).toEqual(["a", "b"]);
    expect(textWidth(at(12).lines[1]!)).toBeLessThanOrEqual(12);
  });
});
