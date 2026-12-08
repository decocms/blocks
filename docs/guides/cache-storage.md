# Cache storage

The app chooses storage once per request. Framework response, loader, fetch,
section, layout, site-global and deferred-prop caches use that adapter through
`RequestContext`. The core does not discover Cloudflare bindings.

```ts
import { createKVCacheStorage, type CacheKVNamespace } from "@decocms/blocks/sdk/cacheStorage";
import { createDecoWorkerEntry } from "@decocms/tanstack";

export default createDecoWorkerEntry(serverEntry, {
  cacheStorage: (env) => createKVCacheStorage(env.CACHE as CacheKVNamespace),
  // Keep the site's existing buildSegment implementation: it identifies
  // authenticated visitors and separates public catalog variants.
  buildSegment,
});
```

Bind `CACHE` to a KV namespace in Wrangler. An existing namespace can be reused;
`createKVCacheStorage` prefixes its hashed keys with `deco-cache:v1:`. Its second
argument supplies a different prefix when multiple apps share a namespace.

The portable contract is:

```ts
interface CacheStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, expiresAt: number): Promise<void>;
  delete(key: string): Promise<void>;
}
```

`expiresAt` is an absolute Unix timestamp in milliseconds. Adapters must return
`null` for expired entries. `get` returns serialized data; framework consumers
handle JSON or HTTP response serialization. An S3 adapter can implement the same
contract by storing an expiration alongside the value and checking it on reads.
It need not support listing, locks, transactions or namespace purging.

Built-in adapters are `createKVCacheStorage`, `createWebCacheStorage` and
`createMemoryCacheStorage`. The Web Cache API adapter receives a native cache and
origin explicitly. Only the TanStack composition layer checks `caches.default`
for the backwards-compatible default. Omitting `cacheStorage` retains Web Cache
API response caching and memory-only data caching. Returning `null` opts out of
shared storage without selecting a different backend.

For another server integration, call `bindCacheStorage({ storage, scope,
waitUntil })` inside `RequestContext.run`. Scope must identify the site and code
version; include content revision and any public request variants as needed.
An optional `dataScope` keys the build-independent data store (`fetch:*`)
instead of `scope`: same fields, but without the code version or CMS revision. Only
stores created with `createCacheStore(..., "data")` use it. An optional
`loaderScope` keys the stores created with `createCacheStore(..., "loader")`
(`createCachedLoader` results, cacheable section loaders): their props are in the
key, so it takes the global part of the decofile (`globalContentKey()`) instead
of the whole CMS revision. Bindings must not be
assigned to a process-wide mutable variable.

## TTL and freshness

All shared entries have a finite TTL. KV enforces at least 60 seconds of physical
retention; the adapter also stores the exact expiration timestamp, so a five-second
entry stops being served after five seconds. Reads never renew that timestamp.
Cloudflare documents the [expiration minimum and write limits](https://developers.cloudflare.com/kv/api/write-key-value-pairs/).

HTTP retention is `fresh + max(swr, sie)` from the existing cache profile. Upstream
fetches retain their configured fresh and stale windows. Cached loaders and
cacheable sections have a bounded `staleWhileRevalidate` option, defaulting to five
minutes after their fresh period. Layouts and site globals retain five minutes;
deferred raw props retain two minutes.

TanStack scopes data entries by origin, deployment, CMS revision and public
segment/geo information; loader entries the same, with the global content key in
place of the CMS revision. `DECO_RESPONSE_CACHE_KEY=revision` keys responses and
loaders on the revision again.
Response keys retain their URL, segment, geo and request-body variation, and
carry the page's content key (`pageContentKey`) instead of the revision, so a CMS
edit selects new keys only for the pages it changed (every page when it changes a
global block). Opt-in `onContentChange: "stale"` (or `DECO_CACHE_ON_CONTENT_CHANGE=stale`) keys only which page it is and stamps the content on the entry: a page whose content changed is served as stale (inside the SWR window) while it re-renders in the background, never as fresh. A deployment selects new keys everywhere; old entries expire by TTL. There is no distributed invalidation coordinator.

### Keeping upstream fetch caches across deploys

By default a deploy or CMS publish starts every shared cache cold. Raw upstream
responses (`createFetchCache`, `fetch:*`) depend on neither, so a site can keep them:

```jsonc
// wrangler.jsonc
"vars": { "DECO_DATA_CACHE_ON_DEPLOY": "preserve" }
```

| `DECO_DATA_CACHE_ON_DEPLOY` | `fetch:*` on deploy or publish |
|---|---|
| `"invalidate"`, unset, or any other value | new keys, start cold (default) |
| `"preserve"` | same keys, survive |

Loader results, HTML responses, sections and layouts stay per-build in both
modes: they hold code output, so a deploy that changes a loader's shape never
reads the old one. The new code re-transforms the preserved raw response. A
publish that changes a loader's props changes the upstream URL, hence the key.
Segment and geo stay in every key.

Preserved responses keep their fresh window and stale-while-revalidate window,
so the first render after a deploy can use a stale response (served at once,
refreshed in the background). To drop them once, set `DECO_DATA_CACHE_PURGE` to
a new value (any string, e.g. the date). To purge without a deploy, write a new
value to the `cache:data-version` key in the site's `DECO_KV` namespace (the
control-plane does this through the Cloudflare API). Isolates pick it up within
one poll interval (30s by default, `DECO_KV_POLL_INTERVAL_MS`) plus KV
propagation (up to ~60s); the old keys are orphaned and
expire by TTL. A read slower than 1s keeps the last known version. The option
`dataCacheOnDeployEnv` on `createDecoWorkerEntry` renames the variable, or
disables it with `false`.

`/_cache/purge` deletes the requested response keys through the configured
adapter. KV deletion/update visibility follows [KV's eventual consistency](https://developers.cloudflare.com/kv/api/read-key-value-pairs/).
The existing `clearLoaderCache`, `clearFetchCache` and `/_cache/purge-loaders`
operations clear the local memory tier only. KV can hydrate it again until TTL
expires. They are not global purges.

## Memory and request safety

`createCacheStore` holds a bounded decoded memory tier in front of the injected
adapter. Its defaults are 200 entries and 4 MiB of estimated JSON bytes. The
commerce loader cache keeps its existing configurable byte cap. Cache statistics
refer to local entries, not the entire KV namespace.

Refresh promises and in-flight deduplication remain local. Storage writes and
refreshes are registered with `waitUntil`; storage failures become misses or
skipped writes. The framework does not require KV to coordinate concurrent
refreshes across isolates.

Loader/section payloads must be JSON-compatible to persist. Dates, class instances,
functions and cyclic objects remain local rather than silently changing type in
KV. HTTP responses preserve their body bytes, headers and status through a
separate serializer, with an 8 MiB body limit for buffering. Authenticated and preview requests bypass shared and local
data caches. The site's `buildSegment` must continue identifying its auth cookies;
the framework cannot infer arbitrary application sessions.

CMS block definitions remain under `BlockSource`. They are the source of content,
not disposable computed cache entries. Registries and request-local resolver memo
maps likewise do not go through shared storage.
