// @vitest-environment node
/**
 * The remote content commands (spec: cli › The deco CLI; contract §7)
 * against a fake Studio API and CDN over real HTTP: pull, diff, push (one
 * save, --prune, landed, conflicts, --ours and --theirs), publish, drafts, releases, check
 * of a draft or a revision, schema push, the token, exit codes and --json.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { blockVersion } from "../../../protocol/canonical";
import { blockFileName, serializeBlock } from "../../../protocol/keys";
import { TOMBSTONE_VERSION } from "../../../protocol/storage";
import { packBatches } from "../remote/commands";
import { commandFor, runCommand } from "../remote/env";
import { applyRequestBody, Delivery, exitCodeForStatus, layer } from "../remote/http";
import { resolveSite, stripJsonc, wranglerTomlVar } from "../remote/local";
import { decoPaths } from "../root";
import { runCli } from "../run";
import { type FakeStudio, ORG, SITE, startFakeStudio, TOKEN } from "./fakeStudio";
import { createFixture, type Fixture, recorder } from "./fixture";

let fixture: Fixture;
let studio: FakeStudio;

beforeEach(async () => {
  studio = await startFakeStudio();
  fixture = createFixture({ ".env": `DECO_SITE=${SITE}\n` });
});
afterEach(async () => {
  fixture?.remove();
  await studio?.close();
});

const hero = (title: string) => ({ __resolveType: "hero", title, size: "md" });

async function deco(
  argv: string[],
  extra: { env?: Record<string, string | undefined>; login?: boolean } = {},
) {
  const out = recorder();
  const json: string[] = [];
  const code = await runCli(argv, {
    cwd: fixture.root,
    reporter: out,
    // `login`: the Studio CLI's session instead of DECO_TOKEN (an API key).
    env: { ...studio.env, ...(extra.login ? { DECO_TOKEN: undefined } : {}), ...extra.env },
    stdout: (text) => json.push(text),
    runCommand: async () => {
      if (extra.login) return `${TOKEN}\n`;
      throw Object.assign(new Error("exit 1"), { stderr: "Not logged in." });
    },
  });
  return {
    code,
    out,
    text: out.text(),
    json: json.length > 0 ? JSON.parse(json[json.length - 1]!) : undefined,
    stdoutLines: json,
  };
}

function block(name: string): unknown {
  return JSON.parse(fixture.read(`.deco/blocks/${blockFileName(name)}`));
}
function pullJson(): any {
  return JSON.parse(fixture.read(".deco/pull.json"));
}
function rpcCalls() {
  return studio.requests
    .filter((r) => r.path.endsWith("/tools/content_rpc"))
    .map((r) => JSON.parse(r.body).calls[0].params);
}

describe("deco login", () => {
  it("login prints Studio CLI's login, for the configured Studio", async () => {
    const r = await deco(["login"]);
    expect(r.code).toBe(0);
    expect(r.text).toContain(`npx decocms auth login --target=${studio.studioUrl}`);
    expect(studio.requests).toHaveLength(0);
  });

  it("init and link are gone (the site is DECO_SITE)", async () => {
    for (const command of ["init", "link"]) {
      const r = await deco([command, "acme/shop"]);
      expect(r.code).toBe(64);
      expect(r.text).toContain(`unknown command "${command}"`);
    }
  });
});

describe("the site: DECO_SITE", () => {
  const site = (env: Record<string, string | undefined> = {}) =>
    resolveSite(decoPaths(fixture.root), env);

  it("comes from the environment, then .env, .dev.vars, wrangler.jsonc, wrangler.json, wrangler.toml", () => {
    fs.rmSync(path.join(fixture.root, ".env"));
    fixture.write(
      "wrangler.toml",
      'name = "x"\n[vars]\nOTHER = "1"\nDECO_SITE = "from-toml" # the site\n[env.preview.vars]\nDECO_SITE = "no"\n',
    );
    expect(site()).toEqual({ site: "from-toml", from: "wrangler.toml" });
    fixture.write("wrangler.json", { name: "x", vars: { DECO_SITE: "from-json" } });
    expect(site().site).toBe("from-json");
    fixture.write(
      "wrangler.jsonc",
      '{\n  // the worker\n  "name": "a//b", /* not a comment end: */\n  "vars": {\n    "URL": "https://x.test/*y*/",\n    "DECO_SITE": "from-jsonc", // the Studio site\n  },\n}\n',
    );
    expect(site().site).toBe("from-jsonc");
    fixture.write(".dev.vars", 'DECO_SITE="from-dev-vars"\n');
    expect(site().site).toBe("from-dev-vars");
    fixture.write(".env", "# comment\nexport DECO_SITE=from-env-file # trailing\n");
    expect(site()).toEqual({ site: "from-env-file", from: ".env" });
    expect(site({ DECO_SITE: " from-process " })).toEqual({
      site: "from-process",
      from: "the environment",
    });
  });

  it("an empty value falls through; none anywhere is a usage error (64) naming where it looked", async () => {
    fixture.write(".env", "DECO_SITE=\n");
    fixture.write("wrangler.jsonc", '{ "vars": { "DECO_SITE": "shop" } }');
    expect(site().site).toBe("shop");
    fs.rmSync(path.join(fixture.root, "wrangler.jsonc"));
    const r = await deco(["pull"]);
    expect(r.code).toBe(64);
    for (const where of [".env", ".dev.vars", "wrangler.jsonc", "wrangler.json", "wrangler.toml"])
      expect(r.text).toContain(where);
    expect(r.text).toContain("DECO_SITE");
    expect((await deco(["drafts", "list"], { env: { DECO_SITE: "no/slash" } })).code).toBe(64);
    fs.rmSync(path.join(fixture.root, ".deco"), { recursive: true });
    const none = await deco(["drafts", "list"], { env: { DECO_SITE: SITE } });
    expect(none.code).toBe(64);
    expect(none.text).toContain("run inside your app or pass --root");
    expect(studio.requests).toHaveLength(0);
  });

  it("the deco Editor is called at /api/cli/v1/<org>/<site>; an unknown site exits 1", async () => {
    expect((await deco(["drafts", "list"])).code).toBe(0);
    expect(studio.requests.at(-1)!.path).toBe(
      `/editor/api/cli/v1/${ORG}/${SITE}/tools/list_drafts`,
    );
    const r = await deco(["drafts", "list", "--json"], { env: { DECO_SITE: "elsewhere" } });
    expect(r.code).toBe(1);
    expect(r.json.error.code).toBe("site_not_found");
  });

  it("stripJsonc keeps strings and drops comments and trailing commas; toml reads [vars] or inline vars", () => {
    expect(JSON.parse(stripJsonc('{"a":"//x", /* c */ "b":[1,2,],// d\n}'))).toEqual({
      a: "//x",
      b: [1, 2],
    });
    expect(JSON.parse(stripJsonc('{"a":"q\\"/*x*/"}'))).toEqual({ a: 'q"/*x*/' });
    expect(wranglerTomlVar("vars = { A = 'b', DECO_SITE = 'inline' }\n", "DECO_SITE")).toBe(
      "inline",
    );
    expect(wranglerTomlVar('[env.x.vars]\nDECO_SITE = "no"\n', "DECO_SITE")).toBeUndefined();
  });
});

describe("deco pull", () => {
  it("writes production into .deco/blocks and pull.json, with no credentials", async () => {
    const revision = studio.release({ home: hero("Home"), "pages/a b": hero("A") });
    fixture.write(".deco/blocks/stale.json", hero("old"));
    const r = await deco(["pull", "--force"]);
    expect(r.code).toBe(0);
    expect(block("home")).toEqual(hero("Home"));
    expect(block("pages/a b")).toEqual(hero("A"));
    expect(fixture.exists(".deco/blocks/stale.json")).toBe(false);
    expect(fixture.read(`.deco/blocks/${blockFileName("home")}`)).toBe(
      serializeBlock(hero("Home")),
    );
    const state = pullJson();
    expect(state).toMatchObject({ format: 1, draft: null, revision });
    expect(state.blocks.home).toEqual({ hash: await blockVersion(hero("Home")), ifMatch: null });
    // Production pulls read only the CDN, never with a token.
    expect(studio.requests.every((q) => q.path.startsWith("/cdn/"))).toBe(true);
    expect(studio.requests.every((q) => q.headers.authorization === undefined)).toBe(true);
    // The index once, then each body once, by hash: no revision is read whole.
    const paths = studio.requests.map((q) => q.path.replace(`/cdn/sites/${SITE}/`, ""));
    expect(paths[0]).toBe("latest.json");
    expect(paths.slice(1).sort()).toEqual(
      [
        `blocks/${await blockVersion(hero("Home"))}.json`,
        `blocks/${await blockVersion(hero("A"))}.json`,
      ].sort(),
    );
  });

  it("fetches at most 16 bodies at a time", async () => {
    const blocks = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`b${i}`, hero(`B${i}`)]),
    );
    const names = Object.keys(blocks);
    const entries: Record<string, unknown> = {};
    for (const name of names) entries[name] = { version: await blockVersion(blocks[name]) };
    const revision = "fe6c5e0d97f1-0193a1f2-6800-7c3e-9d2a-4b8e1f0c7a51";
    let inFlight = 0;
    let most = 0;
    const delivery = new Delivery("https://cdn.test", SITE, async (input) => {
      const url = String(input);
      if (url.endsWith("/latest.json")) {
        return Response.json({ revision, sequence: 1, blocks: entries });
      }
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      const hash = /blocks\/(.+)\.json$/.exec(url)![1];
      const name = names.find((n) => (entries[n] as { version: string }).version === hash)!;
      return Response.json(blocks[name]);
    });
    const production = await delivery.production();
    expect(Object.keys(production.blocks)).toEqual(names); // in the index's order
    expect(most).toBe(16);
  });

  it("a draft pull layers the draft over production; ifMatch is draft-relative", async () => {
    studio.release({ home: hero("Home"), footer: hero("F"), gone: hero("G") });
    await studio.save("pdp", { home: hero("Draft home") }, ["gone"]);
    const r = await deco(["pull", "--draft=pdp"]);
    expect(r.code).toBe(0);
    expect(block("home")).toEqual(hero("Draft home"));
    expect(block("footer")).toEqual(hero("F"));
    expect(fixture.exists(".deco/blocks/gone.json")).toBe(false);
    const state = pullJson();
    expect(state.draft).toBe("pdp");
    expect(state.blocks.home.ifMatch).toBe(await blockVersion(hero("Draft home")));
    expect(state.blocks.footer.ifMatch).toBeNull();
    expect(state.blocks.gone).toEqual({ hash: null, ifMatch: TOMBSTONE_VERSION });
    const auth = studio.requests.find((q) => !q.path.startsWith("/cdn/"))!;
    expect(auth.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(auth.headers["user-agent"]).toMatch(/^deco-cli\//);
  });

  it("refuses to overwrite unpushed changes without --force", async () => {
    studio.release({ home: hero("Home") });
    expect((await deco(["pull"])).code).toBe(0);
    fixture.write(".deco/blocks/home.json", hero("Mine"));
    const r = await deco(["pull", "--json"]);
    expect(r.code).toBe(1);
    expect(r.json).toMatchObject({
      ok: false,
      exitCode: 1,
      error: { code: "unpushed_changes" },
      changes: [{ name: "home", status: "changed" }],
    });
    expect(block("home")).toEqual(hero("Mine"));
    expect((await deco(["pull", "--force"])).code).toBe(0);
    expect(block("home")).toEqual(hero("Home"));
  });

  it("a site never published pulls as empty; the CDN unreachable exits 4", async () => {
    expect((await deco(["pull"])).code).toBe(0);
    expect(pullJson()).toMatchObject({ revision: null, blocks: {} });
    const down = await deco(["pull"], { env: { DECO_DELIVERY_URL: "http://127.0.0.1:9/cdn" } });
    expect(down.code).toBe(4);
  });

  it("a draft pull without a token exits 3 and tells how to log in", async () => {
    studio.release({ home: hero("Home") });
    await studio.save("pdp", { home: hero("x") });
    const r = await deco(["pull", "--draft=pdp"], { env: { DECO_TOKEN: undefined } });
    expect(r.code).toBe(3);
    expect(r.text).toContain(`run: npx decocms auth login --target=${studio.studioUrl}`);
  });
});

describe("deco diff", () => {
  it("shows what the folder changes against what was pulled", async () => {
    studio.release({ home: hero("Home"), footer: hero("F") });
    await deco(["pull"]);
    fixture.write(".deco/blocks/home.json", hero("New home"));
    fixture.write(".deco/blocks/promo.json", hero("P"));
    fs.rmSync(path.join(fixture.root, ".deco/blocks/footer.json"));
    const r = await deco(["diff", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.changes).toEqual([
      { name: "footer", status: "deleted" },
      { name: "home", status: "changed" },
      { name: "promo", status: "new" },
    ]);
    expect(r.text).toContain('-   "title": "Home",');
    expect(r.text).toContain('+   "title": "New home",');
  });

  it("--draft compares the folder with a draft", async () => {
    studio.release({ home: hero("Home") });
    await deco(["pull"]);
    await studio.save("pdp", { home: hero("Theirs") });
    const r = await deco(["diff", "--draft=pdp", "--json"]);
    expect(r.json.changes).toEqual([{ name: "home", status: "changed" }]);
    expect(r.text).toContain("against draft pdp as it is now (over revision");
  });

  it("after a draft pull, diffs against the draft as it is now, and says so", async () => {
    const revision = studio.release({ home: hero("Home") });
    await studio.save("pdp", { home: hero("Draft") });
    await deco(["pull", "--draft=pdp"]);
    await studio.save("pdp", { home: hero("Theirs since") });
    fixture.write(".deco/blocks/home.json", hero("Mine"));
    const r = await deco(["diff", "--json"]);
    expect(r.json.changes).toEqual([{ name: "home", status: "changed" }]);
    expect(r.text).toContain('-   "title": "Theirs since",');
    expect(r.text).toContain(`1 change against draft pdp as it is now (over revision ${revision})`);
    await deco(["pull", "--force"]);
    expect((await deco(["diff"])).text).toContain(
      `no changes against production (revision ${revision})`,
    );
  });
});

describe("deco push", () => {
  it("deletes are sent only with --prune", async () => {
    studio.release({ home: hero("Home"), footer: hero("F") });
    await deco(["pull"]);
    fixture.write(".deco/blocks/home.json", hero("New home"));
    fs.rmSync(path.join(fixture.root, ".deco/blocks/footer.json"));
    const r = await deco(["push", "--draft=pdp"]);
    expect(r.code).toBe(0);
    expect(rpcCalls()).toEqual([
      { set: { home: hero("New home") }, delete: [], ifMatch: { home: null } },
    ]);
    expect(studio.drafts.get("pdp")!.body.delete).toEqual([]);
    // The skipped delete is named, with the flag that sends it.
    expect(r.text).toContain(
      "not sent: 1 deleted block (footer); push with --prune to send deletes",
    );
    expect((await deco(["push", "--draft=pdp", "--prune"])).text).not.toContain("not sent");
  });

  it("sends only the names changed locally that differ from latest ⊕ the draft now, as one save", async () => {
    studio.release({ home: hero("Home"), footer: hero("F"), keep: hero("K"), same: hero("S") });
    await deco(["pull"]);
    // Someone saves into the draft the change this folder makes too: nothing to send for it.
    await studio.save("pdp", { same: hero("S2") });
    fixture.write(".deco/blocks/same.json", hero("S2"));
    // A remote edit to a block this folder never touched is never reverted.
    await studio.save("pdp", { keep: hero("K2") });
    fixture.write(".deco/blocks/home.json", hero("New home"));
    fixture.write(".deco/blocks/promo.json", hero("P"));
    fs.rmSync(path.join(fixture.root, ".deco/blocks/footer.json"));
    const r = await deco(["push", "--draft=pdp", "--prune"]);
    expect(r.code).toBe(0);
    expect(rpcCalls()).toEqual([
      {
        set: { home: hero("New home"), promo: hero("P") },
        delete: ["footer"],
        ifMatch: { footer: null, home: null, promo: null },
      },
    ]);
    const draft = studio.drafts.get("pdp")!;
    expect(draft.body.set).toEqual({
      same: hero("S2"),
      keep: hero("K2"),
      home: hero("New home"),
      promo: hero("P"),
    });
    expect(draft.body.delete).toEqual(["footer"]);
    expect(r.text).toContain("preview: https://www.store.test/?__draft=");
    // pull.json now records the draft's versions: pushing again sends nothing.
    const state = pullJson();
    expect(state.draft).toBe("pdp");
    expect(state.blocks.home.ifMatch).toBe(await blockVersion(hero("New home")));
    expect(state.blocks.footer).toEqual({ hash: null, ifMatch: TOMBSTONE_VERSION });
    expect((await deco(["push", "--draft=pdp", "--prune"])).code).toBe(0);
    expect(rpcCalls()).toHaveLength(1);
    // A second edit is guarded by the draft's version, read at push time.
    fixture.write(".deco/blocks/home.json", hero("Newer"));
    expect((await deco(["push", "--draft=pdp"])).code).toBe(0);
    expect(rpcCalls()[1]!.ifMatch).toEqual({ home: await blockVersion(hero("New home")) });
  });

  it("pushing to a draft other than the pulled one sends null for every block", async () => {
    studio.release({ home: hero("Home") });
    await studio.save("a", { home: hero("A") });
    await deco(["pull", "--draft=a"]);
    expect(pullJson().blocks.home.ifMatch).not.toBeNull();
    fixture.write(".deco/blocks/home.json", hero("Mine"));
    expect((await deco(["push", "--draft=b"])).code).toBe(0);
    expect(rpcCalls()[0]!.ifMatch).toEqual({ home: null });
    expect(pullJson().draft).toBe("b");
  });

  it("a conflict (a save racing the push) applies nothing, names who and when, and exits 2", async () => {
    studio.release({ home: hero("Home") });
    await studio.save("pdp", { home: hero("First") });
    await deco(["pull", "--draft=pdp"]);
    fixture.write(".deco/blocks/home.json", hero("Mine"));
    // A save lands between the push's read of the draft and its blocks.apply.
    studio.beforeApply = () => studio.save("pdp", { home: hero("Theirs") }, [], "usr_456");
    const r = await deco(["push", "--draft=pdp", "--json"]);
    expect(r.code).toBe(2);
    expect(r.json).toMatchObject({
      ok: false,
      exitCode: 2,
      error: { code: "conflict" },
      conflicts: {
        home: {
          expected: await blockVersion(hero("First")),
          actual: await blockVersion(hero("Theirs")),
          theirs: hero("Theirs"),
          editor: { userId: "usr_456" },
        },
      },
    });
    expect(r.text).toContain("conflict: home: changed by usr_456 at 20");
    expect(r.text).toContain('-   "title": "Theirs",');
    expect(r.text).toContain('+   "title": "Mine",');
    expect(studio.drafts.get("pdp")!.body.set.home).toEqual(hero("Theirs"));
  });

  it("--ours keeps yours: resends with the version it conflicted with", async () => {
    studio.release({ home: hero("Home") });
    await studio.save("pdp", { home: hero("First") });
    await deco(["pull", "--draft=pdp"]);
    fixture.write(".deco/blocks/home.json", hero("Mine"));
    studio.beforeApply = () => studio.save("pdp", { home: hero("Theirs") });
    const r = await deco(["push", "--draft=pdp", "--ours"]);
    expect(r.code).toBe(0);
    expect(studio.drafts.get("pdp")!.body.set.home).toEqual(hero("Mine"));
    expect(rpcCalls()[1]!.ifMatch.home).toBe(await blockVersion(hero("Theirs")));
  });

  it("--theirs takes theirs into .deco/blocks and sends the rest", async () => {
    studio.release({ home: hero("Home"), footer: hero("F") });
    await studio.save("pdp", { home: hero("First") });
    await deco(["pull", "--draft=pdp"]);
    fixture.write(".deco/blocks/home.json", hero("Mine"));
    fixture.write(".deco/blocks/footer.json", hero("My footer"));
    studio.beforeApply = () => studio.save("pdp", { home: hero("Theirs") });
    const r = await deco(["push", "--draft=pdp", "--theirs"]);
    expect(r.code).toBe(0);
    expect(block("home")).toEqual(hero("Theirs"));
    expect(studio.drafts.get("pdp")!.body.set).toEqual({
      home: hero("Theirs"),
      footer: hero("My footer"),
    });
    expect(rpcCalls()[1]).toEqual({
      set: { footer: hero("My footer") },
      delete: [],
      ifMatch: { footer: null },
    });
    expect(pullJson().blocks.home.ifMatch).toBe(await blockVersion(hero("Theirs")));
    // Nothing left to push.
    expect((await deco(["diff", "--json"])).json.changes).toEqual([]);
  });

  it("--theirs for a name the draft no longer holds takes production's body, reading that name only", async () => {
    studio.release({ home: hero("Home"), footer: hero("F"), header: hero("H") });
    await deco(["pull"]);
    fixture.write(".deco/blocks/home.json", hero("Mine"));
    fixture.write(".deco/blocks/footer.json", hero("My footer"));
    // Studio says home conflicts and the draft holds none of it: production's home is theirs.
    studio.inject.set("POST /drafts/pdp/rpc", [
      {
        status: 200,
        json: {
          jsonrpc: "2.0",
          id: 1,
          error: {
            code: -32002,
            message: "conflict",
            data: { entries: { home: { expected: "x", actual: null } }, draft: {} },
          },
        },
      },
    ]);
    const before = studio.requests.length;
    const r = await deco(["push", "--draft=pdp", "--theirs"]);
    expect(r.code).toBe(0);
    expect(block("home")).toEqual(hero("Home"));
    expect(studio.drafts.get("pdp")!.body.set).toEqual({ footer: hero("My footer") });
    // Production is read for home alone, never every body (header is never fetched).
    const fetched = studio.requests.slice(before).filter((q) => q.path.includes("/blocks/"));
    const header = await blockVersion(hero("H"));
    expect(fetched.some((q) => q.path.includes(header))).toBe(false);
  });

  it("--ours still applies to a conflict on the re-send after a save stopped part way", async () => {
    studio.release({ home: hero("Home") });
    await studio.save("pdp", { home: hero("First") });
    await deco(["pull", "--draft=pdp"]);
    fixture.write(".deco/blocks/home.json", hero("Mine"));
    fixture.write(".deco/blocks/promo.json", hero("P"));
    const promo = await blockVersion(hero("P"));
    // The first save stops with promo landed; a save of home lands before the re-send.
    studio.inject.set("POST /drafts/pdp/rpc", [
      {
        status: 200,
        json: {
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32008, message: "busy", data: { retryAfterMs: 250, landed: { promo } } },
        },
      },
    ]);
    studio.beforeApply = () => studio.save("pdp", { home: hero("Theirs") });
    const r = await deco(["push", "--draft=pdp", "--ours"]);
    expect(r.code).toBe(0);
    expect(studio.drafts.get("pdp")!.body.set.home).toEqual(hero("Mine"));
    expect(rpcCalls().map((p) => Object.keys(p.set).sort())).toEqual([
      ["home", "promo"],
      ["home"],
      ["home"],
    ]);
    expect(rpcCalls()[2]!.ifMatch.home).toBe(await blockVersion(hero("Theirs")));
  });

  it("--ours with --theirs, or no --draft, is a usage error", async () => {
    expect((await deco(["push"])).code).toBe(64);
    expect((await deco(["push", "--draft=x", "--ours", "--theirs"])).code).toBe(64);
    expect((await deco(["push", "--draft=-bad"])).code).toBe(64);
    expect((await deco(["push", "--draft=x", "--nope"])).code).toBe(64);
  });

  it("Unavailable exits 5 and applies nothing; a 401 exits 3; a 5xx exits 4", async () => {
    studio.release({ home: hero("Home") });
    await deco(["pull"]);
    fixture.write(".deco/blocks/home.json", hero("Mine"));
    studio.inject.set("POST /drafts/pdp/rpc", [
      {
        status: 200,
        json: {
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32008, message: "busy", data: { retryAfterMs: 250 } },
        },
      },
    ]);
    const busy = await deco(["push", "--draft=pdp", "--json"]);
    expect(busy.code).toBe(5);
    expect(busy.json.error.code).toBe("unavailable");
    expect(studio.drafts.get("pdp")!.body.set).toEqual({});
    expect((await deco(["push", "--draft=pdp"], { env: { DECO_TOKEN: "wrong" } })).code).toBe(3);
    studio.inject.set("POST /drafts", [{ status: 502, json: { error: "bad gateway" } }]);
    expect((await deco(["push", "--draft=pdp"])).code).toBe(4);
    studio.inject.set("POST /drafts", [{ status: 429, json: { error: "slow down" } }]);
    expect((await deco(["push", "--draft=pdp"])).code).toBe(5);
    expect((await deco(["push", "--draft=pdp"])).code).toBe(0);
  });

  it("a push that doesn't fit one save (8 MiB, 500 names) fails before anything is sent (exit 1)", async () => {
    const big = (n: number) => ({
      __resolveType: "hero",
      title: String(n),
      size: "x".repeat(1_000_000),
    });
    studio.release({});
    await deco(["pull"]);
    for (let i = 0; i < 9; i++) fixture.write(`.deco/blocks/b${i}.json`, big(i));
    const bytes = await deco(["push", "--draft=pdp", "--json"]);
    expect(bytes.code).toBe(1);
    expect(bytes.json).toMatchObject({ ok: false, error: { code: "too_large" } });
    for (let i = 0; i < 9; i++) fs.rmSync(path.join(fixture.root, `.deco/blocks/b${i}.json`));
    for (let i = 0; i < 501; i++) fixture.write(`.deco/blocks/t${i}.json`, hero(`T${i}`));
    const names = await deco(["push", "--draft=pdp", "--json"]);
    expect(names.code).toBe(1);
    expect(names.json).toMatchObject({ ok: false, error: { code: "too_large" } });
    expect(rpcCalls()).toHaveLength(0);
  }, 60_000);

  it("a save that stopped part way (-32008 with landed) keeps what landed and sends the rest once", async () => {
    studio.release({ home: hero("Home") });
    await deco(["pull"]);
    fixture.write(".deco/blocks/home.json", hero("New home"));
    fixture.write(".deco/blocks/promo.json", hero("P"));
    const promo = await blockVersion(hero("P"));
    const stopped = {
      status: 200,
      json: {
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32008, message: "busy", data: { retryAfterMs: 250, landed: { promo } } },
      },
    };
    // The injected answer stands for Studio having written promo before it stopped.
    studio.inject.set("POST /drafts/pdp/rpc", [stopped]);
    const r = await deco(["push", "--draft=pdp"]);
    expect(r.code).toBe(0);
    expect(rpcCalls().map((p) => Object.keys(p.set).sort())).toEqual([["home", "promo"], ["home"]]);
    expect(pullJson().blocks.promo.ifMatch).toBe(promo);
    // Stopped again on the re-send: exit 5, what landed recorded.
    fixture.write(".deco/blocks/home.json", hero("Newer"));
    fixture.write(".deco/blocks/a.json", hero("A"));
    const a = await blockVersion(hero("A"));
    const stop = (landed: Record<string, string>) => ({
      ...stopped,
      json: { ...stopped.json, error: { ...stopped.json.error, data: { landed } } },
    });
    studio.inject.set("POST /drafts/pdp/rpc", [stop({ a }), stop({})]);
    const busy = await deco(["push", "--draft=pdp", "--json"]);
    expect(busy.code).toBe(5);
    expect(busy.json.error.code).toBe("unavailable");
    expect(pullJson().blocks.a.ifMatch).toBe(a);
  });

  it("a block over 1 MiB fails before anything is sent (exit 1)", async () => {
    studio.release({});
    await deco(["pull"]);
    fixture.write(".deco/blocks/ok.json", hero("ok"));
    fixture.write(".deco/blocks/huge.json", {
      __resolveType: "hero",
      t: "x".repeat(2 * 1024 * 1024),
    });
    const r = await deco(["push", "--draft=pdp", "--json"]);
    expect(r.code).toBe(1);
    expect(r.json).toMatchObject({ ok: false, error: { code: "too_large" } });
    expect(rpcCalls()).toHaveLength(0);
  }, 60_000);
});

describe("push batching", () => {
  it("packs exactly: every batch's serialized request is at most the limit", () => {
    const items = Array.from({ length: 40 }, (_, i) => ({
      name: `n${i}`,
      block: { __resolveType: "x", v: "é".repeat(i * 7) },
      hash: "h",
      ifMatch: i % 3 === 0 ? null : "v",
    }));
    items.push({
      name: "gone",
      block: undefined as never,
      hash: null as never,
      ifMatch: "tombstone",
    });
    for (const limit of [800, 1500, 5000]) {
      const batches = packBatches(items as never, limit);
      expect(batches.flat()).toHaveLength(items.length);
      if (limit === 800) expect(batches.length).toBeGreaterThan(5);
      for (const batch of batches) {
        const params = {
          set: Object.fromEntries(batch.filter((i) => i.block).map((i) => [i.name, i.block])),
          delete: batch.filter((i) => !i.block).map((i) => i.name),
          ifMatch: Object.fromEntries(batch.map((i) => [i.name, i.ifMatch])),
        };
        expect(Buffer.byteLength(applyRequestBody(params as never))).toBeLessThanOrEqual(limit);
      }
    }
    expect(() => packBatches(items as never, 100)).toThrow(/alone is larger/);
  });

  it("starts a new batch at 500 names, the handler's cap on one blocks.apply", () => {
    const items = Array.from({ length: 1201 }, (_, i) => ({
      name: `n${i}`,
      block: i % 4 === 0 ? undefined : { v: i },
      hash: "h",
      ifMatch: null,
    }));
    const batches = packBatches(items as never);
    expect(batches.map((b) => b.length)).toEqual([500, 500, 201]);
    expect(batches.flat().map((i) => i.name)).toEqual(items.map((i) => i.name));
  });

  it("refuses a block over 1 MiB a block, however large the request cap", () => {
    const items = [
      { name: "big", block: { t: "x".repeat(1024 * 1024) }, hash: "h", ifMatch: null },
    ];
    expect(() => packBatches(items as never)).toThrow(/larger than a save can carry/);
  });
});

describe("deco publish", () => {
  it("prints the draft's changes, then makes it live", async () => {
    const before = studio.release({ home: hero("Home"), footer: hero("F") });
    await studio.save("pdp", { home: hero("New") });
    const r = await deco(["publish", "--draft=pdp", "--message=Black Friday", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({
      ok: true,
      result: "published",
      previous: before,
      draftEmptied: true,
    });
    expect(r.text).toContain('+   "title": "New",');
    // The diff reads the draft's names only: footer's body is never fetched.
    const bodies = studio.requests.filter((q) => q.path.includes("/blocks/"));
    expect(bodies.map((q) => q.path)).toEqual([
      `/cdn/sites/${SITE}/blocks/${await blockVersion(hero("Home"))}.json`,
    ]);
    expect(studio.revisions.get(studio.latest!)!.meta).toMatchObject({
      draft: "pdp",
      message: "Black Friday",
    });
    expect((await deco(["publish", "--draft=pdp", "--json"])).json.result).toBe("up-to-date");
  });

  it("production moved exits 5; an unknown draft exits 1; no --draft is 64", async () => {
    studio.release({});
    await studio.save("pdp", { home: hero("New") });
    studio.inject.set("POST /drafts/pdp/publish", [
      { status: 409, json: { error: "production moved, try again", code: "production_moved" } },
    ]);
    expect((await deco(["publish", "--draft=pdp"])).code).toBe(5);
    studio.inject.set("POST /drafts/pdp/publish", [
      { status: 503, json: { error: "x", code: "unavailable" } },
    ]);
    expect((await deco(["publish", "--draft=pdp"])).code).toBe(5);
    expect((await deco(["publish", "--draft=nope"])).code).toBe(1);
    expect((await deco(["publish"])).code).toBe(64);
  });
});

describe("exit codes of a Studio answer (contract §7.4)", () => {
  it("only 409 production_moved is busy (5); 409 not_published (§4.11) is a failure (1)", () => {
    expect(exitCodeForStatus(409, "production_moved")).toBe(5);
    expect(exitCodeForStatus(409, "not_published")).toBe(1);
    expect(exitCodeForStatus(409, undefined)).toBe(1);
  });
});

describe("deco drafts and releases", () => {
  it("new, list, url and discard", async () => {
    const created = await deco(["drafts", "new", "feature/x", "--json"]);
    expect(created.code).toBe(0);
    expect(created.json.draft).toMatchObject({ name: "feature/x", created: true });
    // The name travels as a tool argument, not in the path.
    expect(studio.requests.at(-1)!.path).toBe(
      `/editor/api/cli/v1/${ORG}/${SITE}/tools/create_draft`,
    );
    expect(JSON.parse(studio.requests.at(-1)!.body)).toEqual({ draft: "feature/x" });
    expect((await deco(["drafts", "new", "feature/x", "--json"])).json.draft.created).toBe(false);
    const list = await deco(["drafts", "list", "--json"]);
    expect(list.json.drafts.map((d: { name: string }) => d.name)).toEqual(["feature/x"]);
    const url = await deco(["drafts", "url", "feature/x"]);
    expect(url.text).toMatch(/^https:\/\/www\.store\.test\/\?__draft=/);
    expect(studio.requests.at(-1)!.path).toBe(`/editor/api/cli/v1/${ORG}/${SITE}/tools/get_draft`);
    expect((await deco(["drafts", "discard", "feature/x"])).code).toBe(0);
    expect(studio.drafts.size).toBe(0);
    expect((await deco(["drafts", "url", "feature/x"])).code).toBe(1);
    expect((await deco(["drafts"])).code).toBe(64);
    expect((await deco(["drafts", "new"])).code).toBe(64);
  });

  it("drafts new --preview and drafts preview set the draft's own preview address; --reset goes back", async () => {
    const made = await deco([
      "drafts",
      "new",
      "pr-928",
      "--preview=https://pr-928.store.app",
      "--json",
    ]);
    expect(made.code).toBe(0);
    expect(made.json.draft.previewUrl).toMatch(
      new RegExp(`^${"https://pr-928.store.app/?__draft=".replace(/[.?]/g, "\\$&")}`),
    );
    const moved = await deco([
      "drafts",
      "preview",
      "pr-928",
      "https://pr-928-b.store.app",
      "--json",
    ]);
    expect(moved.json).toMatchObject({
      ok: true,
      draft: "pr-928",
      previewServerUrl: "https://pr-928-b.store.app",
    });
    expect(moved.json.previewUrl).toMatch(
      new RegExp(`^${"https://pr-928-b.store.app/?__draft=".replace(/[.?]/g, "\\$&")}`),
    );
    const reset = await deco(["drafts", "preview", "pr-928", "--reset", "--json"]);
    const patch = studio.requests.filter((q) => q.path.endsWith("/tools/update_draft")).at(-1)!;
    expect(JSON.parse(patch.body)).toEqual({ draft: "pr-928", previewServerUrl: null });
    expect(reset.json).toMatchObject({ ok: true, previewServerUrl: null });
    expect(reset.json.previewUrl).toMatch(
      new RegExp(`^${"https://www.store.test/?__draft=".replace(/[.?]/g, "\\$&")}`),
    );
    expect((await deco(["drafts", "preview", "pr-928"])).code).toBe(64);
    expect((await deco(["drafts", "preview", "pr-928", "https://x.app", "--reset"])).code).toBe(64);
    expect((await deco(["drafts", "url", "pr-928", "--preview=https://x.app"])).code).toBe(64);
    expect((await deco(["drafts", "url", "pr-928", "extra"])).code).toBe(64);
    expect((await deco(["drafts", "new", "bad-url", "--preview=ftp://x"])).code).toBe(64);
    expect((await deco(["drafts", "new", "bad-url", "--preview="])).code).toBe(64);
    expect(
      (await deco(["drafts", "list", "--json"])).json.drafts.some(
        (d: { name: string }) => d.name === "bad-url",
      ),
    ).toBe(false);
    expect((await deco(["drafts", "new", "x", "--reset"])).code).toBe(64);
  });

  it("releases lists a page and prints the next cursor", async () => {
    studio.release({ a: hero("1") });
    studio.release({ a: hero("2") });
    studio.release({ a: hero("3") });
    const r = await deco(["releases", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.revisions).toHaveLength(2);
    expect(r.json.nextCursor).toBe("2");
    expect(r.text).toContain("more: deco releases --cursor=2");
    const next = await deco(["releases", "--cursor=2", "--json"]);
    expect(next.json.revisions).toHaveLength(1);
    expect(next.json.nextCursor).toBeNull();
  });

  it("releases prints an unreadable row as unreadable, with its id only", async () => {
    const live = studio.release({ a: hero("2") });
    const broken = "fe6c5e0d97ff-0193a1f2-6800-7c3e-9d2a-4b8e1f0c7a55";
    const revisions = [
      { id: live, status: "current", meta: studio.revisions.get(live)!.meta },
      { id: broken, status: "unreadable" },
    ];
    const page = { live, revisions, nextCursor: null };
    studio.inject.set("GET /releases", [{ status: 200, json: page, times: 2 }]);
    const r = await deco(["releases"]);
    expect(r.code).toBe(0);
    const line = r.text.split("\n").find((l: string) => l.startsWith(broken));
    expect(line).toBe(`${broken}  unreadable  (its meta.json couldn't be read)`);
    expect(r.text).toMatch(new RegExp(`^${live}  current  `, "m"));
    const json = await deco(["releases", "--json"]);
    expect(json.json.revisions).toEqual(revisions);
  });

  it("releases marks only the current row; every other one is a plain row", async () => {
    const first = studio.release({ a: hero("1") }, { message: "first" });
    const live = studio.release({ a: hero("2") });
    const r = await deco(["releases"]);
    expect(r.code).toBe(0);
    expect(r.text).toMatch(new RegExp(`^${live}  current  \\S`, "m"));
    const line = r.text.split("\n").find((l: string) => l.startsWith(first))!;
    expect(line).toMatch(new RegExp(`^${first}  \\d{4}-`));
    expect(r.text).not.toMatch(/never live|was live/);
    const json = await deco(["releases", "--json"]);
    const statuses = Object.fromEntries(
      json.json.revisions.map((row: { id: string; status: string }) => [row.id, row.status]),
    );
    expect(statuses).toEqual({ [live]: "current", [first]: "listed" });
  });

  it("releases exits 5 when Studio answers 503 unavailable", async () => {
    studio.inject.set("GET /releases", [
      {
        status: 503,
        json: { error: "The CMS storage is unavailable; try again", code: "unavailable" },
      },
    ]);
    expect((await deco(["releases"])).code).toBe(5);
  });
});

describe("deco schema push and the token", () => {
  it("sends .deco/schema.gen.json to the deco Editor's push_schema tool, with no Studio call", async () => {
    const text = '{\n  "blocksMajor": 8,\n  "x": "é"\n}\n';
    fixture.write(".deco/schema.gen.json", text);
    const r = await deco(["schema", "push", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json).toEqual({ ok: true, etag: "schemaetag", blocksMajor: 8 });
    expect(JSON.parse(studio.schema!)).toEqual(JSON.parse(text));
    const put = studio.requests.at(-1)!;
    expect(put.method).toBe("POST");
    expect(put.path).toBe(`/editor/api/cli/v1/${ORG}/${SITE}/tools/push_schema`);
    expect(JSON.parse(put.body)).toEqual({ schema: JSON.parse(text) });
    expect(put.headers["content-type"]).toBe("application/json");
    expect(studio.requests.some((q) => !q.path.startsWith("/editor/"))).toBe(false);
    fs.rmSync(path.join(fixture.root, ".deco/schema.gen.json"));
    expect((await deco(["schema", "push"])).code).toBe(1);
    expect((await deco(["schema", "pull"])).code).toBe(64);
  });

  it("--draft sends the schema to that draft only (push_schema with draft)", async () => {
    fixture.write(".deco/schema.gen.json", '{"blocksMajor":8,"v":"pr"}');
    expect((await deco(["drafts", "new", "feature/x"])).code).toBe(0);
    const r = await deco(["schema", "push", "--draft=feature/x", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json).toEqual({
      ok: true,
      etag: "draftschemaetag",
      blocksMajor: 8,
      draft: "feature/x",
    });
    const put = studio.requests.at(-1)!;
    expect(put.path).toBe(`/editor/api/cli/v1/${ORG}/${SITE}/tools/push_schema`);
    expect(JSON.parse(put.body)).toEqual({
      schema: { blocksMajor: 8, v: "pr" },
      draft: "feature/x",
    });
    expect(studio.schema).toBeNull();
    expect((await deco(["schema", "push", "--draft=nope"])).code).toBe(1);
    expect((await deco(["schema", "--draft=x"])).code).toBe(64);
  });

  it("without DECO_TOKEN, runs npx decocms auth token --target=<DECO_STUDIO_URL>", async () => {
    const calls: string[][] = [];
    const out = recorder();
    const code = await runCli(["drafts", "list"], {
      cwd: fixture.root,
      reporter: out,
      env: {
        DECO_STUDIO_URL: `${studio.studioUrl}/`,
        DECO_EDITOR_URL: studio.editorUrl,
        DECO_DELIVERY_URL: studio.deliveryUrl,
      },
      runCommand: async (file, args) => {
        calls.push([file, ...args]);
        return `${TOKEN}\n`;
      },
    });
    expect(code).toBe(0);
    expect(calls).toEqual([["npx", "decocms", "auth", "token", `--target=${studio.studioUrl}`]]);
  });

  it("tells no login apart from a decocms CLI that npx could not run", async () => {
    const run = async (runCommand: () => Promise<string>) => {
      const stdout: string[] = [];
      const code = await runCli(["drafts", "list", "--json"], {
        cwd: fixture.root,
        reporter: recorder(),
        stdout: (text) => stdout.push(text),
        env: { DECO_STUDIO_URL: studio.studioUrl, DECO_EDITOR_URL: studio.editorUrl },
        runCommand,
      });
      return { code, error: JSON.parse(stdout[0]!).error };
    };
    const fails = (error: object) =>
      run(() => Promise.reject(Object.assign(new Error("x"), error)));

    for (const stderr of [
      "Not logged in. Run `decocms auth login --target https://studio.test` to authenticate.\n",
      "npm warn exec installing\nSession expired. Run `decocms auth login` to authenticate.\n",
    ]) {
      const { code, error } = await fails({ code: 1, stderr });
      expect([code, error.code]).toEqual([3, "not_logged_in"]);
      expect(error.message).toContain("npx decocms auth login --target=");
    }

    const e404 =
      "npm error code E404\nnpm error 404 Not Found - GET https://registry.test/decocms.tgz - Not found\n";
    for (const [failure, why] of [
      [{ code: 1, stderr: e404 }, "npm error E404"],
      [{ code: 1, stderr: "npm ERR! code ENOTFOUND\nnpm ERR! network\n" }, "npm error ENOTFOUND"],
      [
        {
          code: 1,
          stderr:
            "Could not refresh session: fetch failed. Run `decocms auth login --target https://studio.test` to authenticate.\n",
        },
        "Studio did not refresh the session",
      ],
      [{ code: "ENOENT" }, "npx was not found"],
      [{ code: null, killed: true, stderr: "" }, "it did not end in time"],
      [{ code: 7, stderr: "secret text" }, "exit code 7"],
      [{}, "npx failed"],
    ] as const) {
      const { code, error } = await fails(failure);
      expect([code, error]).toEqual([
        4,
        {
          code: "auth_cli_failed",
          message: `could not run the decocms CLI, so your login could not be read: ${why}; try again in a few minutes, or set DECO_TOKEN`,
        },
      ]);
    }
    const empty = await run(async () => "  \n");
    expect([empty.code, empty.error.code]).toEqual([4, "auth_cli_failed"]);
  });

  it("the command runner rejects with what the command wrote to stderr", async () => {
    const script = 'console.error("npm error code E404"); process.exit(1)';
    await expect(runCommand(process.execPath, ["-e", script])).rejects.toMatchObject({
      code: 1,
      stderr: "npm error code E404\n",
    });
  });
});

describe("deco check --draft and --revision", () => {
  beforeEach(async () => {
    fixture.write(
      "src/a.tsx",
      "export const hero = (props: { title: string; size: string }) => <p>{props.title}</p>;",
    );
    fixture.write(".deco/index.ts", 'import { hero } from "../src/a"; export default { hero };');
    expect((await deco(["schema"])).code).toBe(0);
  }, 60_000);

  it("checks a revision or a draft against the local schema, without touching .deco/blocks", async () => {
    const good = studio.release({ home: hero("Home") });
    const bad = studio.release({ home: { __resolveType: "hero", title: 3, size: "md" } });
    const ok = await deco(["check", `--revision=${good}`, "--json"]);
    expect(ok.code).toBe(0);
    expect(ok.json).toMatchObject({ ok: true, blocks: 1, errors: 0 });
    const failed = await deco(["check", `--revision=${bad}`, "--json"]);
    expect(failed.code).toBe(1);
    expect(failed.json).toMatchObject({ ok: false, exitCode: 1, error: { code: "check_failed" } });
    await studio.save("fix", { home: hero("Fixed") });
    expect((await deco(["check", "--draft=fix"])).code).toBe(0);
    expect(fs.readdirSync(path.join(fixture.root, ".deco/blocks"))).toEqual([]);
    expect((await deco(["check", "--draft=fix", `--revision=${good}`])).code).toBe(64);
    expect((await deco(["check", "--revision=abc"])).code).toBe(64);
  }, 60_000);

  it("with no flag, always checks production, even when .deco/blocks exists", async () => {
    fs.rmSync(path.join(fixture.root, ".deco/blocks"), { recursive: true, force: true });
    studio.release({ home: { __resolveType: "hero", title: 3, size: "md" } });
    const failed = await deco(["check", "--json"]);
    expect(failed.code).toBe(1);
    expect(failed.json).toMatchObject({ ok: false, blocks: 1, error: { code: "check_failed" } });
    studio.release({ home: hero("Home") });
    const ok = await deco(["check", "--json"]);
    expect(ok.code).toBe(0);
    expect(ok.json).toMatchObject({ ok: true, blocks: 1, errors: 0 });
    expect(fs.existsSync(path.join(fixture.root, ".deco/blocks"))).toBe(false);
    // A local folder, edits included, isn't what deco check reads.
    await deco(["pull"]);
    fixture.write(".deco/blocks/home.json", { __resolveType: "hero", title: 4, size: "md" });
    const prod = await deco(["check"]);
    expect(prod.code).toBe(0);
    expect(prod.text).toContain("checking production (revision");
  }, 60_000);
});

describe("the token command on Windows", () => {
  it("runs npx.cmd through a shell, every argument quoted; elsewhere npx as is", () => {
    const args = ["decocms", "auth", "token", "--target=https://studio.test/a b"];
    expect(commandFor("npx", args, "linux")).toEqual({ file: "npx", args, shell: false });
    expect(commandFor("npx", args, "win32")).toEqual({
      file: "npx.cmd",
      args: ['"decocms"', '"auth"', '"token"', '"--target=https://studio.test/a b"'],
      shell: true,
    });
    expect(commandFor("npx", ['a"b', "c\\"], "win32").args).toEqual(['"a\\"b"', '"c\\\\"']);
  });
});

describe("draft layering is spelling-aware, as Studio's", () => {
  it("a set name replaces every spelling of it; a delete hides every spelling", () => {
    const production = {
      "pages%2Fhome": hero("old spelling"),
      "pages/home": hero("Home"),
      "pages%2Fold": hero("Old"),
      keep: hero("K"),
    };
    const out = layer(production, { set: { "pages/home": hero("Draft") }, delete: ["pages/old"] });
    expect(out).toEqual({ keep: hero("K"), "pages/home": hero("Draft") });
    expect(Object.getPrototypeOf(out)).toBeNull();
  });

  it("deco pull --draft writes one file for a name the draft sets in another spelling", async () => {
    studio.release({ "pages%2Fhome": hero("Home"), "pages%2Fold": hero("Old") });
    await studio.save("pdp", { "pages/home": hero("Draft") }, ["pages/old"]);
    expect((await deco(["pull", "--draft=pdp"])).code).toBe(0);
    expect(fs.readdirSync(path.join(fixture.root, ".deco/blocks"))).toEqual([
      blockFileName("pages/home"),
    ]);
    expect(block("pages/home")).toEqual(hero("Draft"));
  });
});

describe("--json", () => {
  it("prints exactly one object on stdout, for success and failure", async () => {
    studio.release({ home: hero("Home") });
    const r = await deco(["pull", "--json"]);
    expect(r.stdoutLines).toHaveLength(1);
    expect(r.json).toMatchObject({ ok: true, draft: null, blocks: 1 });
    const usage = await deco(["push", "--json"]);
    expect(usage.stdoutLines).toHaveLength(1);
    expect(usage.json).toMatchObject({ ok: false, exitCode: 64, error: { code: "usage" } });
  });
});

describe("the backend: the deco Editor's CLI API, for every site", () => {
  const editorRoot = `/editor/api/cli/v1/${ORG}/${SITE}/tools`;
  /** As a person logged in with the Studio CLI. */
  const viaEditor = (argv: string[], env: Record<string, string | undefined> = {}) =>
    deco(argv, { login: true, env });
  const content = () => studio.requests.filter((q) => q.path.includes("/tools/"));
  const notStudio = () =>
    expect(
      studio.requests.filter((q) => !q.path.startsWith("/editor/") && !q.path.startsWith("/cdn/")),
    ).toEqual([]);

  it("finds the site's org on the editor, then calls its tools; Studio is never called, whatever the project's switches", async () => {
    for (const metadata of [
      { siteSlug: SITE },
      { siteSlug: SITE, editorV8: false, blocksV8: false },
    ]) {
      studio.orgs.set(ORG, [{ id: "prj_store", metadata }]);
      studio.requests.length = 0;
      const r = await viaEditor(["drafts", "list"]);
      expect(r.code).toBe(0);
      expect(studio.requests.map((q) => `${q.method} ${q.path}`)).toEqual([
        `GET /editor/api/cli/v1/sites/${SITE}`,
        `POST ${editorRoot}/list_drafts`,
      ]);
      expect(studio.requests[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    }
  });

  it("drafts, push, publish, releases and schema push all go to the deco Editor", async () => {
    studio.release({ home: hero("Home") });
    expect((await viaEditor(["drafts", "new", "pdp"])).code).toBe(0);
    const list = await viaEditor(["drafts", "list", "--json"]);
    // The Editor's extra fields (label, color) pass through untouched.
    expect(list.json.drafts).toMatchObject([{ name: "pdp", via: "cli" }]);
    expect(list.text).toMatch(/^pdp {2}usr_me via cli, /m);
    expect((await viaEditor(["pull", "--draft=pdp"])).code).toBe(0);
    fixture.write(`.deco/blocks/${blockFileName("home")}`, serializeBlock(hero("New")));
    expect((await viaEditor(["push", "--draft=pdp"])).code).toBe(0);
    const published = await viaEditor(["publish", "--draft=pdp", "--json"]);
    expect(published.json).toMatchObject({ ok: true, result: "published" });
    expect((await viaEditor(["releases"])).code).toBe(0);
    expect((await viaEditor(["drafts", "discard", "pdp"])).code).toBe(0);
    fixture.write(".deco/schema.gen.json", '{"blocksMajor":8}');
    expect((await viaEditor(["schema", "push"])).code).toBe(0);
    const paths = content().map((q) => q.path);
    for (const path_ of paths) expect(path_.startsWith(`${editorRoot}/`)).toBe(true);
    for (const tool of [
      "create_draft",
      "list_drafts",
      "get_draft",
      "content_rpc",
      "publish",
      "list_releases",
      "delete_draft",
      "push_schema",
    ]) {
      expect(paths).toContain(`${editorRoot}/${tool}`);
    }
    const rpc = content().find((q) => q.path.endsWith("/content_rpc"))!;
    expect(JSON.parse(rpc.body)).toMatchObject({
      draft: "pdp",
      calls: [{ method: "blocks.apply" }],
    });
    expect(JSON.parse(content().find((q) => q.path.endsWith("/publish"))!.body)).toEqual({
      draft: "pdp",
    });
    for (const q of content()) {
      expect(q.method).toBe("POST");
      expect(q.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(q.headers.origin).toBeUndefined();
    }
    notStudio();
  });

  it("a Studio API key (DECO_TOKEN) is sent to the deco Editor as is", async () => {
    const r = await deco(["drafts", "list"]);
    expect(r.code).toBe(0);
    expect(content().at(-1)!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    fixture.write(".deco/schema.gen.json", '{"blocksMajor":8}');
    expect((await deco(["schema", "push"])).code).toBe(0);
    expect(studio.requests.at(-1)!.path).toBe(`${editorRoot}/push_schema`);
    notStudio();
  });

  it("the org is looked up once per command; DECO_ORG skips the lookup", async () => {
    await viaEditor(["publish", "--draft=nope"]);
    expect(studio.requests.filter((q) => q.path.includes("/cli/v1/sites/"))).toHaveLength(1);
    studio.requests.length = 0;
    expect((await viaEditor(["drafts", "list"], { DECO_ORG: "other" })).code).toBe(1);
    expect(studio.requests.map((q) => `${q.method} ${q.path}`)).toEqual([
      `POST /editor/api/cli/v1/other/${SITE}/tools/list_drafts`,
    ]);
  });

  it("no project with the site, or more than one, is an error that asks for DECO_ORG", async () => {
    studio.orgs.set(ORG, [{ id: "p", metadata: { siteSlug: "another" } }]);
    const none = await viaEditor(["drafts", "list", "--json"]);
    expect(none.code).toBe(1);
    expect(none.json.error.code).toBe("site_not_found");
    expect(none.json.error.message).toContain("set DECO_ORG");
    studio.orgs.set(ORG, [{ id: "p1", metadata: { siteSlug: SITE } }]);
    studio.orgs.set("other", [{ id: "p2", metadata: { siteSlug: SITE } }]);
    const two = await viaEditor(["drafts", "list", "--json"]);
    expect(two.code).toBe(1);
    expect(two.json.error.code).toBe("site_ambiguous");
    expect(two.json.error.message).toContain("acme, other");
    expect(content()).toHaveLength(0);
    expect((await viaEditor(["drafts", "list"], { DECO_ORG: "other" })).code).toBe(0);
    expect(studio.requests.at(-1)!.path).toBe(`/editor/api/cli/v1/other/${SITE}/tools/list_drafts`);
  });

  it("the editor down or refusing the token while placing the site: exit 4 or 3, nothing else is called", async () => {
    studio.inject.set("LOOKUP", [{ status: 0, destroy: true }]);
    expect((await viaEditor(["drafts", "list"])).code).toBe(4);
    studio.inject.set("LOOKUP", [{ status: 502, json: { error: "studio", status: 502 } }]);
    const down = await viaEditor(["drafts", "list", "--json"]);
    expect(down.code).toBe(4);
    expect(down.json.error.message).toContain("deco Editor answered 502");
    studio.inject.set("LOOKUP", [{ status: 401, json: { error: "no", code: "unauthenticated" } }]);
    const denied = await viaEditor(["drafts", "list", "--json"]);
    expect(denied.code).toBe(3);
    expect(denied.json.error.code).toBe("unauthorized");
    expect(content()).toHaveLength(0);
    notStudio();
  });

  it("a save racing a push answers the deco Editor's content_rpc with a conflict: exit 2", async () => {
    studio.release({ home: hero("Home") });
    await studio.save("pdp", {});
    expect((await viaEditor(["pull", "--draft=pdp"])).code).toBe(0);
    fixture.write(`.deco/blocks/${blockFileName("home")}`, serializeBlock(hero("Mine")));
    studio.beforeApply = () => studio.save("pdp", { home: hero("Theirs") });
    const r = await viaEditor(["push", "--draft=pdp"]);
    expect(r.code).toBe(2);
    expect(content().filter((q) => q.path.endsWith("/content_rpc"))).toHaveLength(1);
  });

  it("names the deco Editor in its errors; a failed CDN purge after a publish is a warning", async () => {
    studio.release({});
    await studio.save("pdp", { home: hero("New") });
    studio.inject.set("POST /drafts/pdp/publish", [
      { status: 409, json: { error: "production moved, try again", code: "production_moved" } },
    ]);
    const moved = await viaEditor(["publish", "--draft=pdp"]);
    expect(moved.code).toBe(5);
    expect(moved.text).toContain("deco Editor answered 409: production moved, try again");
    const answer = {
      result: "published",
      revision: "r2",
      previous: studio.latest,
      draftEmptied: true,
      purge: { ok: false, error: "purge timed out" },
    };
    studio.inject.set("POST /drafts/pdp/publish", [{ status: 200, json: answer }]);
    const r = await viaEditor(["publish", "--draft=pdp", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json.purge).toEqual({ ok: false, error: "purge timed out" });
    const warning = r.out.lines.find((l: { level: string }) => l.level === "warn");
    expect(warning?.message).toContain("CDN purge of latest.json failed (purge timed out)");
    expect(warning?.message).toContain("up to 1 h");
    expect(warning?.message).toContain("publishing again retries the purge");
    studio.inject.set("POST /drafts/pdp/publish", [
      { status: 200, json: { ...answer, purge: { ok: true } } },
    ]);
    const clean = await viaEditor(["publish", "--draft=pdp"]);
    expect(clean.text).not.toContain("purge");
  });
});
