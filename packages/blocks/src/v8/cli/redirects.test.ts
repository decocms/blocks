// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { silentReporter } from "./log";
import {
  findKvTarget,
  loadSyncModule,
  parseWranglerToml,
  redirectsSync,
  resolveAccountId,
  resolveApiToken,
  resolveKvTarget,
} from "./redirects";
import { EXIT } from "./root";
import { runCli } from "./run";

const dirs: string[] = [];
function site(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deco-redirects-"));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, ".deco"));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const JSONC = `{
  // the site
  "name": "store",
  "account_id": "acc-top",
  "kv_namespaces": [
    { "binding": "OTHER", "id": "other" },
    { "binding": "DECO_KV", "id": "kv-prod", }, // trailing comma
  ],
  "env": {
    "staging": {
      "kv_namespaces": [{ "binding": "DECO_KV", "id": "kv-staging" }]
    },
    "nokv": { "vars": {} }
  }
}`;

const TOML = `name = "store"
account_id = "acc-toml"

[[kv_namespaces]]
binding = "DECO_KV"
id = "kv-toml"

[vars]
DECO_SITE = "store"

[env.staging]
account_id = "acc-staging"

[[env.staging.kv_namespaces]]
binding = "DECO_KV"
id = "kv-toml-staging"
`;

describe("findKvTarget", () => {
  it("reads DECO_KV and account_id from wrangler.jsonc, comments and trailing commas included", () => {
    expect(findKvTarget(site({ "wrangler.jsonc": JSONC }))).toEqual({
      namespaceId: "kv-prod",
      accountId: "acc-top",
      from: "wrangler.jsonc",
    });
  });

  it("reads an env section's binding with --env (bindings aren't inherited)", () => {
    expect(findKvTarget(site({ "wrangler.jsonc": JSONC }), "staging")).toEqual({
      namespaceId: "kv-staging",
      accountId: "acc-top",
      from: "wrangler.jsonc (env.staging)",
    });
  });

  it("reads wrangler.toml, top level and env tables", () => {
    const root = site({ "wrangler.toml": TOML });
    expect(findKvTarget(root)).toMatchObject({ namespaceId: "kv-toml", accountId: "acc-toml" });
    expect(findKvTarget(root, "staging")).toMatchObject({
      namespaceId: "kv-toml-staging",
      accountId: "acc-staging",
    });
  });

  it("reads an inline kv_namespaces array in TOML", () => {
    const config = parseWranglerToml(
      `kv_namespaces = [ { binding = "X", id = "x" }, { binding = "DECO_KV", id = "kv-inline" } ]`,
    );
    expect(config.kv_namespaces).toEqual([
      { binding: "X", id: "x" },
      { binding: "DECO_KV", id: "kv-inline" },
    ]);
  });

  it("errors clearly when the binding, the env or the config is missing", () => {
    const root = site({ "wrangler.jsonc": JSONC });
    expect(() => findKvTarget(root, "nokv")).toThrow(
      /env\.nokv.*no kv_namespaces entry with binding "DECO_KV"/,
    );
    expect(() => findKvTarget(root, "prod")).toThrow(/no env "prod"/);
    expect(() => findKvTarget(site({ "wrangler.json": `{"kv_namespaces": []}` }))).toThrow(
      /wrangler\.json has no kv_namespaces entry/,
    );
    expect(() => findKvTarget(site({}))).toThrow(/no wrangler config/);
  });

  it("points at --env when only environments define it", () => {
    const root = site({
      "wrangler.jsonc": `{"env": {"prod": {"kv_namespaces": [{"binding": "DECO_KV", "id": "p"}]}}}`,
    });
    expect(() => findKvTarget(root)).toThrow(/--env=<name>/);
    expect(findKvTarget(root, "prod").namespaceId).toBe("p");
  });
});

describe("resolveKvTarget", () => {
  it("takes --namespace-id, then the builder's CF_KV_NAMESPACE_ID, then the config", () => {
    const root = site({ "wrangler.jsonc": JSONC });
    expect(resolveKvTarget(root, { CF_KV_NAMESPACE_ID: "kv-builder" }, "kv-flag")).toEqual({
      namespaceId: "kv-flag",
      accountId: "acc-top",
      from: "--namespace-id",
    });
    expect(resolveKvTarget(root, { CF_KV_NAMESPACE_ID: "kv-builder" })).toMatchObject({
      namespaceId: "kv-builder",
      from: "CF_KV_NAMESPACE_ID",
    });
    expect(resolveKvTarget(root, {}).namespaceId).toBe("kv-prod");
    expect(resolveKvTarget(site({}), { CF_KV_NAMESPACE_ID: "kv-only" }).namespaceId).toBe(
      "kv-only",
    );
  });

  it("says which flag or env to pass when the config has no DECO_KV", () => {
    expect(() => resolveKvTarget(site({ "wrangler.json": "{}" }), {})).toThrow(
      /no kv_namespaces entry.*--namespace-id=<id> or CF_KV_NAMESPACE_ID/,
    );
  });
});

describe("resolveAccountId", () => {
  const target = { namespaceId: "kv", from: "wrangler.jsonc" };
  it("takes CLOUDFLARE_ACCOUNT_ID, then the config, then wrangler whoami's only account", async () => {
    const run = vi.fn(async () => JSON.stringify({ accounts: [{ id: "acc-whoami" }] }));
    expect(await resolveAccountId(target, { CLOUDFLARE_ACCOUNT_ID: "acc-env" }, run, "/s")).toBe(
      "acc-env",
    );
    expect(await resolveAccountId({ ...target, accountId: "acc-cfg" }, {}, run, "/s")).toBe(
      "acc-cfg",
    );
    expect(run).not.toHaveBeenCalled();
    expect(await resolveAccountId(target, {}, run, "/s")).toBe("acc-whoami");
    expect(run).toHaveBeenCalledWith("npx", ["wrangler", "whoami", "--json", "--cwd", "/s"]);
  });

  it("asks for account_id when whoami lists several, and to log in when it fails", async () => {
    const several = async () => JSON.stringify({ accounts: [{ id: "a" }, { id: "b" }] });
    await expect(resolveAccountId(target, {}, several, "/s")).rejects.toThrow(/2 accounts/);
    const failing = async () => {
      throw new Error("not authenticated");
    };
    await expect(resolveAccountId(target, {}, failing, "/s")).rejects.toMatchObject({
      exitCode: EXIT.auth,
    });
  });
});

describe("resolveApiToken", () => {
  it("takes CLOUDFLARE_API_TOKEN, else the wrangler login session", async () => {
    const run = vi.fn(async () => JSON.stringify({ type: "oauth", token: "oauth-token-123" }));
    expect(await resolveApiToken({ CLOUDFLARE_API_TOKEN: "ci-token" }, run, "/s")).toBe("ci-token");
    expect(await resolveApiToken({ CF_API_TOKEN: "builder-token" }, run, "/s")).toBe(
      "builder-token",
    );
    expect(run).not.toHaveBeenCalled();
    expect(await resolveApiToken({}, run, "/s")).toBe("oauth-token-123");
    expect(run).toHaveBeenCalledWith("npx", ["wrangler", "auth", "token", "--json", "--cwd", "/s"]);
  });

  it("says how to log in when there is no session", async () => {
    const failing = async () => {
      throw new Error("not logged in");
    };
    await expect(resolveApiToken({}, failing, "/s")).rejects.toMatchObject({
      exitCode: EXIT.auth,
      message: expect.stringMatching(/npx wrangler login/),
    });
  });
});

describe("redirectsSync", () => {
  function fakeModule() {
    const calls: Record<string, unknown>[] = [];
    return {
      calls,
      module: {
        kvRestClient: (o: Record<string, string>) => ({ client: o }),
        syncRedirectsToKv: async (o: Record<string, unknown>) => {
          calls.push(o);
          return { status: o.dryRun ? "dry-run" : "written", written: 0, deleted: 0 };
        },
      },
    };
  }

  it("plans by default and writes only with --write, with everything found in the site's config", async () => {
    const root = site({ "wrangler.jsonc": JSONC });
    const { calls, module } = fakeModule();
    const run = async () => JSON.stringify({ token: "oauth" });
    const base = { root, site: "store", env: {}, run, reporter: silentReporter, module };
    const plan = await redirectsSync({ ...base, write: false });
    expect(plan).toMatchObject({ status: "dry-run", namespaceId: "kv-prod", accountId: "acc-top" });
    expect(calls[0]).toMatchObject({
      site: "store",
      dryRun: true,
      kv: { client: { accountId: "acc-top", namespaceId: "kv-prod", apiToken: "oauth" } },
      origin: "https://delivery.decocms.com",
    });
    await redirectsSync({ ...base, write: true, retain: 3 });
    expect(calls[1]).toMatchObject({ dryRun: false, retain: 3 });
  });

  it("explains that the sync comes from @decocms/tanstack when the site doesn't have it", async () => {
    const root = site({ "package.json": "{}" });
    await expect(loadSyncModule(root)).rejects.toThrow(
      /@decocms\/tanstack\/redirects-kv isn't installed/,
    );
  });
});

describe("deco redirects", () => {
  it("needs the sync subcommand", async () => {
    const root = site({ "wrangler.jsonc": JSONC });
    expect(await runCli(["redirects", "--root", root], { reporter: silentReporter })).toBe(
      EXIT.usage,
    );
    expect(await runCli(["redirects", "push", "--root", root], { reporter: silentReporter })).toBe(
      EXIT.usage,
    );
  });

  it("rejects a --retain that isn't a positive whole number", async () => {
    const root = site({ "wrangler.jsonc": JSONC });
    const code = await runCli(["redirects", "sync", "--site=store", "--retain=0", "--root", root], {
      reporter: silentReporter,
    });
    expect(code).toBe(EXIT.usage);
  });
});
