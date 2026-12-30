/**
 * Where the remote commands go and who they go as (spec: cli › The deco CLI):
 * the deco Editor at `DECO_EDITOR_URL` (default `https://editor.decocms.com`;
 * the org from `DECO_ORG`, else looked up there, see `backend.ts`) for every
 * content call, `schema push` included, and for `deco telemetry`, and the public CDN for reads. The
 * bearer token is `DECO_TOKEN` (a Studio API key) or else Studio's CLI session
 * (`npx decocms auth token --target=<DECO_STUDIO_URL>`): the blocks CLI has no
 * login of its own, and the login stays Studio's, because the editor takes
 * Studio's tokens and exchanges them for its app token. `DECO_STUDIO_URL` is
 * used for that login and for `deco keys`, the one command that calls Studio (it signs the site's keys).
 */
import { execFile, spawn } from "node:child_process";
import { CliError, EXIT } from "../root.ts";

export const DEFAULT_STUDIO_URL = "https://studio.decocms.com";
export const DEFAULT_DELIVERY_URL = "https://delivery.decocms.com";
export const DEFAULT_EDITOR_URL = "https://editor.decocms.com";

export type Env = Record<string, string | undefined>;

function withoutTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/** Studio's base, `DECO_STUDIO_URL` with no trailing `/`: the `--target` of Studio CLI's login, and `deco keys`. */
export function studioUrl(env: Env): string {
  const value = env.DECO_STUDIO_URL?.trim();
  return withoutTrailingSlash(value ? value : DEFAULT_STUDIO_URL);
}

/** The deco Editor base, `DECO_EDITOR_URL` with no trailing `/`. */
export function editorUrl(env: Env): string {
  const value = env.DECO_EDITOR_URL?.trim();
  return withoutTrailingSlash(value ? value : DEFAULT_EDITOR_URL);
}

/** The site's Studio organization (its slug), `DECO_ORG`; `null` when unset. */
export function orgSlug(env: Env): string | null {
  return env.DECO_ORG?.trim() || null;
}

/**
 * The public CDN base. `DECO_DELIVERY_URL` is for tests only (it may carry a
 * key prefix path); it isn't documented.
 */
export function deliveryUrl(env: Env): string {
  const value = env.DECO_DELIVERY_URL?.trim();
  return withoutTrailingSlash(value ? value : DEFAULT_DELIVERY_URL);
}

/** What `deco login` prints, and what a missing session tells you to run. */
export function loginCommand(env: Env): string {
  return `npx decocms auth login --target=${studioUrl(env)}`;
}

/**
 * Runs a command and resolves with its stdout; rejects when it can't start or
 * exits non-zero, with the error of `execFile` and the command's `stderr`. Tests replace it.
 */
export type CommandRunner = (file: string, args: string[]) => Promise<string>;

export const runCommand: CommandRunner = (file, args) =>
  new Promise((resolve, reject) => {
    const command = commandFor(file, args);
    execFile(
      command.file,
      command.args,
      {
        encoding: "utf8",
        timeout: 120_000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        shell: command.shell,
      },
      (error, stdout, stderr) =>
        error ? reject(Object.assign(error, { stderr })) : resolve(stdout),
    );
  });

/** A finished command: what it wrote, and its exit code (`null`: it did not start, or was stopped). */
export interface CommandResult {
  code: number | null;
  output: string;
  stdout: string;
}

/**
 * Runs a command with `input` on its stdin, the only place for a secret: arguments and the environment can be read by
 * other processes. `env` is its whole environment. Never rejects. Tests replace it.
 */
export type InputRunner = (
  file: string,
  args: string[],
  options: { cwd: string; input: string; env: Env },
) => Promise<CommandResult>;

export const runWithInput: InputRunner = (file, args, options) =>
  new Promise((resolve) => {
    const command = commandFor(file, args);
    const child = spawn(command.file, command.args, {
      cwd: options.cwd,
      env: options.env,
      shell: command.shell,
      timeout: 120_000,
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      stdout += text;
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr += text;
    });
    child.on("error", (error) => resolve({ code: null, output: error.message, stdout: "" }));
    child.on("close", (code) => resolve({ code, output: `${stderr}\n${stdout}`, stdout }));
    // A command that ends before it reads its input: its exit code says what happened.
    child.stdin.on("error", () => {});
    child.stdin.end(options.input);
  });

/**
 * How to start `file` on this platform. On Windows `npx` is `npx.cmd`, a
 * batch file, which only runs through a shell: there each argument is quoted
 * (MSVC rules), so a `--target` URL reaches it whole.
 */
export function commandFor(
  file: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[]; shell: boolean } {
  if (platform !== "win32") return { file, args, shell: false };
  return { file: file === "npx" ? "npx.cmd" : file, args: args.map(quoteWindowsArg), shell: true };
}

function quoteWindowsArg(arg: string): string {
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

/**
 * The bearer token: `DECO_TOKEN` when set, else the trimmed stdout of
 * `npx decocms auth token --target=<DECO_STUDIO_URL>`, which refreshes and
 * saves the Studio CLI session. No session is exit 3; an `npx` that could not
 * run that CLI says nothing about the login, and is exit 4.
 */
export async function resolveToken(env: Env, run: CommandRunner = runCommand): Promise<string> {
  const fromEnv = env.DECO_TOKEN?.trim();
  if (fromEnv) return checkToken(fromEnv, "DECO_TOKEN");
  const target = studioUrl(env);
  let out: string;
  try {
    out = await run("npx", ["decocms", "auth", "token", `--target=${target}`]);
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "");
    // Studio didn't answer the refresh: the session is kept, and a retry can work.
    // This text names the login command too, so it goes first.
    if (/could not refresh session/i.test(stderr)) {
      throw authCliFailed("Studio did not refresh the session");
    }
    // The decocms CLI's own words for no session, or one that ended: each names its login command.
    if (/not logged in|auth login/i.test(stderr)) throw notLoggedIn(env);
    throw authCliFailed(whyNpxFailed(error));
  }
  const token = out.trim();
  if (!token) throw authCliFailed("it wrote nothing");
  return checkToken(token, "npx decocms auth token");
}

/** A token that can't be a header is refused here: `fetch` would quote it, whole, in its error. */
function checkToken(token: string, from: string): string {
  if (/^[\x21-\x7e]+$/.test(token)) return token;
  throw new CliError(
    `the token from ${from} isn't valid: it has spaces, line breaks or other characters`,
    {
      exitCode: EXIT.auth,
      code: "invalid_token",
    },
  );
}

/** npm's error code, or what else is known; no other text of the command is repeated. */
function whyNpxFailed(error: unknown): string {
  const { code, killed, stderr } = error as { code?: unknown; killed?: boolean; stderr?: unknown };
  // npm before 10 writes "npm ERR!".
  const npm = /^npm (?:error|ERR!) code ([A-Z][A-Z0-9_]*)\s*$/m.exec(String(stderr ?? ""))?.[1];
  if (npm) return `npm error ${npm}`;
  if (killed) return "it did not end in time";
  if (code === "ENOENT") return "npx was not found";
  return typeof code === "number" ? `exit code ${code}` : "npx failed";
}

function authCliFailed(why: string): CliError {
  return new CliError(
    `could not run the decocms CLI, so your login could not be read: ${why}; try again in a few minutes, or set DECO_TOKEN`,
    { exitCode: EXIT.network, code: "auth_cli_failed" },
  );
}

function notLoggedIn(env: Env): CliError {
  return new CliError(`not logged in to ${studioUrl(env)}; run: ${loginCommand(env)}`, {
    exitCode: EXIT.auth,
    code: "not_logged_in",
  });
}
