/**
 * `deco keys`: the site's two keys, signed by Studio, the one service this command calls (`POST` and `GET
 * <studio>/api/cms/<site>/…`, with the login of the other commands).
 *
 * Studio gives the private key once and no key can be cancelled yet, so the private key has few ways out of this file:
 * wrangler's stdin, and `showPrivate`, which runs only for a person at a terminal or with `--stdout-private`. It is
 * never in an argument, an environment variable, a file, a message, an error or the `--json` result. Everything that
 * can be checked is checked before the pair exists.
 */
import fs from "node:fs";
import path from "node:path";
import { siteKeyClaims, siteKeyKind } from "../../siteKey.ts";
import { CliError, EXIT, packageVersion, usageError } from "../root.ts";
import { cleanText } from "../table.ts";
import type { Outcome, RemoteContext } from "./commands.ts";
import {
  type CommandResult,
  editorUrl,
  type InputRunner,
  loginCommand,
  resolveToken,
  runWithInput,
  studioUrl,
} from "./env.ts";
import { exitCodeForStatus, networkError } from "./http.ts";
import { dotenvValue, resolveSite, wranglerWorkers } from "./local.ts";

const TIMEOUT_MS = 30_000;
const SECRET = "DECO_PRIVATE_KEY";
const SAVE_ATTEMPTS = 3;
const WORKER_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$/;

export interface KeysCreateOptions {
  /** Save in this Worker; `true`: the one of the wrangler file; `null`: don't use wrangler. */
  wrangler: string | true | null;
  stdoutPrivate: boolean;
  json: boolean;
  /** `--new`: create a pair although there is one. */
  another: boolean;
  /** Asks the person at the terminal; absent when there is none. */
  confirm?: (question: string) => Promise<boolean>;
  run?: InputRunner;
  /** Writes the private key for the person, or the pipe, that asked for it. */
  showPrivate: (key: string) => void;
}

interface PublicKey {
  kid: string;
  createdAt: string;
  publicKey: string;
}

// ---------------------------------------------------------------------------
// Studio
// ---------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, any> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The refusals known to come before the pair is created. */
const REFUSED = new Set([
  "key_pairs_disabled",
  "hosted_delivery_unconfigured",
  "analytics_site_unproven",
  "analytics_site_unavailable",
  "site_not_found",
  "feature_not_in_plan",
  "org_blocked",
]);

/** One request to Studio. Only a refusal's `code` is read: no other text of an answer is ever printed. */
async function studio(
  ctx: RemoteContext,
  site: string,
  token: string,
  method: "GET" | "POST",
  path: string,
): Promise<unknown> {
  const what = `deco Studio (${studioUrl(ctx.env)})`;
  const creating = method === "POST";
  const unknown = (did: string) =>
    new CliError(
      `${what} ${did}, so the keys may exist, and nobody has the private one. See deco keys; then run this again, with --new if there is a new pair`,
      { exitCode: EXIT.network, code: "keys_unknown" },
    );
  let status: number;
  let body: unknown = null;
  try {
    const response = await ctx.fetch(
      `${studioUrl(ctx.env)}/api/cms/${encodeURIComponent(site)}/${path}`,
      {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          "user-agent": `deco-cli/${packageVersion()}`,
        },
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
    status = response.status;
    const text = await response.text();
    try {
      body = JSON.parse(text);
    } catch {}
  } catch (error) {
    if (!creating) throw networkError(what, error);
    throw unknown("did not answer");
  }
  if (status === 200) {
    if (creating && !isRecord(body)) throw unknown("sent an answer that can't be read");
    return body;
  }
  const code =
    isRecord(body) && typeof body.code === "string" && /^[a-z_]{1,60}$/.test(body.code)
      ? body.code
      : undefined;
  // A 4xx is a refusal; anything else may have happened after the pair was created.
  if (creating && !(status >= 400 && status < 500) && !REFUSED.has(code ?? ""))
    throw unknown(`answered ${status}`);
  throw refusal(ctx, site, status, code);
}

function refusal(
  ctx: RemoteContext,
  site: string,
  status: number,
  code: string | undefined,
): CliError {
  const hasToken = Boolean(ctx.env.DECO_TOKEN?.trim());
  const say = (message: string, exitCode: number, name = code) =>
    new CliError(message, { exitCode, code: name ?? `http_${status}`, details: { status } });
  if (status === 401)
    return say(
      `deco Studio did not accept ${hasToken ? "DECO_TOKEN" : "your login"}; run: ${loginCommand(ctx.env)}${hasToken ? ", and unset DECO_TOKEN" : ""}`,
      EXIT.auth,
      "unauthorized",
    );
  switch (code) {
    case "key_pairs_disabled":
      return say(
        "deco Studio does not create key pairs yet. There is nothing to change in the site",
        EXIT.failed,
      );
    case "hosted_delivery_unconfigured":
      return say("this deco Studio has no signing key: tell deco support", EXIT.failed);
    case "analytics_site_unproven":
      return say(
        `deco can't confirm which analytics data belongs to ${site}, so it creates no keys. Ask deco support to confirm that ${site} belongs to your organization`,
        EXIT.failed,
      );
    case "analytics_site_unavailable":
      return say(
        `deco Studio could not check who owns the data of ${site}. No key was created. Try again in a few minutes`,
        EXIT.busy,
      );
    case "site_not_found":
      return say(`deco Studio has no site ${site} that you can open`, EXIT.failed);
    case "feature_not_in_plan":
      return say("your organization's plan does not have this", EXIT.auth);
    case "org_blocked":
      return say("your organization is blocked: an owner can see why in deco Studio", EXIT.auth);
  }
  if (status === 403)
    return say(
      `you have no permission to do this on ${site}: only owners and admins of the organization create keys` +
        (hasToken
          ? `. DECO_TOKEN may have less permission than you: unset it to use your login (${loginCommand(ctx.env)})`
          : ""),
      EXIT.auth,
      code ?? "forbidden",
    );
  if (status === 404)
    return say("this deco Studio has no key pairs yet", EXIT.failed, "key_pairs_disabled");
  return say(
    `deco Studio answered ${status}${code ? ` (${code})` : ""}`,
    exitCodeForStatus(status, code),
  );
}

/** The site's pairs, the newest first, and how many older server keys have no public key. */
async function readKeys(
  ctx: RemoteContext,
  site: string,
  token: string,
): Promise<{ keys: PublicKey[]; serverOnly: number }> {
  const body = await studio(ctx, site, token, "GET", "site-tokens");
  if (!isRecord(body) || !Array.isArray(body.tokens))
    throw new CliError("deco Studio's answer was not a list of keys", { code: "bad_answer" });
  const rows = body.tokens.filter(isRecord).sort((a, b) => Number(b.iat) - Number(a.iat));
  // A key that is not surely public is not printed.
  const pairs = rows.filter((row) => siteKeyKind(row.publicKey) === "public");
  return {
    keys: pairs.map((row) => ({
      kid: String(row.kid),
      createdAt: isoTime(row.iat),
      publicKey: row.publicKey,
    })),
    serverOnly: rows.length - pairs.length,
  };
}

function isoTime(seconds: unknown): string {
  const date = new Date(Number(seconds) * 1000);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

// ---------------------------------------------------------------------------
// wrangler
// ---------------------------------------------------------------------------

/** What wrangler said, for an error: only before there is a key. */
function wranglerSaid(result: CommandResult): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: wrangler's colours
  const text = cleanText(result.output.replace(/\u001b\[[\d;]*m/g, ""))
    .replace(/🪵.*$/u, "")
    .trim();
  return text.length > 400 ? `${text.slice(0, 400)}…` : text || `exit code ${result.code}`;
}

const CLOUDFLARE_ERRORS: Record<string, string> = {
  "10000": "Cloudflare did not accept wrangler's login",
  "10007": "Cloudflare has no such Worker",
  "10215": "the Worker's newest version isn't deployed",
};

/** Why saving failed, in our words: wrangler had the key, so none of its text is repeated, only an error number. */
function whyNotSaved(result: CommandResult): string {
  if (result.code === null) return "wrangler did not start, or did not end in time";
  const number = /\[code: (\d{3,6})\]/.exec(result.output)?.[1];
  if (!number) return `wrangler ended with exit code ${result.code}`;
  const known = CLOUDFLARE_ERRORS[number];
  return `Cloudflare's error ${number}${known ? `, ${known}` : ""}`;
}

/** The Worker that gets the secret, and how wrangler must be called so that it goes to that Worker's account. */
interface Target {
  worker: string;
  /** For every call: the wrangler file that was read here, so that wrangler reads no other. */
  args: string[];
  /** `CLOUDFLARE_ENV`: the section of the file whose account it is. */
  env: string | undefined;
}

/**
 * Which Worker: the one asked for, or the wrangler file's when it can be only one. With environments, or
 * `CLOUDFLARE_ENV`, there are more, and the key must not go to a wrong one: it asks.
 */
function chooseWorker(ctx: RemoteContext, asked: string | true): Target {
  const config = wranglerWorkers(ctx.paths);
  const workers = config?.workers ?? [];
  if (asked === true) {
    const names = [...new Set(workers.flatMap((w) => w.name ?? []))];
    const chosen = cloudflareEnv(ctx);
    if (workers.length > 1 || chosen)
      throw usageError(
        `${workers.length > 1 ? "the wrangler file has more than one environment" : `CLOUDFLARE_ENV is ${chosen}`}, so say which Worker gets the key: --wrangler=<worker>. ` +
          `${names.length > 0 ? `The file's Workers: ${names.join(", ")}. ` : ""}No key was created`,
      );
    if (names.length === 0)
      throw usageError(
        `no Worker name in ${ctx.paths.root}'s wrangler file: use --wrangler=<worker>`,
      );
  }
  const worker = asked === true ? workers[0]!.name! : asked;
  if (!WORKER_RE.test(worker)) throw usageError(`"${worker}" isn't a Worker's name`);
  // A name the file doesn't have could be in any of its accounts.
  const named = workers.filter((w) => w.name === worker);
  const places = named.length > 0 ? named : workers;
  if (new Set(places.map((w) => w.account)).size > 1)
    throw usageError(
      `the wrangler file has more than one account_id, and it doesn't say which one has the Worker ${worker}. Give each environment its own name there, and use one of those names. No key was created`,
    );
  const env = places[0]?.env ?? undefined;
  return {
    worker,
    args: [
      "--name",
      worker,
      ...(config ? ["--config", config.file] : []),
      // The top level, whatever CLOUDFLARE_ENV a .env file has. A section is chosen with the variable, because --env
      // would also change the name.
      ...(env === undefined ? ["--env="] : []),
    ],
    env,
  };
}

/** `CLOUDFLARE_ENV` as wrangler finds it: the environment, else its `.env` files. */
function cloudflareEnv(ctx: RemoteContext): string | undefined {
  let value: string | undefined;
  for (const file of [".env", ".env.local"])
    try {
      const text = fs.readFileSync(path.join(ctx.paths.root, file), "utf8");
      value = dotenvValue(text, "CLOUDFLARE_ENV") ?? value;
    } catch {}
  return ctx.env.CLOUDFLARE_ENV || value || undefined;
}

function wranglerFor(ctx: RemoteContext, target: Target, run: InputRunner = runWithInput) {
  return (args: string[], input = "") =>
    // From the site's folder, for its own wrangler. Never one that npx downloads now: it would get the key.
    run("npx", ["--no-install", "wrangler", ...args, ...target.args], {
      cwd: ctx.paths.root,
      input,
      env: {
        ...ctx.env,
        DECO_TOKEN: undefined,
        CLOUDFLARE_ENV: target.env,
        // Its answers are read, so they must be printed.
        WRANGLER_LOG: "log",
        // wrangler keeps a log file: never with the body of a request.
        WRANGLER_LOG_SANITIZE: "true",
        WRANGLER_WRITE_LOGS: "false",
      },
    });
}

const parsed = (result: CommandResult): any => {
  if (result.code !== 0) return null;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
};

/**
 * Whether wrangler can save the secret, before there is one: it runs, is logged in, sees the Worker (`secret put`
 * creates one that does not exist, without asking), and the Worker's newest version is deployed (Cloudflare refuses a
 * secret otherwise). Says whether the Worker has the secret already.
 */
async function checkWrangler(
  wrangler: ReturnType<typeof wranglerFor>,
  worker: string,
  reporter: RemoteContext["reporter"],
): Promise<boolean> {
  const list = await wrangler(["secret", "list"]);
  // npx's words when it would have to download it, and its own absence.
  if (list.code === null || /npx canceled|not found: wrangler/i.test(list.output))
    throw new CliError(
      `wrangler isn't installed in the site, so no key was created. Install it (npm install --save-dev wrangler, or your package manager's command), then run this again. npx: ${wranglerSaid(list)}`,
      { code: "wrangler_missing" },
    );
  if (list.code !== 0)
    throw new CliError(
      `wrangler can't read the secrets of the Worker ${worker}, so no key was created. Check that wrangler is logged in (npx wrangler login, or CLOUDFLARE_API_TOKEN) and that the Worker exists (deploy it once), or name another with --wrangler=<worker>. wrangler: ${wranglerSaid(list)}`,
      { code: "wrangler_failed" },
    );
  const secrets = parsed(list);
  // Not "it has no secret": there may be one, and saving would replace it.
  if (!Array.isArray(secrets) || !secrets.every((s) => typeof s?.name === "string"))
    throw new CliError(
      `wrangler's list of the secrets of the Worker ${worker} can't be read, so no key was created. Update wrangler, then run this again`,
      { code: "wrangler_failed" },
    );
  const [status, versions] = (
    await Promise.all([
      wrangler(["deployments", "status", "--json"]),
      wrangler(["versions", "list", "--json"]),
    ])
  ).map(parsed);
  if (Array.isArray(status?.versions) && Array.isArray(versions) && versions.length > 0) {
    const newest = versions.reduce((a, b) => (Number(b?.number) > Number(a?.number) ? b : a));
    const live = status.versions.find((v: any) => v?.version_id === newest?.id);
    if (newest?.id && live?.percentage !== 100)
      throw new CliError(
        `the newest version of the Worker ${worker} isn't fully deployed (a preview build, for example), and Cloudflare refuses a new secret then. No key was created. Deploy the Worker, then run this again`,
        { code: "worker_not_deployed" },
      );
  } else
    reporter.warn(
      `could not check that the newest version of the Worker ${worker} is deployed; if it isn't, saving the key will fail`,
    );
  return secrets.some((s) => s.name === SECRET);
}

// ---------------------------------------------------------------------------
// The commands
// ---------------------------------------------------------------------------

export async function keysList(ctx: RemoteContext): Promise<Outcome> {
  const { site } = resolveSite(ctx.paths, ctx.env);
  const token = await resolveToken(ctx.env, ctx.runCommand);
  const { keys, serverOnly } = await readKeys(ctx, site, token);
  const { reporter } = ctx;
  if (keys.length === 0)
    reporter.info(`${site} has no key pair. An owner or admin creates it: ${CREATE}`);
  for (const key of keys)
    reporter.info(`${key.createdAt.slice(0, 16).replace("T", " ")} UTC  ${key.publicKey}`);
  if (serverOnly > 0)
    reporter.info(
      `${serverOnly} older server key${serverOnly === 1 ? "" : "s"} with no public key`,
    );
  return { exitCode: EXIT.ok, result: { site, keys, serverOnly } };
}

const CREATE = "deco keys create --wrangler";

export async function keysCreate(ctx: RemoteContext, options: KeysCreateOptions): Promise<Outcome> {
  const { reporter } = ctx;
  const { confirm } = options;
  if (options.stdoutPrivate && (options.wrangler !== null || options.json))
    throw usageError("--stdout-private can't be combined with --wrangler or --json");
  if (options.wrangler === null && !options.stdoutPrivate && !confirm)
    throw usageError(
      "no person is at this terminal, so the private key would stay in a log. No key was created. " +
        "Use --wrangler to save it as a Worker's secret, or --stdout-private to pipe it on purpose",
    );
  const { site } = resolveSite(ctx.paths, ctx.env);
  const target = options.wrangler === null ? null : chooseWorker(ctx, options.wrangler);
  const token = await resolveToken(ctx.env, ctx.runCommand);
  const existing = await readKeys(ctx, site, token);
  if (existing.keys.length > 0 && !options.another)
    throw new CliError(
      `${site} has a key pair already, from ${existing.keys[0]!.createdAt.slice(0, 10)} (deco keys shows its public key). ` +
        "If its private key is lost, --new creates another pair; the old one keeps working, because a key can't be cancelled yet",
      { code: "keys_exist" },
    );
  const wrangler = target && wranglerFor(ctx, target, options.run);
  if (wrangler && (await checkWrangler(wrangler, target.worker, reporter)) && !options.another)
    throw new CliError(
      `the Worker ${target.worker} has the secret ${SECRET} already. No key was created. --new creates a pair and replaces it`,
      { code: "secret_exists" },
    );

  const answer = await studio(ctx, site, token, "POST", "key-pairs");
  const pair = isRecord(answer) ? answer : {};
  const isPair =
    typeof pair.privateKey === "string" &&
    siteKeyKind(pair.privateKey) === "private" &&
    siteKeyClaims(pair.privateKey)?.site === site &&
    siteKeyKind(pair.publicKey) === "public";
  // Never the wrong way round: one is a secret and the other goes in the page.
  if (!isPair)
    throw new CliError(
      "deco Studio's answer was not the site's two keys, so nothing was saved or shown. A pair may exist (see deco keys). Tell deco support",
      { code: "bad_answer" },
    );
  const privateKey: string = pair.privateKey;
  const publicKey: string = pair.publicKey;
  const createdAt = isoTime(siteKeyClaims(publicKey)?.iat);
  const result = { site, publicKey, createdAt };

  if (wrangler) {
    const { worker } = target;
    let saved: CommandResult | null = null;
    for (let i = 0; i < SAVE_ATTEMPTS && saved?.code !== 0; i++)
      saved = await wrangler(["secret", "put", SECRET], privateKey);
    if (saved?.code !== 0) {
      reporter.error(
        `the keys were created, but wrangler could not save the private one in the Worker ${worker} (${SAVE_ATTEMPTS} attempts): ${whyNotSaved(saved!)}`,
      );
      const shown =
        confirm !== undefined &&
        (await confirm("Show the private key here, once, so that you can save it yourself?"));
      if (!shown)
        throw new CliError(
          `${confirm ? "the private key was discarded" : "the private key was not shown and is discarded"}: correct wrangler's problem, then run ${CREATE} --new. The unused pair does no harm`,
          { code: "secret_not_saved", details: { publicKey } },
        );
      show(ctx, options, privateKey);
    } else reporter.info(`saved the private key as the secret ${SECRET} of the Worker ${worker}`);
    nextSteps(ctx, site, publicKey);
    return {
      exitCode: EXIT.ok,
      result: { ...result, worker: saved?.code === 0 ? worker : null, secret: SECRET },
    };
  }
  if (options.stdoutPrivate) options.showPrivate(privateKey);
  else show(ctx, options, privateKey);
  nextSteps(ctx, site, publicKey);
  return { exitCode: EXIT.ok, result };
}

function show(ctx: RemoteContext, options: KeysCreateOptions, privateKey: string): void {
  ctx.reporter.info(
    `The private key, shown only now. Save it as the secret ${SECRET} of the site's server, never in the code, in git or in a chat:\n`,
  );
  options.showPrivate(privateKey);
}

function nextSteps(ctx: RemoteContext, site: string, publicKey: string): void {
  ctx.reporter.info(`
The public key (it may appear in the page):

${publicKey}

Next:
1. On the server, pass the secret (on Workers, env of cloudflare:workers):
     createCMS({ blocks, site: "${site}", privateKey: env.${SECRET} })
   In the browser, from @decocms/blocks/analytics/client:
     createAnalytics({ publicKey: "<the public key above>" })
2. Allow the site's hosts, or its browser data is refused: open ${site} in ${editorUrl(ctx.env)}, Settings, Site data.`);
}
