/**
 * Which service holds a site's drafts and releases: Studio, or the deco
 * Editor when the site's Studio project has "Editor v8" on. The org is
 * `DECO_ORG`, else the one org of the person's (`/api/_me/organizations`)
 * whose projects (Studio's management MCP, `COLLECTION_VIRTUAL_MCP_LIST`)
 * hold exactly one project with this site. Every failure here is an error:
 * the CLI never falls back to Studio for a site it couldn't place.
 */
import { CliError, EXIT, packageVersion } from "../root.ts";
import { type Env, editorUrl, loginCommand, orgSlug, studioUrl, usesApiKey } from "./env.ts";
import { exitCodeForStatus, type Fetch, networkError } from "./http.ts";

/** Studio's `isEditorV8Project` (decocms/studio `packages/shared/src/editor-v8.ts`, cfb1d11): only a strict `true` counts. */
export function isEditorV8Project(metadata: object | null | undefined): boolean {
  return (metadata as Record<string, unknown> | null | undefined)?.editorV8 === true;
}

export interface Backend {
  /**
   * Studio's content API root, `<studio>/api/cms/<site>`, or the deco Editor's
   * CMS tools, `<editor>/api/<org>/<site>/tools` (`POST <root>/<tool>`).
   */
  root: string;
  service: "Studio" | "deco Editor";
  /** `root` takes the deco Editor's typed tools, not Studio's paths. */
  tools?: boolean;
}

interface Ctx {
  env: Env;
  site: string;
  token: () => Promise<string>;
  fetch: Fetch;
}

const TIMEOUT_MS = 30_000;
const setOrg = "set DECO_ORG to the site's organization";

async function studioJson(ctx: Ctx, path: string, init: RequestInit = {}): Promise<string> {
  const url = `${studioUrl(ctx.env)}${path}`;
  const headers = {
    authorization: `Bearer ${await ctx.token()}`,
    accept: "application/json",
    "user-agent": `deco-cli/${packageVersion()}`,
  };
  let response: Response;
  let text: string;
  try {
    response = await ctx.fetch(url, {
      ...init,
      headers: { ...headers, ...(init.headers as Record<string, string>) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    text = await response.text();
  } catch (error) {
    throw networkError(`Studio (${studioUrl(ctx.env)}), finding the site's organization,`, error);
  }
  if (!response.ok) {
    const exitCode = exitCodeForStatus(response.status, undefined);
    throw new CliError(
      `Studio answered ${response.status} to ${path} while finding the site's organization`,
      {
        exitCode,
        code: exitCode === EXIT.auth ? "unauthorized" : "backend_lookup_failed",
        details: { status: response.status },
      },
    );
  }
  return text;
}

/** One JSON-RPC answer, sent as JSON or as one SSE `data:` event. */
function parseRpc(text: string): { result?: any; error?: any } | null {
  const body = text.trimStart().startsWith("{")
    ? text
    : (text
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice(5) ?? "");
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/** The org's projects whose `metadata.siteSlug` is the site. */
async function siteProjects(ctx: Ctx, org: string): Promise<{ metadata: object | null }[]> {
  const text = await studioJson(ctx, `/api/${encodeURIComponent(org)}/mcp/self`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "COLLECTION_VIRTUAL_MCP_LIST", arguments: { limit: 500 } },
    }),
  });
  const result = parseRpc(text)?.result;
  let out: any = result?.structuredContent;
  if (out === undefined && !result?.isError) {
    try {
      out = JSON.parse(result?.content?.find((c: any) => c?.type === "text")?.text ?? "");
    } catch {}
  }
  if (!result || result.isError || !Array.isArray(out?.items)) {
    throw new CliError(`Studio couldn't list the projects of org ${org}`, {
      code: "backend_lookup_failed",
    });
  }
  return out.items.filter((item: any) => item?.metadata?.siteSlug === ctx.site);
}

export async function resolveBackend(ctx: Ctx): Promise<Backend> {
  const studio: Backend = {
    root: `${studioUrl(ctx.env)}/api/cms/${encodeURIComponent(ctx.site)}`,
    service: "Studio",
  };
  let orgs: string[];
  const fromEnv = orgSlug(ctx.env);
  if (fromEnv) orgs = [fromEnv];
  else {
    const text = await studioJson(ctx, "/api/_me/organizations");
    let body: any;
    try {
      body = JSON.parse(text);
    } catch {}
    const list: unknown = Array.isArray(body) ? body : body?.organizations;
    if (!Array.isArray(list)) {
      throw new CliError("Studio's list of your organizations isn't JSON", {
        code: "backend_lookup_failed",
      });
    }
    orgs = list.flatMap((o: any) => (typeof o?.slug === "string" ? [o.slug] : []));
  }
  const found = (
    await Promise.all(
      orgs.map(async (org) => (await siteProjects(ctx, org)).map((p) => ({ org, p }))),
    )
  ).flat();
  if (found.length !== 1) {
    const where = fromEnv ? `org ${fromEnv}` : "your organizations";
    throw new CliError(
      found.length === 0
        ? `no Studio project of ${where} has site ${ctx.site}${fromEnv ? "" : `; ${setOrg}`}`
        : `${found.length} Studio projects of ${where} have site ${ctx.site} (${[...new Set(found.map((f) => f.org))].join(", ")}); ${fromEnv ? "fix the projects' site in Studio" : setOrg}`,
      { code: found.length === 0 ? "site_not_found" : "site_ambiguous" },
    );
  }
  const { org, p } = found[0]!;
  if (!isEditorV8Project(p.metadata)) return studio;
  if (usesApiKey(ctx.env)) {
    throw new CliError(
      `site ${ctx.site} uses the deco Editor, which doesn't take Studio API keys (DECO_TOKEN) yet; ` +
        `unset DECO_TOKEN and log in with ${loginCommand(ctx.env)}`,
      { exitCode: EXIT.auth, code: "api_key_unsupported" },
    );
  }
  return {
    root: `${editorUrl(ctx.env)}/api/${encodeURIComponent(org)}/${encodeURIComponent(ctx.site)}/tools`,
    service: "deco Editor",
    tools: true,
  };
}
