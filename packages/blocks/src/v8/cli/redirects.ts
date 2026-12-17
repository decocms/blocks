/**
 * `deco redirects sync [--write] [--site=<site>] [--env=<name>]`: writes the
 * site's published `Redirects` block to the KV its TanStack worker reads
 * (`@decocms/tanstack/redirects-kv`), with nothing to set by hand:
 *
 * - site: `--site`, else `DECO_SITE` as every remote command finds it;
 * - KV namespace: `--namespace-id`, else `CF_KV_NAMESPACE_ID` (the namespace
 *   the deco builder's control-plane assigned to the site, which wins over
 *   the repo's at deploy), else the `DECO_KV` binding's `id` in
 *   wrangler.jsonc, wrangler.json or wrangler.toml (the `env.<name>`
 *   section's with `--env`);
 * - account: `CLOUDFLARE_ACCOUNT_ID` (or the builder's `CF_ACCOUNT_ID`), else
 *   the config's `account_id`, else `wrangler whoami` (one account only);
 * - auth: `CLOUDFLARE_API_TOKEN` (or the builder's `CF_API_TOKEN`), else
 *   `wrangler auth token` (the `wrangler login` session).
 *
 * Without `--write` it reads everything and prints the plan, writing nothing.
 * The sync itself lives in `@decocms/tanstack` (KV redirects are a TanStack
 * feature), loaded from the site's own dependencies.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Reporter } from "./log.ts";
import type { CommandRunner, Env } from "./remote/env.ts";
import { deliveryUrl } from "./remote/env.ts";
import { stripJsonc } from "./remote/local.ts";
import { CliError, EXIT, usageError } from "./root.ts";

/** The binding the TanStack worker reads redirects from. */
export const KV_BINDING = "DECO_KV";
const CONFIG_FILES = ["wrangler.jsonc", "wrangler.json", "wrangler.toml"] as const;

export interface KvTarget {
  namespaceId: string;
  /** `account_id` of the config, when it sets one. */
  accountId?: string;
  /** Where the binding was found, for messages. */
  from: string;
}

interface WranglerConfig {
  account_id?: unknown;
  kv_namespaces?: unknown;
  env?: Record<string, WranglerConfig | undefined>;
}

function invalid(message: string): CliError {
  return new CliError(message, { code: "invalid_config" });
}

/** A `[[kv_namespaces]]`-style list's `DECO_KV` id, or `undefined`. */
function bindingId(list: unknown): string | undefined {
  if (!Array.isArray(list)) return undefined;
  const entry = list.find(
    (e) =>
      typeof e === "object" && e !== null && (e as { binding?: unknown }).binding === KV_BINDING,
  ) as { id?: unknown } | undefined;
  return typeof entry?.id === "string" && entry.id ? entry.id : undefined;
}

const TOML_STRING = `(?:"((?:[^"\\\\]|\\\\.)*)"|'([^']*)')`;

/** The subset of a wrangler.toml this needs: `account_id` and `kv_namespaces`, top level and per `env`. */
export function parseWranglerToml(text: string): WranglerConfig {
  const config: WranglerConfig = {};
  const sectionFor = (envName: string | null): WranglerConfig => {
    if (envName === null) return config;
    config.env ??= {};
    config.env[envName] ??= {};
    return config.env[envName];
  };
  const pushKv = (envName: string | null, entry: Record<string, string>) => {
    const section = sectionFor(envName);
    const list = Array.isArray(section.kv_namespaces) ? section.kv_namespaces : [];
    list.push(entry);
    section.kv_namespaces = list;
  };
  const inlineTable = (body: string): Record<string, string> => {
    const entry: Record<string, string> = {};
    const re = new RegExp(`([A-Za-z_]+)\\s*=\\s*${TOML_STRING}`, "g");
    for (const m of body.matchAll(re)) entry[m[1]!] = (m[2] ?? m[3])!;
    return entry;
  };
  let table: string | null = null;
  let current: Record<string, string> | null = null;
  for (const line of text.split(/\r?\n/)) {
    const arrayHeader = /^\s*\[\[\s*([^\]]+?)\s*\]\]\s*(?:#.*)?$/.exec(line);
    if (arrayHeader) {
      table = arrayHeader[1]!;
      current = null;
      const kv = /^(?:env\.([A-Za-z0-9_-]+)\.)?kv_namespaces$/.exec(table);
      if (kv) {
        current = {};
        pushKv(kv[1] ?? null, current);
      }
      continue;
    }
    const header = /^\s*\[\s*([^\]]+?)\s*\]\s*(?:#.*)?$/.exec(line);
    if (header) {
      table = header[1]!;
      current = null;
      continue;
    }
    const pair = new RegExp(`^\\s*([A-Za-z_]+)\\s*=\\s*${TOML_STRING}`).exec(line);
    if (current && pair) {
      current[pair[1]!] = (pair[2] ?? pair[3])!;
      continue;
    }
    const envTable = table === null ? null : /^env\.([A-Za-z0-9_-]+)$/.exec(table);
    if (pair && pair[1] === "account_id" && (table === null || envTable)) {
      sectionFor(envTable ? envTable[1]! : null).account_id = pair[2] ?? pair[3];
      continue;
    }
    const inline = /^\s*kv_namespaces\s*=\s*\[(.*)\]\s*(?:#.*)?$/.exec(line);
    if (inline && (table === null || envTable)) {
      for (const m of inline[1]!.matchAll(/\{([^}]*)\}/g)) {
        pushKv(envTable ? envTable[1]! : null, inlineTable(m[1]!));
      }
    }
  }
  return config;
}

/** The site's wrangler config, parsed, and its file name; `null` when there is none. */
export function readWranglerConfig(root: string): { config: WranglerConfig; file: string } | null {
  for (const file of CONFIG_FILES) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(root, file), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw invalid(`${file}: ${(error as Error).message}`);
    }
    if (file === "wrangler.toml") return { config: parseWranglerToml(text), file };
    try {
      return {
        config: JSON.parse(file === "wrangler.jsonc" ? stripJsonc(text) : text) as WranglerConfig,
        file,
      };
    } catch (error) {
      throw invalid(`${file}: invalid JSON: ${(error as Error).message}`);
    }
  }
  return null;
}

/**
 * The `DECO_KV` namespace id (and `account_id`) from the site's wrangler
 * config: the `env.<envName>` section's when given (wrangler doesn't inherit
 * bindings into an environment), else the top level's. Missing: a usage error
 * that says where it looked.
 */
export function findKvTarget(root: string, envName?: string): KvTarget {
  const found = readWranglerConfig(root);
  if (!found) {
    throw usageError(
      `no wrangler config in ${root} (looked for ${CONFIG_FILES.join(", ")}): ` +
        `deco redirects sync reads the ${KV_BINDING} binding from it`,
    );
  }
  const { config, file } = found;
  const section = envName === undefined ? config : config.env?.[envName];
  if (envName !== undefined && !section) {
    throw usageError(`${file} has no env "${envName}"`);
  }
  const where = envName === undefined ? file : `${file} (env.${envName})`;
  const namespaceId = bindingId(section?.kv_namespaces);
  if (!namespaceId) {
    throw usageError(
      `${where} has no kv_namespaces entry with binding "${KV_BINDING}" and an id` +
        (envName === undefined && config.env ? " (pass --env=<name> for an environment's)" : ""),
    );
  }
  const account = section?.account_id ?? config.account_id;
  return {
    namespaceId,
    from: where,
    ...(typeof account === "string" && account ? { accountId: account } : {}),
  };
}

/**
 * The namespace to write: `--namespace-id`, else `CF_KV_NAMESPACE_ID` (the
 * builder's), else the wrangler config's `DECO_KV` (`findKvTarget`). The
 * config's `account_id` is still read when there is one.
 */
export function resolveKvTarget(root: string, env: Env, flag?: string, envName?: string): KvTarget {
  const given = flag?.trim() || env.CF_KV_NAMESPACE_ID?.trim();
  if (!given) {
    try {
      return findKvTarget(root, envName);
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      throw usageError(
        `${error.message}. Pass the namespace with --namespace-id=<id> or CF_KV_NAMESPACE_ID ` +
          `(the id of the namespace the worker binds as ${KV_BINDING})`,
      );
    }
  }
  let accountId: string | undefined;
  try {
    accountId = findKvTarget(root, envName).accountId;
  } catch {
    accountId = undefined;
  }
  const from = flag?.trim() ? "--namespace-id" : "CF_KV_NAMESPACE_ID";
  return { namespaceId: given, from, ...(accountId ? { accountId } : {}) };
}

/** `npx wrangler <args>` in the site's folder. */
function wrangler(run: CommandRunner, root: string, args: string[]): Promise<string> {
  return run("npx", ["wrangler", ...args, "--cwd", root]);
}

/** The account: the environment's, the config's, else the only one `wrangler whoami` lists. */
export async function resolveAccountId(
  target: KvTarget,
  env: Env,
  run: CommandRunner,
  root: string,
): Promise<string> {
  const fromEnv = (env.CLOUDFLARE_ACCOUNT_ID || env.CF_ACCOUNT_ID)?.trim();
  if (fromEnv) return fromEnv;
  if (target.accountId) return target.accountId;
  let accounts: { id?: unknown; name?: unknown }[] = [];
  try {
    const parsed = JSON.parse(await wrangler(run, root, ["whoami", "--json"])) as {
      accounts?: { id?: unknown; name?: unknown }[];
    };
    accounts = Array.isArray(parsed.accounts) ? parsed.accounts : [];
  } catch {
    throw new CliError(
      "no Cloudflare account: set account_id in the wrangler config or CLOUDFLARE_ACCOUNT_ID, " +
        "or log in with npx wrangler login",
      { exitCode: EXIT.auth, code: "not_logged_in" },
    );
  }
  const ids = accounts.map((a) => a.id).filter((id): id is string => typeof id === "string");
  if (ids.length === 1) return ids[0]!;
  throw usageError(
    ids.length === 0
      ? "wrangler whoami lists no account: set account_id in the wrangler config or CLOUDFLARE_ACCOUNT_ID"
      : `wrangler whoami lists ${ids.length} accounts: set account_id in the wrangler config or CLOUDFLARE_ACCOUNT_ID`,
  );
}

/** The API token: `CLOUDFLARE_API_TOKEN`, else the `wrangler login` session's (`wrangler auth token`). */
export async function resolveApiToken(env: Env, run: CommandRunner, root: string): Promise<string> {
  const fromEnv = (env.CLOUDFLARE_API_TOKEN || env.CF_API_TOKEN)?.trim();
  if (fromEnv) return fromEnv;
  let out = "";
  try {
    out = (await wrangler(run, root, ["auth", "token", "--json"])).trim();
  } catch {
    // Not logged in, or an older wrangler: the error below.
  }
  let token: unknown;
  try {
    token = (JSON.parse(out) as { token?: unknown }).token;
  } catch {
    token = /^[A-Za-z0-9._-]{20,}$/.test(out) ? out : undefined;
  }
  if (typeof token === "string" && token) return token;
  throw new CliError(
    "no Cloudflare credentials: run npx wrangler login (wrangler 4.x), or set CLOUDFLARE_API_TOKEN " +
      "(Workers KV Storage: Edit) in CI",
    { exitCode: EXIT.auth, code: "not_logged_in" },
  );
}

/** What `@decocms/tanstack/redirects-kv` exports and this calls. */
interface RedirectsKvModule {
  syncRedirectsToKv(options: {
    site: string;
    kv: unknown;
    origin?: string;
    retain?: number;
    dryRun?: boolean;
    log?: (line: string) => void;
  }): Promise<Record<string, unknown> & { status: string }>;
  kvRestClient(options: { accountId: string; namespaceId: string; apiToken: string }): unknown;
}

const SYNC_MODULE = "@decocms/tanstack/redirects-kv";

/** The sync, from the site's own `@decocms/tanstack`. */
export async function loadSyncModule(root: string): Promise<RedirectsKvModule> {
  let resolved: string;
  try {
    resolved = createRequire(path.join(root, "package.json")).resolve(SYNC_MODULE);
  } catch {
    throw usageError(
      `${SYNC_MODULE} isn't installed in ${root}: KV redirects are for TanStack sites ` +
        "(install a @decocms/tanstack that has it)",
    );
  }
  return (await import(pathToFileURL(resolved).href)) as RedirectsKvModule;
}

export interface RedirectsSyncOptions {
  root: string;
  site: string;
  env: Env;
  write: boolean;
  envName?: string;
  /** `--namespace-id`. */
  namespaceId?: string;
  retain?: number;
  run: CommandRunner;
  reporter: Reporter;
  /** Tests pass the module; otherwise it is the site's `@decocms/tanstack`. */
  module?: RedirectsKvModule;
}

/** Resolves everything, then plans (default) or writes. */
export async function redirectsSync(options: RedirectsSyncOptions) {
  const { root, env, run, reporter } = options;
  const target = resolveKvTarget(root, env, options.namespaceId, options.envName);
  const module = options.module ?? (await loadSyncModule(root));
  const accountId = await resolveAccountId(target, env, run, root);
  const apiToken = await resolveApiToken(env, run, root);
  reporter.info(
    `site ${options.site}; ${KV_BINDING} ${target.namespaceId} (from ${target.from}); account ${accountId}`,
  );
  const result = await module.syncRedirectsToKv({
    site: options.site,
    kv: module.kvRestClient({ accountId, namespaceId: target.namespaceId, apiToken }),
    origin: deliveryUrl(env),
    retain: options.retain,
    dryRun: !options.write,
    log: (line) => reporter.info(line),
  });
  if (!options.write) reporter.info("plan only: run again with --write to write it");
  return {
    site: options.site,
    namespaceId: target.namespaceId,
    accountId,
    write: options.write,
    ...result,
  };
}
