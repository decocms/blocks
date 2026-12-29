# `deco keys`: the site's two keys

| Key | For | Secret? |
|---|---|---|
| private | The server: `createCMS({ blocks, site, privateKey })` sends requests, errors and logs | **yes** |
| public | The browser: `createAnalytics({ publicKey })` sends visits, Web Vitals and events | no |

deco Studio signs them. It gives the private key **once**, and a key **can't be cancelled yet**: create a
pair only when the site has none, or its private key is lost.

```bash
deco keys                       # the public keys and when they were created; read only
deco keys create --wrangler     # both keys; the private one goes to the Worker's secret
```

The site and the login are those of the other remote commands ([cli-reference.md](./cli-reference.md)).
Only owners and admins create keys.

## `deco keys create`

| Flag | Does |
|---|---|
| `--wrangler` | Saves the private key as the secret `DECO_PRIVATE_KEY` of the Worker in the wrangler file, through wrangler's stdin. **Agents and scripts: use this.** The key is never printed |
| `--wrangler=<worker>` | The same, for another Worker (with the `=`) |
| (none) | A person's terminal shows the private key once. Without a terminal, it stops before it creates anything |
| `--stdout-private` | stdout is the private key alone, for a pipe to another secret store. Never let it reach a log or a chat |
| `--new` | Creates another pair when the site has one, and replaces the Worker's secret. The old keys keep working |

Before it creates the pair, `--wrangler` checks that wrangler runs and is logged in, that the Worker
exists, and that its newest version is deployed (Cloudflare refuses a secret after a preview build that is
not deployed). Saving the secret deploys a new version of the Worker with it, as `wrangler secret put` does.

If wrangler can't save the key after the pair exists (3 attempts), a person's terminal can show it once. An
agent's run discards it: correct wrangler's problem and run it again with `--new`.

## After it

1. Use the keys in the code, and deploy:

   ```ts
   import { env } from "cloudflare:workers";
   createCMS({ blocks, site: env.DECO_SITE, privateKey: env.DECO_PRIVATE_KEY });
   ```

   ```ts
   import { createAnalytics } from "@decocms/blocks/analytics/client";
   export const analytics = createAnalytics({ publicKey: "<the site's public key>" });
   ```

2. Allow the site's hosts in the deco Editor, Settings, Site data. Browser data from other hosts is refused.
3. See the data: [`deco telemetry`](./telemetry.md).

## Errors

| `error.code` | Do |
|---|---|
| `keys_exist`, `secret_exists` | Nothing, if the site works. `--new` only when the private key is lost |
| `forbidden` | Ask an owner or admin. `DECO_TOKEN` may have less permission than your login |
| `not_logged_in`, `unauthorized` | `npx decocms auth login` |
| `analytics_site_unproven` | Ask deco support to confirm that the site belongs to the organization |
| `key_pairs_disabled` | Nothing: that Studio does not create pairs yet |
| `wrangler_failed`, `worker_not_deployed` | No key was created. Correct what the message says and run it again |
| `secret_not_saved` | The pair exists and its private key is discarded. Correct wrangler, then `--new` |
| `keys_unknown` | Studio did not answer. Run `deco keys` to see if there is a new pair |
