/**
 * `deco telemetry`: a site's data in the terminal. Every number comes from the deco Editor's one read API
 * (`GET <editor>/api/cli/v1/<org>/<site>/data/<path>`), the one its Monitoring screens and MCP tool `monitor_call`
 * read (its Traffic tab may still ask an older source, so its visits can differ from `visitors`): the server's requests, errors and logs (`site/*`) and the browser's visits, Web Vitals and events (`visitors`).
 * The editor checks the person's access and picks the site's data; the CLI never names an analytics id. `--json` gives
 * the editor's answers as they are.
 *
 * Data that is missing is not a failure: the command says what is missing and what to do, and exits 0.
 */
import { type Paint, paint } from "../color.ts";
import { CliError, packageVersion, usageError } from "../root.ts";
import { type Column, cleanText, renderTable, wrap } from "../table.ts";
import { resolveBackend } from "./backend.ts";
import type { Outcome, RemoteContext } from "./commands.ts";
import { editorUrl, loginCommand, resolveToken } from "./env.ts";
import { answerError, networkError } from "./http.ts";
import { resolveSite } from "./local.ts";

const TIMEOUT_MS = 60_000;
const SERVER_RANGES = ["1h", "24h", "7d"];
const DAY_RANGES = ["24h", "7d", "30d"];
const LEVELS = ["error", "warn", "info", "debug"];
const DEFAULT_RANGE = "24h";
/** Rows of a table; `--json` has all of them. */
const TOP = 20;
const TOP_BREAKDOWN = 10;

export interface TelemetryOptions {
  view: string | null;
  range: string | null;
  /** `errors`: the browser's instead of the server's. */
  browser: boolean;
  /** `logs`: comma-separated levels, text to look for, and where the next page starts. */
  level: string | null;
  search: string | null;
  cursor: string | null;
  /** The terminal's width; absent, nothing is cut. */
  columns?: number;
}

/** The editor's answer to one read; `data` depends on the path and its view. */
interface Answer {
  available?: boolean;
  reason?: string;
  /** Why it is `not_connected`; an older editor does not say. */
  detail?: string;
  window?: { startMs?: number; endMs?: number; since?: string; until?: string };
  data?: any;
  [key: string]: unknown;
}
type Read = [path: string, query: Record<string, string>];

interface View {
  ranges: string[];
  reads: (options: TelemetryOptions) => Record<string, Read>;
  print: (out: Printer, answers: Record<string, Answer>) => void;
}

const server = (view: string): Read => ["site/data", { view }];
const browser = (view: string): Read => ["visitors", { view }];

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

const count = (value: unknown) => (Number(value) || 0).toLocaleString("en-US");
const known = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const ms = (value: unknown) => (known(value) ? `${count(Math.round(value))} ms` : "-");
/** A share from 0 to 1; a small one that is not zero never reads as 0%. */
const percent = (share: unknown) => {
  if (!known(share)) return "-";
  const value = share * 100;
  return value > 0 && value < 0.01 ? "<0.01%" : `${Number(value.toFixed(value < 1 ? 2 : 1))}%`;
};
const seconds = (value: unknown) => {
  if (!known(value)) return "-";
  const whole = Math.round(value);
  return `${Math.floor(whole / 60)}m ${whole % 60}s`;
};
const time = (value: unknown) => {
  const date = new Date(value as string | number);
  return Number.isNaN(date.getTime()) ? "-" : date.toISOString().slice(0, 19).replace("T", " ");
};
const text = (value: unknown) => (typeof value === "string" ? value : "");
const shellQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

function windowText(answer: Answer): string {
  const w = answer.window;
  if (w?.since && w.until)
    return w.since === w.until ? `${w.since}, UTC day` : `${w.since} to ${w.until}, UTC days`;
  if (known(w?.startMs) && known(w?.endMs))
    return `${time(w.startMs).slice(0, 16)} to ${time(w.endMs).slice(0, 16)} UTC`;
  return "";
}

class Printer {
  readonly c: Paint;
  readonly #said = new Set<string>();
  constructor(
    readonly ctx: RemoteContext,
    readonly site: string,
    readonly range: string,
    readonly options: TelemetryOptions,
  ) {
    this.c = paint(ctx.reporter.color);
  }

  line(message = ""): void {
    this.ctx.reporter.info(message);
  }
  heading(title: string, detail = ""): void {
    this.line();
    this.line(
      wrap(detail ? `${title} (${detail})` : title, this.options.columns)
        .split("\n")
        .map((l) => this.c.bold(l))
        .join("\n"),
    );
  }
  /** A sentence for the person; the same one is said once. */
  note(message: string): void {
    if (this.#said.has(message)) return;
    this.#said.add(message);
    this.line(wrap(message, this.options.columns));
  }
  table<T>(columns: Column<T>[], rows: T[], top = TOP): void {
    const { lines, hidden } = renderTable(columns, rows.slice(0, top), {
      width: this.options.columns,
      paint: this.c,
    });
    for (const line of lines) this.line(line);
    if (rows.length > top) this.note(`${rows.length - top} more with --json`);
    if (hidden.length > 0)
      this.note(`Hidden, the terminal is narrow: ${hidden.join(", ")}. --json has everything.`);
  }

  /** Says why `answer` has nothing to show, and what to do. True when it said it. */
  missing(what: "Server" | "Browser", answer: Answer): boolean {
    if (answer.available !== false && !(answer.reason && !answer.data)) return false;
    this.note(`${this.c.yellow("!")} ${missingText(what, answer, this)}`);
    return true;
  }
}

/** What to do for each `detail` of `not_connected`; null for none, or one this CLI does not know. */
function notConnectedText(
  what: "Server" | "Browser",
  detail: string | undefined,
  out: Printer,
): string | null {
  const { site } = out;
  const { env } = out.ctx;
  const hasToken = Boolean(env.DECO_TOKEN?.trim());
  switch (detail) {
    case "unproven":
    case "in_doubt":
      return (
        `${what} data is not connected: deco can't confirm which analytics data belongs to ${site}. There is nothing to change in the site. ` +
        `What to do: ask deco support to confirm that ${site} belongs to your organization.`
      );
    case "no_permission":
      return (
        `${what} data is not connected: ${hasToken ? "DECO_TOKEN" : "your deco Studio login"} has no permission to read the analytics of ${site}, or of the other site whose analytics it reads, if any. ` +
        `What to do: ${hasToken ? `use an API key with the analytics permissions, or your Studio login instead of DECO_TOKEN (${loginCommand(env)})` : "ask an owner or admin of the organization for access"}.`
      );
    case "app_token":
      return (
        `${what} data is not connected: DECO_TOKEN is an app token of the deco Editor, which can't read this data. ` +
        `What to do: use your Studio login instead of DECO_TOKEN (${loginCommand(env)}), or an API key with the analytics permissions.`
      );
    case "unknown_app":
      return `${what} data is not available: this deco Studio has no analytics app. There is nothing to change in the site, and trying again does not help.`;
    default:
      return null;
  }
}

/** What each reason of the editor means to a person, and what to do about it. */
function missingText(what: "Server" | "Browser", { reason, detail }: Answer, out: Printer): string {
  const { site } = out;
  const keys = `if deco keys lists none, an owner or admin of the organization runs deco keys create --wrangler, or creates them in ${editorUrl(out.ctx.env)}, Settings, Site data (if deco Studio refuses, ask deco support).`;
  switch (reason) {
    case "not_configured":
      return `${what} data is not available: this deco Editor is not set up to read it yet. There is nothing to change in the site.`;
    case "not_connected":
      return (
        notConnectedText(what, detail, out) ??
        `${what} data is not connected: deco Studio did not confirm which analytics data belongs to ${site}. ` +
          `What to do: ${out.ctx.env.DECO_TOKEN?.trim() ? "try with your Studio login instead of DECO_TOKEN. Then " : ""}` +
          `run deco keys, or open ${site} in ${editorUrl(out.ctx.env)}, Settings, Site data. If the site has no keys, an owner or admin can try to create them (deco keys create --wrangler), ` +
          "but deco Studio refuses that too while it can't confirm the data's owner. " +
          `If it refuses, or the site has keys already, ask deco support to confirm that ${site} belongs to your organization.`
      );
    case "not_available":
      return `${what} data is not available now. Try again in a few minutes; if it continues, tell deco support.`;
    case "no_telemetry":
      return (
        `${what} data is not connected: ${site} sent no measurements in the last 7 days. ` +
        `What to do: ${keys} Then the server calls createCMS({ site, privateKey }), with the private key from a secret.`
      );
    case "server_metric_missing":
      return (
        `Requests are not available: ${site} sends server data, but not its requests. What to do: update @decocms/blocks, and use ` +
        "createDecoWorker of @decocms/tanstack, or register() of @decocms/nextjs/instrumentation."
      );
    case "no_requests":
      return "No requests in this time. Try a longer --range.";
    default:
      return `${what} data is not available${reason ? ` (${cleanText(reason)})` : ""}.`;
  }
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

type Totals = { label: string; now: string; before: string };
function totals(out: Printer, rows: Totals[]): void {
  const columns: Column<Totals>[] = [
    { title: "", value: (r) => r.label },
    { title: "now", value: (r) => r.now, right: true },
  ];
  if (rows.some((r) => r.before))
    columns.push({ title: "before", value: (r) => r.before, right: true, optional: true });
  out.table(columns, rows);
}

function printRequests(out: Printer, answer: Answer): boolean {
  out.heading("Requests", windowText(answer));
  if (out.missing("Server", answer)) return false;
  const now = answer.data?.current ?? {};
  const before = answer.data?.previous ?? {};
  const row = (label: string, key: string, show: (v: unknown) => string): Totals => ({
    label,
    now: show(now[key]),
    before: before.requests ? show(before[key]) : "",
  });
  totals(out, [
    row("Requests", "requests", count),
    row("5xx errors", "errors5xx", count),
    row("5xx rate", "errorRate", percent),
    row("p50", "p50Ms", ms),
    row("p95", "p95Ms", ms),
    row("Cache hits", "cacheHitRate", percent),
  ]);
  return true;
}

function printVisits(out: Printer, answer: Answer): boolean {
  out.heading("Visits", windowText(answer));
  if (out.missing("Browser", answer)) return false;
  const now = answer.data?.summary ?? {};
  const before = answer.data?.previous;
  if (!now.visitors && !now.pageviews) {
    noBrowserData(out, "visits");
    return false;
  }
  const row = (label: string, key: string, show: (v: unknown) => string): Totals => ({
    label,
    now: show(now[key]),
    before: before ? show(before[key]) : "",
  });
  totals(out, [
    row("Visitors", "visitors", count),
    row("Page views", "pageviews", count),
    row("Sessions", "sessions", count),
    row("Bounce rate", "bounceRate", (v) => percent(known(v) ? v / 100 : null)),
    row("Visit length", "visitDurationS", seconds),
  ]);
  return true;
}

function noBrowserData(out: Printer, what: string): void {
  out.note(
    `No ${what} in this time. If the site is live, check that it calls createAnalytics({ publicKey }) in the browser, ` +
      "and that its host is in the editor's Settings, Site data, Allowed hosts. " +
      "The editor's Traffic tab may still read an older source, so it can show data that is not here.",
  );
}

/** Google's limits for "good" and "poor", at the 75th percentile. */
const VITALS = [
  { key: "lcp_p75", title: "LCP", good: 2500, poor: 4000 },
  { key: "inp_p75", title: "INP", good: 200, poor: 500 },
  { key: "cls_p75", title: "CLS", good: 0.1, poor: 0.25 },
  { key: "ttfb_p75", title: "TTFB", good: 800, poor: 1800 },
  { key: "fcp_p75", title: "FCP", good: 1800, poor: 3000 },
];
const vital = (key: string, value: unknown) =>
  key === "cls_p75" ? (known(value) ? String(value) : "-") : ms(value);

function printVitals(out: Printer, answer: Answer): boolean {
  out.heading("Web Vitals, 75th percentile", windowText(answer));
  if (out.missing("Browser", answer)) return false;
  const row = answer.data?.vitals?.[0] ?? {};
  if (!VITALS.some((v) => known(row[v.key]))) {
    noBrowserData(out, "Web Vitals");
    return false;
  }
  const rating = (v: (typeof VITALS)[number]) =>
    !known(row[v.key])
      ? ""
      : row[v.key] <= v.good
        ? "good"
        : row[v.key] <= v.poor
          ? "needs work"
          : "poor";
  const colors: Record<string, (t: string) => string> = {
    good: out.c.green,
    "needs work": out.c.yellow,
    poor: out.c.red,
  };
  out.table(
    [
      { title: "", value: (v) => v.title },
      { title: "p75", value: (v) => vital(v.key, row[v.key]), right: true },
      { title: "", value: rating, color: (t, v) => colors[rating(v)]?.(t) ?? t },
    ],
    VITALS,
  );
  out.line(`  ${count(row.samples)} page loads measured`);
  return true;
}

function printEvents(out: Printer, answer: Answer): void {
  const columns: Column<any>[] = [
    { title: "event", value: (r) => text(r.name), flex: true },
    { title: "times", value: (r) => count(r.count), right: true },
    { title: "visitors", value: (r) => count(r.visitors), right: true, optional: true },
  ];
  const rows: any[] = answer.data?.rows ?? [];
  const own = rows.filter((r) => r.custom);
  const auto = rows.filter((r) => !r.custom);
  out.heading("The site's own events", windowText(answer));
  if (out.missing("Browser", answer)) return;
  if (own.length > 0) out.table(columns, own);
  else out.note('None in this time. The site sends them with analytics.track("name", { … }).');
  if (auto.length === 0) return;
  out.heading("Automatic events");
  out.table(columns, auto);
}

const VIEWS: Record<string, View> = {
  overview: {
    ranges: ["24h", "7d"],
    reads: () => ({
      requests: server("summary"),
      visitors: browser("summary"),
      vitals: browser("vitals"),
    }),
    print(out, a) {
      printRequests(out, a.requests!);
      // The same reason would be said twice.
      if (a.visitors!.available === false) {
        out.heading("Visits and Web Vitals");
        out.missing("Browser", a.visitors!);
      } else {
        printVisits(out, a.visitors!);
        printVitals(out, a.vitals!);
      }
      out.line();
      out.note(`More: deco telemetry ${Object.keys(VIEWS).slice(1).join(" | ")}`);
    },
  },
  requests: {
    ranges: SERVER_RANGES,
    reads: () => ({ summary: server("summary"), routes: server("routes") }),
    print(out, a) {
      if (!printRequests(out, a.summary!)) return;
      const rows: any[] = a.routes!.data ?? [];
      if (rows.length === 0) return;
      out.heading("Routes");
      out.table(
        [
          { title: "route", value: (r) => text(r.route), flex: true },
          { title: "requests", value: (r) => count(r.requests), right: true },
          {
            title: "5xx",
            value: (r) => percent(r.errorRate),
            right: true,
            color: (t, r) => (r.errorRate > 0 ? out.c.red(t) : t),
          },
          { title: "p95", value: (r) => ms(r.p95Ms), right: true, optional: true },
          { title: "p50", value: (r) => ms(r.p50Ms), right: true, optional: true },
        ],
        rows,
      );
    },
  },
  errors: {
    ranges: SERVER_RANGES,
    reads: (o) => ({ errors: o.browser ? browser("errors") : server("errors") }),
    print(out, a) {
      const answer = a.errors!;
      const inBrowser = out.options.browser;
      out.heading(inBrowser ? "Browser errors" : "Server errors", windowText(answer));
      if (out.missing(inBrowser ? "Browser" : "Server", answer)) return;
      const rows: any[] = (inBrowser ? answer.data?.rows : answer.data) ?? [];
      if (rows.length === 0) {
        out.note(
          inBrowser
            ? "No browser errors in this time."
            : "No server errors in this time. (deco telemetry requests says if the site sends server data at all.)",
        );
        return;
      }
      const times: Column<any> = { title: "times", value: (r) => count(r.count), right: true };
      const last: Column<any> = {
        title: "last (UTC)",
        value: (r) => time(r.lastSeenMs).slice(0, 16),
        optional: true,
      };
      out.table(
        inBrowser
          ? [
              times,
              {
                title: "error",
                value: (r) => [text(r.type), text(r.message)].filter(Boolean).join(": "),
                flex: true,
              },
              { title: "visitors", value: (r) => count(r.visitors), right: true, optional: true },
              last,
              {
                title: "file",
                value: (r) => text(r.file) + (r.file && r.line ? `:${r.line}` : ""),
                flex: true,
                optional: true,
              },
            ]
          : [
              times,
              { title: "error", value: (r) => text(r.message), flex: true },
              last,
              { title: "route", value: (r) => text(r.route) || "-", flex: true, optional: true },
            ],
        rows,
      );
    },
  },
  logs: {
    ranges: SERVER_RANGES,
    reads: (o) => ({
      logs: [
        "site/events",
        {
          kinds: "log",
          ...(o.level === null ? {} : { levels: o.level }),
          ...(o.search === null ? {} : { q: o.search }),
          ...(o.cursor === null ? {} : { cursor: o.cursor }),
        },
      ],
    }),
    print(out, a) {
      const answer = a.logs!;
      const rows = (answer.events as any[] | undefined) ?? [];
      out.heading("Logs", `last ${out.range}, newest first, UTC`);
      if (out.missing("Server", answer)) return;
      if (rows.length === 0) {
        out.note(
          "No logs like these in this time. (deco telemetry requests says if the site sends server data at all.)",
        );
        return;
      }
      const color = (t: string, r: any) =>
        r.level === "error" ? out.c.red(t) : r.level === "warn" ? out.c.yellow(t) : t;
      out.table(
        [
          { title: "time", value: (r) => time(r.timestamp), optional: true },
          { title: "level", value: (r) => text(r.level), color },
          { title: "message", value: (r) => text(r.message), flex: true },
          {
            title: "route",
            value: (r) => text(r.attributes?.["http.route"]),
            flex: true,
            optional: true,
          },
        ],
        rows,
        rows.length,
      );
      if (typeof answer.nextCursor === "string") {
        const o = out.options;
        // Not wrapped: it is a command to copy.
        out.line(
          `more: deco telemetry logs --range=${out.range}${o.level === null ? "" : ` --level=${o.level}`}` +
            `${o.search === null ? "" : ` --search=${shellQuote(o.search)}`} --cursor=${cleanText(answer.nextCursor)}`,
        );
      }
    },
  },
  visitors: {
    ranges: DAY_RANGES,
    reads: () => ({
      summary: browser("summary"),
      pages: browser("pages"),
      sources: browser("sources"),
      countries: browser("countries"),
      devices: browser("devices"),
    }),
    print(out, a) {
      if (!printVisits(out, a.summary!)) return;
      for (const [key, title, unit] of [
        ["pages", "Pages", "page views"],
        ["sources", "Sources", "visitors"],
        ["countries", "Countries", "visitors"],
        ["devices", "Devices", "visitors"],
      ] as const) {
        const rows: any[] = a[key]!.data?.rows ?? [];
        if (rows.length === 0) continue;
        out.heading(title);
        out.table(
          [
            {
              title: title.toLowerCase(),
              value: (r) => text(r.key) || (key === "sources" ? "(direct)" : "(unknown)"),
              flex: true,
            },
            { title: unit, value: (r) => count(r.count), right: true },
          ],
          rows,
          TOP_BREAKDOWN,
        );
      }
    },
  },
  vitals: {
    ranges: ["1h", ...DAY_RANGES],
    reads: () => ({ summary: browser("vitals"), pages: browser("vitals-pages") }),
    print(out, a) {
      if (!printVitals(out, a.summary!)) return;
      const rows: any[] = a.pages!.data?.rows ?? [];
      if (rows.length === 0) return;
      out.heading("Pages");
      out.table(
        [
          { title: "page", value: (r) => text(r.path), flex: true },
          ...VITALS.map(
            (v, i): Column<any> => ({
              title: v.title,
              value: (r) => vital(v.key, r[v.key]),
              right: true,
              optional: i > 0,
            }),
          ),
          { title: "loads", value: (r) => count(r.samples), right: true, optional: true },
        ],
        rows,
      );
    },
  },
  events: {
    ranges: DAY_RANGES,
    reads: () => ({ events: browser("events") }),
    print: (out, a) => printEvents(out, a.events!),
  },
};

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

/** Everything that is wrong with the flags, before any request. */
function checkOptions(options: TelemetryOptions): { name: string; view: View; range: string } {
  const name = options.view ?? "overview";
  if (!Object.hasOwn(VIEWS, name))
    throw usageError(`unknown view "${name}": use ${Object.keys(VIEWS).join(", ")}`);
  const view = VIEWS[name]!;
  if (options.browser && name !== "errors")
    throw usageError("--browser goes with deco telemetry errors");
  for (const flag of ["level", "search", "cursor"] as const)
    if (options[flag] !== null && name !== "logs")
      throw usageError(`--${flag} goes with deco telemetry logs`);
  for (const level of options.level?.split(",") ?? [])
    if (!LEVELS.includes(level))
      throw usageError(`--level: "${level}" isn't a level (use ${LEVELS.join(", ")})`);
  const range = options.range ?? DEFAULT_RANGE;
  const ranges = options.browser ? [...view.ranges, "30d"] : view.ranges;
  if (!ranges.includes(range))
    throw usageError(`deco telemetry ${name} takes --range=${ranges.join(", ")}; not "${range}"`);
  return { name, view, range };
}

export async function telemetry(ctx: RemoteContext, options: TelemetryOptions): Promise<Outcome> {
  const { name, view, range } = checkOptions(options);
  const { site } = resolveSite(ctx.paths, ctx.env);
  const token = await resolveToken(ctx.env, ctx.runCommand);
  const backend = await resolveBackend({
    env: ctx.env,
    site,
    token: () => Promise.resolve(token),
    fetch: ctx.fetch,
  });
  const read = async ([path, query]: Read): Promise<Answer> => {
    const what = `${backend.service} (${new URL(backend.data).origin})`;
    let response: Response;
    let body: string;
    try {
      response = await ctx.fetch(
        `${backend.data}/${path}?${new URLSearchParams({ ...query, range })}`,
        {
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/json",
            "user-agent": `deco-cli/${packageVersion()}`,
          },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
      );
      body = await response.text();
    } catch (error) {
      throw networkError(what, error);
    }
    let json: any = null;
    try {
      json = JSON.parse(body);
    } catch {}
    // The route always answers JSON. An editor from before it answers a 404, or its own page.
    if (json === null && (response.ok || response.status === 404))
      throw new CliError(`${what} has no telemetry API yet; try again after it is updated`, {
        code: "telemetry_unsupported",
        details: { status: response.status },
      });
    if (!response.ok) throw answerError(backend.service, response.status, json);
    return json;
  };
  const answers = Object.fromEntries(
    await Promise.all(
      Object.entries(view.reads(options)).map(async ([key, r]) => [key, await read(r)] as const),
    ),
  );
  const out = new Printer(ctx, site, range, options);
  out.line(out.c.dim(`${site}, last ${range}`));
  view.print(out, answers);
  return { exitCode: 0, result: { site, view: name, range, answers } };
}
