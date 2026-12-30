# `deco` CLI reference (@decocms/blocks 8.10+)

The `deco` bin ships in `@decocms/blocks` (`npx deco`, `bunx deco`, or `deco` in package scripts).
The same commands are importable from `@decocms/blocks/cli` (`runCli`, `schema`, `check`,
`content`).

## Commands

| Command | Flags | Does |
|---|---|---|
| `deco login` | | Prints how to log in: `npx decocms auth login --target=<studio>`, or set `DECO_TOKEN` to a Studio API key in CI. It doesn't log you in |
| `deco pull` | `--draft=<name>`, `--force` | Production, or production plus a draft, into `.deco/blocks` |
| `deco diff` | `--draft=<name>` | `.deco/blocks` against what was pulled, or against a draft |
| `deco push` | `--draft=<name>` (required), `--ours` \| `--theirs`, `--prune` | Changed blocks into a draft, as one save; deletes only with `--prune` |
| `deco publish` | `--draft=<name>` (required), `--message=<text>` | Makes a draft live |
| `deco drafts` | `list` \| `new <name> [--preview=<url>]` \| `discard <name>` \| `url <name>` \| `preview <name> <url \| --reset>` | Manage drafts; `--preview`/`preview` are rarely needed: only to see a pull request's schema change in a draft on that PR's deploy preview; otherwise pass no URL (`--reset` goes back to the site's address) |
| `deco releases` | `--cursor=<cursor>` | Published revisions, newest first, 50 a page |
| `deco keys` | | The site's public keys and when they were created, read only. See [keys.md](./keys.md) |
| `deco keys create` | `--wrangler[=<worker>]` \| `--stdout-private`, `--new` | Creates the site's private and public keys, and saves the private one as a Worker's secret |
| `deco telemetry` | `[requests \| errors \| logs \| visitors \| vitals \| events]`, `--range=<range>`; `errors`: `--browser`; `logs`: `--level=error,warn`, `--search=<text>`, `--cursor=<cursor>` | The site's data, read only. See [telemetry.md](./telemetry.md) |
| `deco check` | `--draft=<name>` \| `--revision=<id>` | Content against `.deco/schema.gen.json` |
| `deco content` | `--watch` | `.deco/blocks` into `.deco/blocks.gen.ts`, for content without a site |
| `deco schema` | `--watch` \| `--check` | `.deco/index.ts` into `.deco/schema.gen.json` |
| `deco schema push` | `[--draft=<name>]` | Uploads `.deco/schema.gen.json` to the deco Editor; with `--draft`, only to that draft (a pull request's new sections) |
| `deco skills install` | `--dir=<path>` | 8.11.0+. Copies the agent skills this `@decocms/blocks` ships into `.claude/skills/<skill>/` (or `--dir`, relative to the folder that contains `.deco/`). Replaces each shipped skill's folder whole, leaves other folders alone, no network. No `.deco/`: exit 1 |
| `deco help`, `--help`, `-h` | | Usage (exit 0). No command at all prints usage and exits 64 |
| `deco <command> --help`, `-h` | | That command's usage and flags (exit 0); runs nothing |

Details: [content-sync.md](./content-sync.md) (pull, diff, push, drafts, publish, releases),
[check.md](./check.md), [schema.md](./schema.md).

`deco serve` (removed in 8.10.0), `deco dev`, `deco build`, `deco generate` and `deco migrate` are not
commands: `unknown command "<name>"`, exit 64. See [serve-and-studio.md](./serve-and-studio.md).

## Flags every command takes

| Flag | Does |
|---|---|
| `--root <dir>` | The folder that contains `.deco/` (else: walk up from the current folder) |
| `--json` | stdout carries exactly one JSON object; everything a person reads goes to stderr |
| `--color` / `--no-color` | Force colour on or off (default: on when stdout and stderr are terminals and no `--json`) |

Flag values take `--name=value` or `--name value`. Boolean flags take no value
(`--force=true` is a usage error). Unknown flags and extra arguments are usage errors (64).

## Environment

| Variable | Used for | Default |
|---|---|---|
| `DECO_SITE` | The Studio site of every remote command | none. Looked up in the environment, then `.env`, `.dev.vars`, `wrangler.jsonc`, `wrangler.json`, `wrangler.toml` (`vars.DECO_SITE`) in the root |
| `DECO_TOKEN` | Bearer token (a Studio API key) | the output of `npx decocms auth token --target=<DECO_STUDIO_URL>` |
| `DECO_EDITOR_URL` | deco Editor base: the content API of every remote command, `schema push` included | `https://editor.decocms.com` |
| `DECO_ORG` | The site's Studio organization (slug) | none: the deco Editor finds the one org of yours with exactly one project for `DECO_SITE` |
| `DECO_STUDIO_URL` | Studio's base: the `--target` of the Studio CLI's login (`npx decocms auth login` / `auth token`), and where `deco keys` goes | `https://studio.decocms.com` |

Reads of production and of past revisions go to `https://delivery.decocms.com` with no token. Drafts
are resolved through the content API, so they need one. The content API is the deco Editor's CLI API
for every site: drafts, push, publish, releases and `schema push` call its CMS tools
(`POST <DECO_EDITOR_URL>/api/cli/v1/<org>/<site>/tools/<tool>`). The org is `DECO_ORG`, else the
editor finds it (`GET <DECO_EDITOR_URL>/api/cli/v1/sites/<site>`). Both a Studio API key
(`DECO_TOKEN`) and the Studio CLI's login work. Only `deco keys` calls Studio, which signs the keys; no Studio
switch ("Blocks v8 site", "Editor v8") is needed. The login itself stays Studio's: the deco Editor
takes Studio's tokens.

## Exit codes

| Code | Name | When |
|---|---|---|
| 0 | ok | |
| 1 | failed | `deco check` found errors; `deco schema` had errors or `--check` found the file missing or stale; a bad local file; the CDN answered 4xx; the deco Editor answered another 4xx (for example `site_not_found`, `site_ambiguous`: set `DECO_ORG`); any other failure |
| 2 | conflict | `deco push`: a block changed in the draft since your pull |
| 3 | auth | No token; the deco Editor answered 401 or 403 (Studio refused the token, or the token has no access to the site); a save refused as unauthorized |
| 4 | network | The deco Editor or the CDN unreachable or timed out (editor 120 s, CDN 10 s); a 5xx; `npx` could not run the decocms CLI to read your login, or Studio did not refresh the session |
| 5 | busy | The deco Editor answered 429, 503 `unavailable`, or 409 `production_moved`; a save stopped part way. Run the same command again |
| 64 | usage | Unknown command or flag, bad flag value, bad draft or revision name, missing `--draft`, no `DECO_SITE`, no `.deco/` for a remote command |

`deco check` and the local commands exit 1 (not 64) when no `.deco/` is found.

## `--json`

Success: `{ "ok": true, …result }`. Failure:

```json
{ "ok": false, "exitCode": 2, "error": { "code": "conflict", "message": "…" }, "conflicts": { … } }
```

`error.code` values worth matching: `usage`, `not_logged_in`, `auth_cli_failed`, `unauthorized`, `network`,
`unavailable`, `telemetry_unsupported`, `invalid_token`, `conflict`, `unpushed_changes`, `not_pulled`, `too_large`, `invalid_local_block`,
`invalid_config`, `revision_not_found`, `block_not_found`, `no_schema`, `invalid_schema`,
`check_failed`, `bad_answer`, `http_<status>`, and Studio's own codes (such as `production_moved`).

Per command, the result carries:

| Command | Fields |
|---|---|
| `pull` | `draft`, `revision`, `blocks` (count) |
| `diff` | `draft`, `revision`, `changes: [{ name, status }]` (`changed`, `new`, `deleted`) |
| `push` | `draft`, `pushed`, `batches`, `tookTheirs`, `previewUrl`, `pointer` |
| `publish` | `draft`, `result` (`published` or `up-to-date`), `revision`, `previous` (when published), `draftEmptied`, `changes` |
| `drafts` | `list`: `drafts`. `new`: `draft`. `discard`: `draft`, `discarded`. `url`: `draft`, `previewUrl`, `pointer`. `preview`: `draft`, `previewServerUrl`, `previewUrl` |
| `releases` | `live`, `revisions: [{ id, status, meta }]` (`status`: `current`, `listed`, `unreadable`), `nextCursor` |
| `keys` | `site`, `keys: [{ kid, createdAt, publicKey }]`, `serverOnly` (count of older keys with no public one) |
| `keys create` | `site`, `publicKey`, `createdAt`, `worker`, `secret`. Never the private key |
| `telemetry` | `site`, `view`, `range`, `answers` (the deco Editor's answers, by name) |
| `check` | `blocks`, `errors`, `warnings`, `problems` |
| `schema push` | `etag`, `blocksMajor` (and `draft` with `--draft`) |
| `skills install` | `dir` (absolute), `version`, `skills` (names, sorted) |
| `login` | `command` |

## Common errors before any command runs

| Message | Exit | Fix |
|---|---|---|
| `no .deco/ found from <dir>; run inside your app or pass --root` | 64 (remote) / 1 | `cd` into the app or `--root` |
| `no .deco/ in <dir>; pass the folder that contains .deco/ as --root` | 64 / 1 | Fix `--root` |
| `no Studio site: set DECO_SITE …` | 64 | Set `DECO_SITE` |
| `DECO_SITE (from <source>) isn't a site name: "<value>"` | 64 | Letters, digits, `.`, `_`, `-` |
| `wrangler.jsonc: invalid JSON: …` | 1 | The CLI parses wrangler files to find `DECO_SITE` |
| `not logged in to <studio>; run: npx decocms auth login --target=<studio>` | 3 | Log in, or set `DECO_TOKEN` |
| `could not run the decocms CLI, so your login could not be read: <reason>` | 4 | Not a login problem: npm, the network or Studio failed. Try again in a few minutes, or set `DECO_TOKEN` |
| `Studio answered 401: … (check DECO_TOKEN, or log in again with npx decocms auth login)` | 3 | New token |
| `Studio (<url>) unreachable (…)` / `timed out`, `the CDN (…) unreachable (…)` | 4 | Network; retry |
| `no Studio project of your organizations has site <site>; set DECO_ORG …` / `… projects … have site <site>` | 1 | Set `DECO_ORG`, or fix the project's site in Studio |
| `site <site> uses the deco Editor, which doesn't take Studio API keys (DECO_TOKEN) yet; …` | 3 | Unset `DECO_TOKEN`, log in with `npx decocms auth login` |
| `the CDN purge of latest.json failed …` (warning after `publish`) | 0 | The site may show the previous version for up to 1 h; publish again to retry the purge |
