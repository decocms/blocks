// @vitest-environment node
/**
 * `deco keys` against a fake Studio and a fake wrangler. Every run also checks where the private key went: to no
 * message, no `--json`, no argument and no environment variable, and to stdout only when a person or a pipe asked.
 */
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CommandResult, runWithInput } from "../remote/env";
import { askYesNo, runCli } from "../run";
import { createFixture, type Fixture, recorder } from "./fixture";

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const jwt = (claims: object, signature: string) =>
  `${b64({ alg: "EdDSA" })}.${b64(claims)}.${signature}`;
const IAT = Date.parse("2026-12-29T12:00:00Z") / 1000;
const PRIVATE = jwt({ site: "store", kid: "k1", iat: IAT }, "PRIVATEsignaturePRIVATEsignature");
const PUBLIC = jwt(
  { use: "analytics", site_id: "store", site_slug: "store", kid: "k1", iat: IAT },
  "PUBLICsignaturePUBLICsignature",
);
const PAIR = {
  privateKey: PRIVATE,
  publicKey: PUBLIC,
  record: { kid: "k1", iat: IAT, publicKey: PUBLIC },
};
const TOKEN = "studio-login";

let fixture: Fixture;
let requests: string[];
let tokens: unknown[];
let post: () => Response;
let wrangler: (command: string, input: string) => Partial<CommandResult>;
let runs: { args: string[]; input: string; cwd: string; env: unknown }[];

const LIVE = { id: "v2", number: 2 };
beforeEach(() => {
  fixture = createFixture({
    ".env": "DECO_SITE=store\n",
    "wrangler.jsonc": '{ // the Worker\n "name": "store-worker", }',
  });
  requests = [];
  runs = [];
  tokens = [];
  post = () => Response.json(PAIR);
  wrangler = (command) =>
    ({
      "secret list": { stdout: "[]" },
      "deployments status": {
        stdout: JSON.stringify({ versions: [{ version_id: "v2", percentage: 100 }] }),
      },
      "versions list": { stdout: JSON.stringify([{ id: "v1", number: 1 }, LIVE]) },
    })[command] ?? {};
});
afterEach(() => fixture.remove());

async function deco(
  argv: string[],
  extra: {
    env?: Record<string, string | undefined>;
    answer?: boolean;
    asks?: string[];
    mayShow?: boolean;
  } = {},
) {
  const out = recorder();
  const stdout: string[] = [];
  const code = await runCli(["keys", ...argv], {
    cwd: fixture.root,
    reporter: out,
    env: {
      DECO_STUDIO_URL: "https://studio.test",
      DECO_EDITOR_URL: "https://editor.test",
      ...extra.env,
    },
    stdout: (text) => stdout.push(text),
    runCommand: async () => TOKEN,
    confirm:
      extra.answer === undefined
        ? undefined
        : async (question) => {
            extra.asks?.push(question);
            return extra.answer!;
          },
    runWithInput: async (file, args, options) => {
      expect([file, ...args.slice(0, 2)]).toEqual(["npx", "--no-install", "wrangler"]);
      runs.push({ args, input: options.input, cwd: options.cwd, env: options.env });
      return {
        code: 0,
        stdout: "",
        output: "",
        ...wrangler(args.slice(2, 4).join(" "), options.input),
      };
    },
    fetch: async (input, init) => {
      const url = new URL(String(input));
      requests.push(`${init?.method} ${url.origin}${url.pathname}`);
      expect(new Headers(init?.headers).get("authorization")).toBe(
        `Bearer ${extra.env?.DECO_TOKEN ?? TOKEN}`,
      );
      expect(init?.body).toBeUndefined();
      if (init?.method === "POST") return post();
      return Response.json({ site: "store", tokens });
    },
  });
  const secretParts = [PRIVATE, PRIVATE.split(".")[1]!, "PRIVATEsignature"];
  const seen = [
    out.text(),
    JSON.stringify(runs.map(({ args, env }) => [args, env])),
    ...(extra.mayShow ? [] : stdout),
  ];
  for (const text of seen) for (const part of secretParts) expect(text).not.toContain(part);
  for (const run of runs) if (!run.args.includes("put")) expect(run.input).toBe("");
  return {
    code,
    text: out.text(),
    stdout,
    json: argv.includes("--json") ? JSON.parse(stdout[0]!) : undefined,
  };
}
const created = () => requests.filter((r) => r.startsWith("POST")).length;
const puts = () => runs.filter((r) => r.args.includes("put"));
/** The Worker of the last `secret put`. */
const worker = () => {
  const { args } = puts().at(-1)!;
  return args[args.indexOf("--name") + 1];
};

describe("deco keys", () => {
  it("lists the public keys, the newest first, and only reads", async () => {
    tokens = [
      { kid: "old", iat: IAT - 86400 },
      { kid: "k0", iat: IAT - 3600, publicKey: PUBLIC },
      { kid: "k1", iat: IAT, publicKey: PUBLIC },
      // Never expected: a server key in the public one's place is not printed.
      { kid: "bad", iat: IAT, publicKey: PRIVATE },
    ];
    const r = await deco([]);
    expect(r.code).toBe(0);
    expect(r.text).toContain(`2026-12-29 12:00 UTC  ${PUBLIC}`);
    expect(r.text).toContain("2 older server keys with no public key");
    expect(requests).toEqual(["GET https://studio.test/api/cms/store/site-tokens"]);
    const { json } = await deco(["--json"]);
    expect(json).toMatchObject({ ok: true, site: "store", serverOnly: 2 });
    expect(json.keys.map((k: { kid: string }) => k.kid)).toEqual(["k1", "k0"]);
    tokens = [];
    expect((await deco([])).text).toContain("deco keys create --wrangler");
  });

  it("wrong flags stop before any request (64)", async () => {
    for (const argv of [
      ["--new"],
      ["--wrangler"],
      ["delete"],
      ["create", "x"],
      ["create", "--wrangler", "--stdout-private"],
      ["create", "--stdout-private", "--json"],
      ["create", "--wrangler="],
      ["create", "--wrangler=-x y"],
      ["create", "--new=1"],
    ])
      expect([argv, (await deco(argv, { answer: true })).code]).toEqual([argv, 64]);
    expect(requests).toEqual([]);
    expect(runs).toEqual([]);
  });
});

describe("deco keys create --wrangler", () => {
  it("checks wrangler, creates the pair and gives the private key to its stdin alone", async () => {
    const r = await deco(["create", "--wrangler", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json).toEqual({
      ok: true,
      site: "store",
      publicKey: PUBLIC,
      createdAt: "2026-12-29T12:00:00.000Z",
      worker: "store-worker",
      secret: "DECO_PRIVATE_KEY",
    });
    const to = `--name store-worker --config ${path.join(fixture.root, "wrangler.jsonc")} --env=`;
    expect(runs.map((x) => x.args.slice(2).join(" "))).toEqual([
      `secret list ${to}`,
      `deployments status --json ${to}`,
      `versions list --json ${to}`,
      `secret put DECO_PRIVATE_KEY ${to}`,
    ]);
    expect(puts()[0]!.input).toBe(PRIVATE);
    expect(puts()[0]!.cwd).toBe(fixture.root);
    expect(puts()[0]!.env).toMatchObject({
      DECO_TOKEN: undefined,
      CLOUDFLARE_ENV: undefined,
      WRANGLER_LOG: "log",
      WRANGLER_LOG_SANITIZE: "true",
      WRANGLER_WRITE_LOGS: "false",
    });
    for (const text of [
      PUBLIC,
      "privateKey: env.DECO_PRIVATE_KEY",
      "createAnalytics({",
      "Settings, Site data",
    ])
      expect(r.text).toContain(text);
    // Nothing on disk either.
    for (const file of fs.readdirSync(fixture.root, { recursive: true, withFileTypes: true }))
      if (file.isFile() && !file.parentPath.includes("node_modules"))
        expect(fs.readFileSync(path.join(file.parentPath, file.name), "utf8")).not.toContain(
          "PRIVATEsignature",
        );
  });

  it("takes the Worker's name from the flag, or from wrangler.toml", async () => {
    await deco(["create", "--wrangler=other"]);
    expect(worker()).toBe("other");
    fs.rmSync(path.join(fixture.root, "wrangler.jsonc"));
    const none = await deco(["create", "--wrangler"]);
    expect([none.code, created()]).toEqual([64, 1]);
    fixture.write("wrangler.toml", "# x\nname = 'toml-worker'\n[[kv_namespaces]]\nname = 'no'\n");
    await deco(["create", "--wrangler"]);
    expect(worker()).toBe("toml-worker");
    // wrangler reads wrangler.json before the others.
    fixture.write("wrangler.json", '{ "name": "json-worker" }');
    fixture.write("wrangler.jsonc", '{ "name": "jsonc-worker" }');
    await deco(["create", "--wrangler"]);
    expect(worker()).toBe("json-worker");
    expect(puts().at(-1)!.args).toContain(path.join(fixture.root, "wrangler.json"));
  });

  const JSON_ENVS = `{ "name": "shop", "account_id": "a1", "env": {
    "staging": {}, "prod": { "name": "shop-live", "account_id": "a2" } } }`;
  const TOML_ENVS = `name = "shop"
account_id = "a1"
[env.staging.vars]
name = "no"
[env."prod"] # live
name = "shop-live"
account_id = 'a2'
[[env.prod.kv_namespaces]]
name = "no"
`;
  it.each([
    ["wrangler.jsonc", JSON_ENVS],
    ["wrangler.toml", TOML_ENVS],
  ])("with environments in %s it asks which Worker, and uses that one's account", async (file, text) => {
    fs.rmSync(path.join(fixture.root, "wrangler.jsonc"));
    fixture.write(file, text);
    for (const env of [{}, { CLOUDFLARE_ENV: "prod" }]) {
      const r = await deco(["create", "--wrangler"], { env });
      expect(r.code).toBe(64);
      expect(r.text).toContain("shop, shop-staging, shop-live");
    }
    // Two accounts, and the file doesn't say which one has it.
    const other = await deco(["create", "--wrangler=other"]);
    expect(other.code).toBe(64);
    expect(other.text).toContain("more than one account_id");
    expect([requests, runs]).toEqual([[], []]);

    // Whatever CLOUDFLARE_ENV says, wrangler reads the section of the Worker that was named.
    for (const [name, env, top] of [
      ["shop-live", "prod", false],
      ["shop-staging", "staging", false],
      ["shop", undefined, true],
    ] as const) {
      runs = [];
      const r = await deco(["create", `--wrangler=${name}`], { env: { CLOUDFLARE_ENV: "x" } });
      expect(r.code).toBe(0);
      expect(runs).toHaveLength(4);
      for (const run of runs) {
        expect(run.args[run.args.indexOf("--name") + 1]).toBe(name);
        expect(run.env).toHaveProperty("CLOUDFLARE_ENV", env);
        expect(run.args.includes("--env=")).toBe(top);
      }
    }
  });

  it("stops when one name is in two accounts, and takes any name when there is one account", async () => {
    fixture.write(
      "wrangler.jsonc",
      '{ "name": "shop", "env": { "b": { "name": "shop", "account_id": "a2" } } }',
    );
    expect((await deco(["create", "--wrangler=shop"])).code).toBe(64);
    fixture.write("wrangler.jsonc", '{ "name": "shop", "account_id": "a1", "env": { "b": {} } }');
    expect((await deco(["create", "--wrangler=other"])).code).toBe(0);
    expect(created()).toBe(1);
  });

  it("CLOUDFLARE_ENV without environments in the file also asks, from .env too", async () => {
    const r = await deco(["create", "--wrangler"], { env: { CLOUDFLARE_ENV: "prod" } });
    expect(r.code).toBe(64);
    expect(r.text).toContain("CLOUDFLARE_ENV is prod");
    fixture.write(".env", "DECO_SITE=store\nCLOUDFLARE_ENV=prod\n");
    expect((await deco(["create", "--wrangler"])).code).toBe(64);
    expect(requests).toEqual([]);
  });

  it("stops at an env of wrangler.toml that it can't read", async () => {
    fs.rmSync(path.join(fixture.root, "wrangler.jsonc"));
    for (const env of [
      'env = { prod = { name = "p" } }',
      'env.prod.name = "p"',
      "[env]\nprod = {}",
    ]) {
      fixture.write("wrangler.toml", `name = "shop"\n${env}\n`);
      const r = await deco(["create", "--wrangler=shop", "--json"]);
      expect([env, r.json.error.code]).toEqual([env, "invalid_config"]);
    }
    expect(requests).toEqual([]);
  });

  it("creates nothing when the list of secrets can't be read: the Worker may have one", async () => {
    const ready = wrangler;
    for (const stdout of ["", "Using x\n[]", '{"error":1}', '["DECO_PRIVATE_KEY"]']) {
      wrangler = (c) => (c === "secret list" ? { stdout } : ready(c, ""));
      const r = await deco(["create", "--wrangler", "--json"]);
      expect([stdout, r.json.error.code]).toEqual([stdout, "wrangler_failed"]);
    }
    expect(created()).toBe(0);
  });

  it("asks to install wrangler, and never downloads it", async () => {
    for (const answer of [
      { code: null, output: "spawn npx ENOENT" },
      { code: 1, output: "npm error npx canceled due to missing packages and no YES option" },
    ]) {
      wrangler = () => answer;
      const r = await deco(["create", "--wrangler", "--json"]);
      expect([r.code, r.json.error.code]).toEqual([1, "wrangler_missing"]);
      expect(r.text).toContain("npm install --save-dev wrangler");
    }
    expect(created()).toBe(0);
  });

  it("creates nothing when wrangler is not logged in, or the newest version isn't deployed", async () => {
    const ready = wrangler;
    wrangler = () => ({
      code: 1,
      output: "\u001b[31mNot logged in.\u001b[0m 🪵  Logs were written to x",
    });
    let r = await deco(["create", "--wrangler"]);
    expect(r.text).toContain("wrangler: Not logged in.");
    expect(r.text).not.toContain("Logs were");
    wrangler = (c) =>
      c === "versions list"
        ? { stdout: JSON.stringify([LIVE, { id: "v3", number: 3 }]) }
        : ready(c, "");
    r = await deco(["create", "--wrangler", "--json"]);
    expect(r.json.error.code).toBe("worker_not_deployed");
    expect(created()).toBe(0);
    // An answer that it can't read doesn't stop it, and it says so.
    wrangler = (c) => (c === "versions list" ? { code: 1 } : ready(c, ""));
    r = await deco(["create", "--wrangler"]);
    expect(r.code).toBe(0);
    expect(r.text).toContain("could not check that the newest version");
  });

  it("asks for --new when there is a pair, or the secret", async () => {
    tokens = [{ kid: "k0", iat: IAT, publicKey: PUBLIC }];
    let r = await deco(["create", "--wrangler", "--json"]);
    expect([r.json.error.code, created()]).toEqual(["keys_exist", 0]);
    expect(r.text).toContain("--new");
    tokens = [{ kid: "old", iat: IAT }];
    const ready = wrangler;
    wrangler = (c) =>
      c === "secret list" ? { stdout: '[{"name":"DECO_PRIVATE_KEY"}]' } : ready(c, "");
    r = await deco(["create", "--wrangler", "--json"]);
    expect([r.json.error.code, created()]).toEqual(["secret_exists", 0]);
    expect((await deco(["create", "--wrangler", "--new"])).code).toBe(0);
    expect(created()).toBe(1);
  });

  it("tries to save again, and creates only one pair", async () => {
    const ready = wrangler;
    let failures = 2;
    wrangler = (c) =>
      c === "secret put" && failures-- > 0 ? { code: 1, output: "timeout" } : ready(c, "");
    expect((await deco(["create", "--wrangler"])).code).toBe(0);
    expect([created(), puts().length]).toEqual([1, 3]);
  });

  it("a save that fails says so, and never repeats what wrangler said", async () => {
    const ready = wrangler;
    const failing = (output: (key: string) => string) => {
      wrangler = (c, input) =>
        c === "secret put" ? { code: 1, output: output(input) } : ready(c, "");
    };
    for (const leak of [
      (k: string) => `bad value ${k}`,
      (k: string) => `│ ${k.match(/.{1,20}/g)!.join(" │\n│ ")} │`,
      (k: string) => `…${k.slice(60, 80)}`,
      (k: string) => `said ${k.slice(60, 66)}`,
    ]) {
      failing(leak);
      const r = await deco(["create", "--wrangler", "--json"]);
      expect([r.code, r.json.error.code]).toEqual([1, "secret_not_saved"]);
      expect(r.text).toContain("(3 attempts): wrangler ended with exit code 1");
      expect(r.text).not.toMatch(/bad value|said|│|…/);
      expect(r.text).toContain("--new");
    }
    failing(() => "A request failed. x [code: 10215]\nmore");
    const known = await deco(["create", "--wrangler"]);
    expect(known.text).toContain("error 10215, the Worker's newest version isn't deployed");
    expect(known.text).not.toContain("A request failed");
    failing(() => "x [code: 99999]");
    expect((await deco(["create", "--wrangler"])).text).toContain("Cloudflare's error 99999");
  });

  it("after a failed save, a person may see the key once; no is no", async () => {
    const ready = wrangler;
    wrangler = (c) => (c === "secret put" ? { code: 1, output: "x" } : ready(c, ""));
    const asks: string[] = [];
    const no = await deco(["create", "--wrangler"], { answer: false, asks });
    expect([no.code, no.stdout, asks.length]).toEqual([1, [], 1]);
    expect(no.text).toContain("the private key was discarded");
    expect(no.text).toContain("deco keys create --wrangler --new");
    const yes = await deco(["create", "--wrangler"], { answer: true, mayShow: true });
    expect([yes.code, yes.stdout]).toEqual([0, [PRIVATE]]);
    // --json never asks.
    expect((await deco(["create", "--wrangler", "--json"], { answer: true, asks })).code).toBe(1);
    expect(asks).toHaveLength(1);
  });
});

describe("deco keys create without --wrangler", () => {
  it("without a terminal it stops before it creates, and says what to use", async () => {
    for (const argv of [["create"], ["create", "--json"]]) {
      const r = await deco(argv);
      expect(r.code).toBe(64);
      expect(r.text).toContain("--wrangler");
      expect(r.text).toContain("--stdout-private");
    }
    expect(requests).toEqual([]);
  });

  it("a terminal shows it once; --stdout-private writes it alone", async () => {
    const shown = await deco(["create"], { answer: true, mayShow: true });
    expect([shown.code, shown.stdout]).toEqual([0, [PRIVATE]]);
    expect(shown.text).toContain("shown only now");
    const piped = await deco(["create", "--stdout-private"], { mayShow: true });
    expect([piped.code, piped.stdout]).toEqual([0, [PRIVATE]]);
    expect(runs).toEqual([]);
  });
});

describe("who is at the terminal", () => {
  const AGENTS = ["CLAUDECODE", "AI_AGENT", "CURSOR_AGENT", "CODEX_SANDBOX", "GEMINI_CLI"];

  it("an agent or CI is never asked, and never sees the key", async () => {
    const ready = wrangler;
    wrangler = (c) => (c === "secret put" ? { code: 1 } : ready(c, ""));
    for (const name of [...AGENTS, "CI"]) {
      requests = [];
      const asks: string[] = [];
      const extra = { env: { [name]: "1" }, answer: true, asks };
      const bare = await deco(["create"], extra);
      expect([name, bare.code, bare.stdout, requests]).toEqual([name, 64, [], []]);
      const failed = await deco(["create", "--wrangler"], extra);
      expect([name, failed.code, failed.stdout, asks]).toEqual([name, 1, [], []]);
      expect(failed.text).toContain("was not shown and is discarded");
    }
  });

  it("an agent's --stdout-private is for a pipe, not its terminal", async () => {
    const before = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const agent = { env: { CLAUDECODE: "1" } };
    try {
      Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
      const r = await deco(["create", "--stdout-private"], agent);
      expect([r.code, r.stdout, requests]).toEqual([64, [], []]);
      Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
      const piped = await deco(["create", "--stdout-private"], { ...agent, mayShow: true });
      expect([piped.code, piped.stdout]).toEqual([0, [PRIVATE]]);
    } finally {
      if (before) Object.defineProperty(process.stdout, "isTTY", before);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
    }
  });

  it("Ctrl-C, Ctrl-D and the end of the input are a no", async () => {
    const answer = async (typed: string | null) => {
      const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
      const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
      const asked = askYesNo("Show it?", input, output);
      if (typed === null) input.end();
      else input.write(typed);
      return asked;
    };
    expect(await answer("\u0003")).toBe(false);
    expect(await answer("\u0004")).toBe(false);
    expect(await answer(null)).toBe(false);
    expect(await answer("\r")).toBe(false);
    expect(await answer("n\r")).toBe(false);
    expect(await answer("y\r")).toBe(true);
  });
});

describe("deco keys create: Studio's refusals", () => {
  const refuse = async (status: number, body: unknown, env = {}) => {
    post = () => Response.json(body, { status });
    const r = await deco(["create", "--wrangler", "--json"], { env });
    expect(puts()).toEqual([]);
    return { code: r.code, name: r.json.error.code, text: r.text };
  };

  it("each one says what to do", async () => {
    expect(await refuse(503, { code: "key_pairs_disabled" })).toMatchObject({
      code: 1,
      name: "key_pairs_disabled",
    });
    const unproven = await refuse(409, { code: "analytics_site_unproven" });
    expect(unproven).toMatchObject({ code: 1, name: "analytics_site_unproven" });
    expect(unproven.text).toContain("Ask deco support");
    expect(await refuse(503, { code: "analytics_site_unavailable" })).toMatchObject({ code: 5 });
    const forbidden = await refuse(403, { code: "forbidden" }, { DECO_TOKEN: "api-key" });
    expect(forbidden).toMatchObject({ code: 3, name: "forbidden" });
    expect(forbidden.text).toContain("only owners and admins");
    expect(forbidden.text).toContain("DECO_TOKEN may have less permission");
    expect(await refuse(401, {})).toMatchObject({ code: 3, name: "unauthorized" });
    expect((await refuse(404, "x")).name).toBe("key_pairs_disabled");
    expect((await refuse(404, { code: "site_not_found" })).name).toBe("site_not_found");
    expect((await refuse(429, {})).code).toBe(5);
  });

  it("an answer that is not the site's two keys is neither saved nor shown", async () => {
    const other = jwt({ site: "other", kid: "k", iat: IAT }, "PRIVATEsignature");
    for (const pair of [
      { privateKey: PUBLIC, publicKey: PRIVATE },
      { privateKey: PRIVATE, publicKey: PRIVATE },
      { privateKey: other, publicKey: PUBLIC },
      { privateKey: PRIVATE },
    ])
      expect(await refuse(200, pair)).toMatchObject({ code: 1, name: "bad_answer" });
  });

  it("no answer: the keys may exist, and it does not try again", async () => {
    post = () => {
      throw new TypeError(`fetch failed ${PRIVATE}`);
    };
    const r = await deco(["create", "--wrangler", "--json"]);
    expect([r.code, r.json.error.code, created()]).toEqual([4, "keys_unknown", 1]);
  });

  it("a server error, or a 200 it can't read: the keys may exist", async () => {
    for (const [status, body] of [
      [500, {}],
      [502, "bad gateway"],
      [503, { code: "internal_error" }],
      [201, PAIR],
      [200, null],
      [200, "x"],
    ] as const) {
      const r = await refuse(status, body);
      expect([status, r.code, r.name]).toEqual([status, 4, "keys_unknown"]);
      expect(r.text).toContain("See deco keys");
    }
    post = () => new Response(`{"privateKey":"${PRIVATE}`);
    expect((await deco(["create", "--wrangler", "--json"])).json.error.code).toBe("keys_unknown");
    // Known to come before the pair.
    expect((await refuse(503, { code: "hosted_delivery_unconfigured" })).code).toBe(1);
  });

  it("not logged in stops before anything", async () => {
    const out = recorder();
    const code = await runCli(["keys", "create", "--wrangler"], {
      cwd: fixture.root,
      reporter: out,
      env: {},
      runCommand: () => Promise.reject(Object.assign(new Error("x"), { stderr: "Not logged in." })),
    });
    expect(code).toBe(3);
    expect(out.text()).toContain("npx decocms auth login");
  });
});

describe("runWithInput", () => {
  it("writes stdin, keeps stdout apart, and never rejects", async () => {
    const run = (code: string) =>
      runWithInput(process.execPath, ["-e", code], {
        cwd: fixture.root,
        input: "abc",
        env: { X: "1" },
      });
    expect(
      await run(
        'process.stdin.on("data", (d) => { console.error("e" + process.env.X); console.log(String(d)); })',
      ),
    ).toEqual({ code: 0, stdout: "abc\n", output: "e1\n\nabc\n" });
    expect((await run("process.exit(3)")).code).toBe(3);
    expect(
      (await runWithInput("no-such-command-here", [], { cwd: fixture.root, input: "abc", env: {} }))
        .code,
    ).toBeNull();
  });
});
