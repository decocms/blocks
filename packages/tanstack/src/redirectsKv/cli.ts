/**
 * `deco-redirects-kv`: writes the site's published `Redirects` block to its
 * KV (see ./sync.ts). Plans only unless `--write`.
 *
 *   deco-redirects-kv --site <site> [--write] [--retain 5]
 *
 * Environment: `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` (Workers KV
 * Storage: Edit) and `DECO_KV_NAMESPACE_ID` (the namespace bound as
 * `DECO_KV`). Run it after each publish, and once by hand as the backfill.
 */
import { kvRestClient, syncRedirectsToKv } from "./sync.ts";

export async function main(
  argv: string[],
  env: Record<string, string | undefined>,
): Promise<number> {
  const flag = (name: string) => {
    const at = argv.indexOf(name);
    return at === -1 ? undefined : argv[at + 1];
  };
  const known = new Set(["--site", "--write", "--retain", "--origin"]);
  const unknown = argv.filter((arg, i) => arg.startsWith("--") && !known.has(arg) && i >= 0);
  const site = flag("--site");
  if (unknown.length > 0 || !site) {
    console.error(
      "usage: deco-redirects-kv --site <site> [--write] [--retain <n>] [--origin <url>]",
    );
    return 2;
  }
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = env.CLOUDFLARE_API_TOKEN;
  const namespaceId = env.DECO_KV_NAMESPACE_ID;
  if (!accountId || !apiToken || !namespaceId) {
    console.error("set CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN and DECO_KV_NAMESPACE_ID");
    return 2;
  }
  const retain = flag("--retain");
  const result = await syncRedirectsToKv({
    site,
    kv: kvRestClient({ accountId, apiToken, namespaceId }),
    origin: flag("--origin"),
    retain: retain === undefined ? undefined : Number(retain),
    dryRun: !argv.includes("--write"),
    log: (line) => console.log(`[deco-redirects-kv] ${line}`),
  });
  console.log(JSON.stringify(result));
  return 0;
}
