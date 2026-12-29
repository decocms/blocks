/**
 * Where the site's content API is: always the deco Editor's CLI API
 * (`DECO_EDITOR_URL`, default `https://editor.decocms.com`), whose CMS tools
 * are at `POST <editor>/api/cli/v1/<org>/<site>/tools/<tool>`. The org is
 * `DECO_ORG`, else the editor finds it (`GET <editor>/api/cli/v1/sites/<site>`:
 * the one project of the person's orgs with this site). The CLI never calls
 * Studio's content API (only `deco keys` calls Studio), and no Studio switch ("Blocks v8 site", "Editor v8")
 * is read. Every failure here is an error.
 */
import { CliError, EXIT, packageVersion } from "../root.ts";
import { type Env, editorUrl, orgSlug } from "./env.ts";
import { exitCodeForStatus, type Fetch, networkError } from "./http.ts";

export interface Backend {
  /** The deco Editor's CMS tools for the site, `<editor>/api/cli/v1/<org>/<site>/tools` (`POST <root>/<tool>`). */
  root: string;
  /** The site's data (`deco telemetry`), `<editor>/api/cli/v1/<org>/<site>/data` (`GET <data>/<path>`). */
  data: string;
  service: "deco Editor";
  tools: true;
}

interface Ctx {
  env: Env;
  site: string;
  token: () => Promise<string>;
  fetch: Fetch;
}

const TIMEOUT_MS = 30_000;

/** The site's organization, as the deco Editor finds it among the person's (`DECO_ORG` skips this). */
async function findOrg(ctx: Ctx): Promise<string> {
  const base = editorUrl(ctx.env);
  const path = `/api/cli/v1/sites/${encodeURIComponent(ctx.site)}`;
  const token = await ctx.token();
  let response: Response;
  let text: string;
  try {
    response = await ctx.fetch(`${base}${path}`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        "user-agent": `deco-cli/${packageVersion()}`,
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    text = await response.text();
  } catch (error) {
    throw networkError(`the deco Editor (${base}), finding the site's organization,`, error);
  }
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {}
  if (response.ok && typeof body?.org === "string") return body.org;
  const code: string | undefined = typeof body?.code === "string" ? body.code : undefined;
  const message = typeof body?.error === "string" ? body.error : `HTTP ${response.status}`;
  if (response.status === 404 || code === "site_not_found") {
    throw new CliError(`no project of your organizations has site ${ctx.site}; set DECO_ORG`, {
      code: "site_not_found",
    });
  }
  if (response.status === 409 || code === "site_ambiguous") {
    const orgs = Array.isArray(body?.orgs) ? ` (${body.orgs.join(", ")})` : "";
    throw new CliError(`several projects have site ${ctx.site}${orgs}; set DECO_ORG`, {
      code: "site_ambiguous",
    });
  }
  const exitCode = response.ok ? EXIT.failed : exitCodeForStatus(response.status, code);
  throw new CliError(
    `the deco Editor answered ${response.status} while finding the site's organization: ${message}`,
    {
      exitCode,
      code: exitCode === EXIT.auth ? "unauthorized" : (code ?? "backend_lookup_failed"),
      details: { status: response.status },
    },
  );
}

export async function resolveBackend(ctx: Ctx): Promise<Backend> {
  const org = orgSlug(ctx.env) ?? (await findOrg(ctx));
  const api = `${editorUrl(ctx.env)}/api/cli/v1/${encodeURIComponent(org)}/${encodeURIComponent(ctx.site)}`;
  return {
    root: `${api}/tools`,
    data: `${api}/data`,
    service: "deco Editor",
    tools: true,
  };
}
