/**
 * The `deco` command line (spec: cli). Parses flags, runs one command and
 * returns its exit code (spec: cli › Exit codes): 0 ok, 1 check failed (or
 * any other failure), 2 conflict, 3 auth, 4 network, 5 busy (run again), 64
 * usage. Every command takes `--json`: stdout then carries exactly one JSON
 * object, and what a person reads goes to stderr.
 */
import path from "node:path";
import { createInterface } from "node:readline";
import { readSchemaFile, reportCheck } from "./check/index.ts";
import { content, readSavedBlocks, savedBlocksFromMap, writeContent } from "./content.ts";
import { consoleReporter, type Reporter, withColor } from "./log.ts";
import {
  diff,
  drafts,
  login,
  type Outcome,
  publish,
  pull,
  push,
  type RemoteContext,
  releases,
  remoteBlocks,
  schemaPush,
} from "./remote/commands.ts";
import type { CommandRunner, Env, InputRunner } from "./remote/env.ts";
import type { Fetch } from "./remote/http.ts";
import { keysCreate, keysList } from "./remote/keys.ts";
import { checkDraftName, findSite, requireDraftName } from "./remote/local.ts";
import { telemetry } from "./remote/telemetry.ts";
import { CliError, decoPaths, EXIT, findDecoRoot, packageVersion, usageError } from "./root.ts";
import { reportSchema, schema, writeSchema } from "./schema/index.ts";
import { installSkills } from "./skills.ts";
import { watchFiles, watchTree } from "./watch.ts";

/** `optional`: `--name` alone, or `--name=value`. */
type FlagKind = "string" | "boolean" | "optional";

interface CommandSpec {
  usage: string;
  flags: Record<string, FlagKind>;
  /** How many positional arguments it takes, at most. */
  positionals?: number;
}

const DRAFT = { draft: "string" } as const;

const COMMANDS: Record<string, CommandSpec> = {
  login: { usage: "deco login", flags: {} },
  pull: {
    usage: "deco pull     [--draft=<name>] [--force]",
    flags: { ...DRAFT, force: "boolean" },
  },
  diff: { usage: "deco diff     [--draft=<name>]", flags: { ...DRAFT } },
  push: {
    usage: "deco push     --draft=<name> [--ours | --theirs] [--prune]",
    flags: { ...DRAFT, ours: "boolean", theirs: "boolean", prune: "boolean" },
  },
  publish: {
    usage: "deco publish  --draft=<name> [--message=<text>]",
    flags: { ...DRAFT, message: "string" },
  },
  drafts: {
    usage:
      "deco drafts   list | new <name> [--preview=<url>] | discard <name> | url <name>\n  deco drafts preview <name> <url> | --reset",
    flags: { preview: "string", reset: "boolean" },
    positionals: 3,
  },
  releases: { usage: "deco releases [--cursor=<cursor>]", flags: { cursor: "string" } },
  keys: {
    usage:
      "deco keys\n" +
      "  deco keys create --wrangler[=<worker>] [--new]\n" +
      "  deco keys create [--stdout-private] [--new]",
    flags: { wrangler: "optional", "stdout-private": "boolean", new: "boolean" },
    positionals: 1,
  },
  telemetry: {
    usage:
      "deco telemetry [requests | visitors | vitals | events] [--range=1h | 24h | 7d | 30d]\n" +
      "  deco telemetry errors [--browser] [--range=<range>]\n" +
      "  deco telemetry logs [--level=error,warn] [--search=<text>] [--cursor=<cursor>] [--range=<range>]",
    flags: {
      range: "string",
      browser: "boolean",
      level: "string",
      search: "string",
      cursor: "string",
    },
    positionals: 1,
  },
  check: {
    usage: "deco check    [--draft=<name> | --revision=<id>]",
    flags: { ...DRAFT, revision: "string" },
  },
  content: {
    usage: "deco content  [--watch]",
    flags: { watch: "boolean" },
  },
  schema: {
    usage: "deco schema   [--watch | --check]\n  deco schema push [--draft=<name>]",
    flags: { ...DRAFT, watch: "boolean", check: "boolean" },
    positionals: 1,
  },
  skills: {
    usage: "deco skills install [--dir=<path>]",
    flags: { dir: "string" },
    positionals: 1,
  },
};

/** Flags every command takes. */
const COMMON_FLAGS: Record<string, FlagKind> = { root: "string", json: "boolean" };

export const USAGE = `Usage: deco <command> [flags]

Commands:
  login     print how to log in (the session is Studio CLI's: npx decocms auth login)
  pull      write production, or a draft, into .deco/blocks
  diff      show what .deco/blocks changes against what was pulled, or against a draft
  push      save the blocks changed since the pull into a draft as one change (deletes with
            --prune); prints its preview link
  publish   make a draft live (prints its changes first)
  drafts    list, create, discard a draft, or print its preview link.
            Rarely needed: --preview / drafts preview point ONE draft at a pull request's
            deploy preview, only when a developer must see that PR's schema change in a
            draft. Do not pass a URL otherwise: drafts preview on the site's address
            (--reset goes back to it)
  releases  list the published revisions, newest first, 50 a page
  keys      list the site's public keys, read only.
            keys create: create the site's two keys, a private one for its server and a public
            one for its browsers (owners and admins). A key can't be cancelled yet.
            --wrangler saves the private key as the secret DECO_PRIVATE_KEY of the Worker (its
            name from the wrangler file, or --wrangler=<worker>, needed when the file has
            environments) and never prints it: use it in scripts and agents. The site must have
            wrangler installed. Without it, a person's terminal shows the private key once.
            --stdout-private: stdout is the private key alone, to pipe it on purpose.
            --new: create another pair when the site has one
  telemetry show the site's data, read only: requests, errors and logs from its server;
            visitors, Web Vitals and events from its browsers (no view: an overview;
            --range, default 24h: requests, errors and logs take 1h, 24h, 7d; visitors and
            events 24h, 7d, 30d; vitals all four; the overview 24h, 7d)
  check     check that the content fits the schema (production; or a draft, or a revision;
            with no DECO_SITE set anywhere, the saved blocks in .deco/blocks)
  content   turn .deco/blocks into the content module, .deco/blocks.gen.ts (content without
            a site: createCMS({ blocks, content }))
  schema    turn the types in .deco/index.ts into .deco/schema.gen.json
            (--check: write nothing, fail when the file is out of date; for CI)
            schema push: upload it to the deco Editor so it can draw forms (CI, on deploys;
            --draft=<name>: only that draft's, for a pull request's new sections)
  skills    skills install: copy the agent skills of this @decocms/blocks into the site,
            one folder per skill in .claude/skills (or --dir, relative to the folder that
            contains .deco/); replaces those folders, leaves other skills alone; offline

${Object.values(COMMANDS)
  .map((c) => `  ${c.usage}`)
  .join("\n")}

Every command finds .deco/ by walking up from the current folder, or takes --root.
Every command takes --json (one JSON object on stdout) and --color or --no-color.
Site: DECO_SITE, from the environment, else .env, .dev.vars, then vars.DECO_SITE in
wrangler.jsonc, wrangler.json or wrangler.toml (in the folder that contains .deco/).
Content API: the deco Editor, DECO_EDITOR_URL (default https://editor.decocms.com), for
drafts, push, publish, releases, telemetry and schema push; DECO_ORG names the site's org (else the
editor looks it up). Token: DECO_TOKEN (a Studio API key), else npx decocms auth token
(the Studio login; DECO_STUDIO_URL, default https://studio.decocms.com, is its --target,
and where keys goes). Exit codes: 0 ok, 1 failed, 2 conflict, 3 auth, 4 network,
5 busy (run again), 64 usage.`;

/** What `deco <command> --help` prints: the command's part of `USAGE`, its usage and the flags every command takes. */
export function commandHelp(command: string): string {
  // In `USAGE`, a command's text starts after its name and goes on in the lines that are indented under it.
  const about = new RegExp(`^  ${command} +(.*(?:\\n {12}.*)*)`, "m").exec(USAGE)![1]!;
  return `Usage:
  ${COMMANDS[command]!.usage}

  ${about.replace(/\n {12}/g, "\n  ")}

Every command takes --root=<folder>, --json and --color or --no-color.
All commands, the environment and the exit codes: deco --help`;
}

export type ParsedFlags = Record<string, string | boolean | string[]>;

export function parseFlags(command: string, args: string[]): ParsedFlags {
  const command_ = COMMANDS[command]!;
  const spec = { ...COMMON_FLAGS, ...command_.flags };
  const flags: ParsedFlags = {};
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) {
      if (positionals.length >= (command_.positionals ?? 0))
        throw usageError(`unexpected argument "${arg}"\n${command_.usage}`);
      positionals.push(arg);
      continue;
    }
    // Every command's: `color` is true, false or absent; the last one given wins.
    if (arg === "--color" || arg === "--no-color") {
      flags.color = arg === "--color";
      continue;
    }
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    if (name === "color" || name === "no-color") throw usageError(`--${name} takes no value`);
    const kind = Object.hasOwn(spec, name) ? spec[name] : undefined;
    if (!kind) throw usageError(`unknown flag --${name}\n${command_.usage}`);
    if (kind === "optional" && eq === -1) {
      flags[name] = true;
      continue;
    }
    if (kind === "boolean") {
      if (eq !== -1) throw usageError(`--${name} takes no value`);
      flags[name] = true;
      continue;
    }
    let value: string | undefined;
    if (eq !== -1) value = arg.slice(eq + 1);
    else {
      value = args[i + 1];
      if (value === undefined || value.startsWith("--"))
        throw usageError(`--${name} needs a value`);
      i++;
    }
    flags[name] = value;
  }
  if (positionals.length > 0) flags._ = positionals;
  return flags;
}

export interface RunOptions {
  cwd?: string;
  /** Defaults to the console, coloured when stdout and stderr are both terminals. */
  reporter?: Reporter;
  /** Resolves when a `--watch` run should stop (tests); defaults to SIGINT/SIGTERM. */
  until?: Promise<void>;
  /** The environment (`DECO_STUDIO_URL`, `DECO_TOKEN`); defaults to the process's. */
  env?: Env;
  /** Defaults to the global `fetch`. */
  fetch?: Fetch;
  /** Runs `npx decocms auth token` (tests replace it). */
  runCommand?: CommandRunner;
  /** Runs wrangler, with the private key on its stdin (tests replace it). */
  runWithInput?: InputRunner;
  /** Asks a person a yes or no question; absent, asked only when stdin and stdout are terminals (tests set it). */
  confirm?: (question: string) => Promise<boolean>;
  /** Where `--json` writes its object, and `keys create` the private key it was asked for; defaults to stdout. */
  stdout?: (text: string) => void;
  /** The terminal's width, for tables; defaults to stdout's when it is a terminal (else nothing is cut). */
  columns?: number;
  /** The skills `deco skills install` copies; defaults to the package's `skills/` (tests replace it). */
  skillsDir?: string;
}

function stopSignal(): Promise<void> {
  return new Promise((resolve) => {
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });
}

async function watchLoop(
  dir: string,
  filter: (rel: string) => boolean,
  rerun: () => Promise<void> | void,
  until: Promise<void>,
  reporter: Reporter,
) {
  let running = Promise.resolve();
  const watcher = watchTree(dir, filter, () => {
    running = running.then(async () => {
      try {
        await rerun();
      } catch (error) {
        reporter.error((error as Error).message);
      }
    });
  });
  reporter.info("watching for changes (ctrl-c to stop)");
  await until;
  watcher.close();
  await running;
}

/** Everything a person reads goes to stderr, so `--json`'s stdout is one object. */
const stderrReporter: Reporter = {
  info: (message) => console.error(message),
  warn: (message) => console.error(message),
  error: (message) => console.error(message),
};

export function askYesNo(
  question: string,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stderr,
): Promise<boolean> {
  return new Promise((resolve) => {
    const terminal = createInterface({ input, output });
    let answered = false;
    // Ctrl-C and Ctrl-D answer no: the command must go on, to say what happens then.
    terminal.on("SIGINT", () => terminal.close());
    terminal.on("close", () => {
      if (!answered) output.write("\n");
      resolve(false);
    });
    terminal.question(`${question} [y/N] `, (answer) => {
      answered = true;
      resolve(/^y(es)?$/i.test(answer.trim()));
      terminal.close();
    });
  });
}

/** What agents set in the commands they run, also in a real terminal: an agent reads what a person would see. */
const AGENT_ENV = [
  "CLAUDECODE",
  "AI_AGENT",
  "AGENT",
  "CURSOR_AGENT",
  "CODEX_CI",
  "CODEX_SANDBOX",
  "CODEX_THREAD_ID",
  "GEMINI_CLI",
  "OPENCODE",
  "COPILOT_CLI",
  "AUGMENT_AGENT",
  "CLINE_ACTIVE",
];
const isAgent = (env: Env) => AGENT_ENV.some((name) => env[name]);

function stringFlag(flags: ParsedFlags, name: string): string | null {
  const value = flags[name];
  return typeof value === "string" ? value : null;
}

/**
 * A draft's preview address: an http(s) URL with no user or password, kept as its origin (what the deco Editor keeps).
 * Checked before any request, so `drafts new --preview=<bad>` creates nothing.
 */
function checkPreviewUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw usageError(`"${value}" is not a URL (use https://…, or --reset for the site's address)`);
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password)
    throw usageError(`"${value}": a preview address is http(s), with no user or password`);
  return url.origin;
}

/**
 * `--json`'s text. `JSON.stringify` escapes only U+0000 to U+001F; the other control characters and the direction
 * overrides (a site's visitors can send them) are escaped too, so they never act on a terminal. The data is the same.
 */
const jsonText = (value: unknown) =>
  JSON.stringify(value).replace(
    /[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

/** Run one `deco` invocation; returns the exit code. */
export async function runCli(argv: string[], options: RunOptions = {}): Promise<number> {
  let reporter = options.reporter ?? consoleReporter;
  const stdout = options.stdout ?? ((text: string) => process.stdout.write(`${text}\n`));
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    reporter.info(USAGE);
    return command ? EXIT.ok : EXIT.usage;
  }
  const json = rest.includes("--json");
  // Their stdout is the object, or the private key, alone.
  if ((json || rest.includes("--stdout-private")) && !options.reporter) reporter = stderrReporter;
  let outcome: Outcome;
  try {
    if (!Object.hasOwn(COMMANDS, command))
      throw usageError(`unknown command "${command}"\n\n${USAGE}`);
    // Before the flags are read: help never runs the command, whatever else is on the line.
    if (rest.includes("--help") || rest.includes("-h")) {
      const help = commandHelp(command);
      reporter.info(help);
      if (json) stdout(jsonText({ ok: true, help }));
      return EXIT.ok;
    }
    const flags = parseFlags(command, rest);
    const color =
      typeof flags.color === "boolean"
        ? flags.color
        : options.reporter
          ? Boolean(options.reporter.color)
          : !json && Boolean(process.stdout.isTTY && process.stderr.isTTY);
    reporter = withColor(reporter, color);
    const env = options.env ?? process.env;
    outcome = await runCommand(command, flags, { ...options, env, reporter });
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    reporter.error(error.message);
    if (json) {
      stdout(
        jsonText({
          ok: false,
          exitCode: error.exitCode,
          error: { code: error.code, message: error.message },
          ...error.details,
        }),
      );
    }
    return error.exitCode;
  }
  if (json) {
    stdout(
      jsonText(
        outcome.exitCode === EXIT.ok
          ? { ok: true, ...outcome.result }
          : { ok: false, exitCode: outcome.exitCode, ...outcome.result },
      ),
    );
  }
  return outcome.exitCode;
}

/**
 * The root of a remote command. With no `.deco/` at all a remote command has
 * no folder to work in nor to read `DECO_SITE` from, a usage error (64), as a
 * missing `DECO_SITE` is (contract §7.4); local commands keep exit 1. The
 * message stays the documented one (cli-09).
 */
function remoteRoot(options: { root?: string; cwd?: string }): string {
  try {
    return findDecoRoot(options);
  } catch (error) {
    if (error instanceof CliError && error.exitCode !== EXIT.usage) {
      throw usageError(error.message);
    }
    throw error;
  }
}

async function runCommand(
  command: string,
  flags: ParsedFlags,
  options: RunOptions & { env: Env; reporter: Reporter },
): Promise<Outcome> {
  const { reporter } = options;
  const positionals = (flags._ as string[] | undefined) ?? [];
  const root = flags.root as string | undefined;
  const base = { root, cwd: options.cwd, reporter };
  const remote = (): RemoteContext => ({
    paths: decoPaths(remoteRoot(base)),
    reporter,
    env: options.env,
    fetch: options.fetch ?? fetch,
    runCommand: options.runCommand,
  });
  const legacy = (exitCode: number, result: Record<string, unknown> = {}): Outcome =>
    exitCode === EXIT.ok
      ? { exitCode, result }
      : {
          exitCode,
          result: { error: { code: "failed", message: `deco ${command} failed` }, ...result },
        };
  switch (command) {
    case "login":
      return login({ env: options.env, reporter });
    case "pull": {
      const draft = stringFlag(flags, "draft");
      return pull(remote(), {
        draft: draft === null ? null : checkDraftName(draft),
        force: flags.force === true,
      });
    }
    case "diff": {
      const draft = stringFlag(flags, "draft");
      return diff(remote(), { draft: draft === null ? null : checkDraftName(draft) });
    }
    case "push": {
      const draft = requireDraftName(flags.draft, "push");
      if (flags.ours && flags.theirs) throw usageError("--ours and --theirs can't be combined");
      return push(remote(), {
        draft,
        side: flags.ours ? "ours" : flags.theirs ? "theirs" : null,
        prune: flags.prune === true,
      });
    }
    case "publish":
      return publish(remote(), {
        draft: requireDraftName(flags.draft, "publish"),
        message: stringFlag(flags, "message") ?? undefined,
      });
    case "drafts": {
      const name = positionals[1] ?? null;
      const action = positionals[0];
      // `preview <name> <url>` is the only action with a third word.
      if (positionals[2] !== undefined && action !== "preview")
        throw usageError(`unexpected argument "${positionals[2]}"\n${COMMANDS.drafts!.usage}`);
      if (stringFlag(flags, "preview") !== null && action !== "new")
        throw usageError("--preview goes with deco drafts new");
      if (flags.reset === true && action !== "preview")
        throw usageError("--reset goes with deco drafts preview");
      const rawPreview =
        action === "preview" ? (positionals[2] ?? null) : stringFlag(flags, "preview");
      return drafts(remote(), {
        action,
        name: name === null ? null : checkDraftName(name),
        preview: rawPreview === null ? null : checkPreviewUrl(rawPreview),
        reset: flags.reset === true,
      });
    }
    case "releases":
      return releases(remote(), { cursor: stringFlag(flags, "cursor") ?? undefined });
    case "keys": {
      const wrangler = flags.wrangler;
      if (positionals.length === 0) {
        if (wrangler !== undefined || flags["stdout-private"] || flags.new)
          throw usageError(`these flags go with deco keys create\n${COMMANDS.keys!.usage}`);
        return keysList(remote());
      }
      if (positionals[0] !== "create")
        throw usageError(`unexpected argument "${positionals[0]}"\n${COMMANDS.keys!.usage}`);
      const agent = isAgent(options.env);
      // The flag is for a pipe; an agent's terminal is its log.
      if (agent && flags["stdout-private"] === true && process.stdout.isTTY)
        throw usageError(
          "an agent runs this in a terminal, so --stdout-private would show it the private key. No key was created. Use --wrangler, or pipe stdout to the secret store",
        );
      const alone = agent || Boolean(options.env.CI) || flags.json === true;
      const terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
      return keysCreate(remote(), {
        wrangler: wrangler === undefined ? null : wrangler === true ? true : String(wrangler),
        stdoutPrivate: flags["stdout-private"] === true,
        json: flags.json === true,
        another: flags.new === true,
        confirm: alone ? undefined : (options.confirm ?? (terminal ? askYesNo : undefined)),
        run: options.runWithInput,
        showPrivate: options.stdout ?? ((text) => process.stdout.write(`${text}\n`)),
      });
    }
    case "telemetry":
      return telemetry(remote(), {
        view: positionals[0] ?? null,
        range: stringFlag(flags, "range"),
        browser: flags.browser === true,
        level: stringFlag(flags, "level"),
        search: stringFlag(flags, "search"),
        cursor: stringFlag(flags, "cursor"),
        columns:
          options.columns ??
          (process.stdout.isTTY && !flags.json ? process.stdout.columns : undefined),
      });
    case "check": {
      const draft = stringFlag(flags, "draft");
      const revision = stringFlag(flags, "revision");
      if (draft !== null && revision !== null)
        throw usageError("--draft and --revision can't be combined");
      // No flag: production (latest.json, then each block by hash, from the
      // CDN), always, even when .deco/blocks exists. No .deco/ at all stays
      // exit 1 for check, as before.
      const paths = decoPaths(findDecoRoot(base));
      if (draft === null && revision === null && findSite(paths, options.env) === null) {
        // No Studio site: the content is the git-backed .deco/blocks (a site
        // on createCMS({ blocks, content }), a v7 site being migrated), checked
        // as deco check always did.
        const meta = readSchemaFile(paths.schema);
        return checkOutcome(reportCheck(meta, readSavedBlocks(paths.blocks), reporter));
      }
      const ctx = remote();
      const meta = readSchemaFile(ctx.paths.schema);
      const source = await remoteBlocks(ctx, {
        draft: draft === null ? null : checkDraftName(draft),
        revision,
      });
      reporter.info(`checking ${source.label}`);
      return checkOutcome(reportCheck(meta, savedBlocksFromMap(source.blocks), reporter));
    }
    case "content": {
      if (!flags.watch) return legacy(await content(base));
      const paths = decoPaths(findDecoRoot(base));
      const once = async () => {
        const result = await writeContent(paths);
        if (result.changed) reporter.info(`wrote .deco/blocks.gen.ts (${result.count} blocks)`);
      };
      await content({ ...base, watching: true });
      await watchLoop(
        paths.blocks,
        (rel) => rel.endsWith(".json"),
        once,
        options.until ?? stopSignal(),
        reporter,
      );
      return { exitCode: EXIT.ok, result: {} };
    }
    case "schema": {
      if (positionals.length > 0) {
        if (positionals[0] !== "push")
          throw usageError(`unexpected argument "${positionals[0]}"\n${COMMANDS.schema!.usage}`);
        if (flags.watch || flags.check)
          throw usageError("deco schema push takes no --watch or --check");
        const draft = stringFlag(flags, "draft");
        return schemaPush(remote(), { draft: draft === null ? null : checkDraftName(draft) });
      }
      if (stringFlag(flags, "draft") !== null)
        throw usageError("--draft goes with deco schema push");
      if (flags.watch && flags.check) {
        throw usageError(`--watch and --check can't be combined\n${COMMANDS.schema!.usage}`);
      }
      if (!flags.watch) return legacy(await schema({ ...base, check: flags.check === true }));
      const paths = decoPaths(findDecoRoot(base));
      // Monorepo packages the block map imports live outside the root:
      // watch the files the last run read there, too.
      const external = watchFiles(() => void once());
      let running = Promise.resolve();
      const run = async () => {
        const result = await writeSchema(paths);
        external.update(result.externalSources);
        reportSchema(result, reporter);
      };
      const once = () => {
        running = running.then(run).catch((error) => reporter.error((error as Error).message));
        return running;
      };
      await run();
      // Regenerate when any source file changes; the schema only depends on code.
      await watchLoop(
        paths.root,
        (rel) =>
          /\.(ts|tsx|mts|cts)$/.test(rel) &&
          !rel
            .split("/")
            .some((s) => s === "node_modules" || s.startsWith(".git") || s === "dist") &&
          !rel.endsWith(".gen.ts"),
        once,
        options.until ?? stopSignal(),
        reporter,
      );
      external.close();
      await running;
      return { exitCode: EXIT.ok, result: {} };
    }
    case "skills": {
      if (positionals[0] !== "install") {
        throw usageError(
          positionals.length === 0
            ? `deco skills needs a subcommand\n${COMMANDS.skills!.usage}`
            : `unexpected argument "${positionals[0]}"\n${COMMANDS.skills!.usage}`,
        );
      }
      const dir = stringFlag(flags, "dir") ?? undefined;
      const paths = decoPaths(findDecoRoot(base));
      const installed = installSkills({ root: paths.root, dir, from: options.skillsDir });
      const shown = path.relative(paths.root, installed.dir) || ".";
      const where = shown.startsWith("..") || path.isAbsolute(shown) ? installed.dir : shown;
      for (const name of installed.skills) reporter.info(`installed ${path.join(where, name)}/`);
      reporter.info(
        `${installed.skills.length} skill(s) from @decocms/blocks ${packageVersion()} in ${where}`,
      );
      return {
        exitCode: EXIT.ok,
        result: { dir: installed.dir, version: packageVersion(), skills: installed.skills },
      };
    }
  }
  throw usageError(`unknown command "${command}"`);
}

function checkOutcome(report: ReturnType<typeof reportCheck>): Outcome {
  const result = {
    blocks: report.count,
    errors: report.errors,
    warnings: report.warnings,
    problems: report.problems,
  };
  if (report.exitCode === EXIT.ok) return { exitCode: EXIT.ok, result };
  return {
    exitCode: report.exitCode,
    result: {
      error: { code: "check_failed", message: `${report.errors} errors` },
      ...result,
    },
  };
}
