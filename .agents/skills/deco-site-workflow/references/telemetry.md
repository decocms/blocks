# `deco telemetry`: a site's data in the terminal

Reads the site's data from the deco Editor (`GET <DECO_EDITOR_URL>/api/cli/v1/<org>/<site>/data/…`). It only reads. The site, the organization and the login are those
of the other remote commands (`DECO_SITE`, `DECO_ORG`, `DECO_TOKEN`; see
[cli-reference.md](./cli-reference.md)).

| Command | Shows | `--range` (default `24h`) |
|---|---|---|
| `deco telemetry` | Overview: requests, visits, Web Vitals | `24h`, `7d` |
| `deco telemetry requests` | Requests, 5xx, p50 and p95, cache hits, against the period before; then per route | `1h`, `24h`, `7d` |
| `deco telemetry errors` | The server's errors, grouped | `1h`, `24h`, `7d` |
| `deco telemetry errors --browser` | The browsers' errors, grouped | also `30d` |
| `deco telemetry logs` | The server's logs, newest first, 100 a page. `--level=error,warn`, `--search=<text or trace id>`, `--cursor=<cursor>` | `1h`, `24h`, `7d` |
| `deco telemetry visitors` | Visits; top pages, sources, countries, devices | `24h`, `7d`, `30d` |
| `deco telemetry vitals` | LCP, INP, CLS, TTFB, FCP at the 75th percentile; then per page | `1h`, `24h`, `7d`, `30d` |
| `deco telemetry events` | The site's own events (`analytics.track`), then the automatic ones | `24h`, `7d`, `30d` |

`requests`, `errors` and `logs` read what the editor's Monitoring screens read. `visitors`, `vitals`, `events` and
`errors --browser` read only Deco Analytics. The editor's Traffic tab may still use its older source for the site, so
its numbers can differ, and it can show traffic where the CLI shows none.

Visits and events count whole UTC days: `24h` is today so far. Each heading prints the time it covers.
Numbers can be one minute old.

On a terminal, long text is cut and some columns are hidden when it is narrow; a pipe gets everything.
Tables show the first rows only; `--json` has all of them.

## `--json`

`{ "ok": true, "site", "view", "range", "answers": { … } }`. Each entry of `answers` is the editor's answer:
`{ "available", "window", "data", "reason"? }` (`logs`: `{ "total", "events", "nextCursor", … }`).

```bash
deco telemetry requests --range=1h --json | jq '.answers.summary.data.current.errorRate'
```

Missing data is not a failure (exit 0): check `available` and `reason` before you read `data`.

| `reason` | Means | Do |
|---|---|---|
| `not_connected` | Browser data: Studio did not confirm which analytics data is the site's | Run `deco keys`, or look at the editor's Settings, Site data. With no keys, an owner or admin can try to create them ([`deco keys create`](./keys.md)), but Studio refuses that too while it can't confirm the owner. If it refuses, or the keys exist, ask deco support to confirm that the site belongs to the organization. With `DECO_TOKEN`, try the Studio login first. If the answer has a `detail`, use the table below |
| `not_configured` | This deco Editor can't read browser data yet | Nothing in the site |
| `not_available` | It can't be read now | Try again; then deco support |
| `no_telemetry` | The server sent no measurements in 7 days | Create the keys ([`deco keys create`](./keys.md)), and `createCMS({ site, privateKey })` |
| `server_metric_missing` | The server sends data, but not its requests | Update `@decocms/blocks`; use `createDecoWorker`, or `register()` of `@decocms/nextjs/instrumentation` |
| `no_requests` | Nothing in this time | A longer `--range` |

`not_connected` can have a `detail` (an older editor does not send it):

| `detail` | Means | Do |
|---|---|---|
| `unproven`, `in_doubt` | deco can't confirm which analytics data is the site's | Ask deco support to confirm that the site belongs to the organization |
| `no_permission` | The login or `DECO_TOKEN` has no analytics permissions on the site, or on the other site whose analytics it reads, if any | With `DECO_TOKEN`: an API key with the analytics permissions, or the Studio login. With the login: ask an owner or admin of the organization for access |
| `app_token` | `DECO_TOKEN` is an app token of the deco Editor, which can't read this data | Use the Studio login instead, or an API key with the analytics permissions |
| `unknown_app` | This deco Studio has no analytics app | Nothing: trying again does not help |

A failed read is a failure, with the CLI's usual exit codes (3 auth, 4 network or a 5xx, 5 busy).
`telemetry_unsupported`: that deco Editor is older than this command.
Logs can hold what the site's code wrote: don't paste them in public places.
