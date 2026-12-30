/**
 * A/B Testing wrapper for Cloudflare Worker entries.
 *
 * Provides KV-driven traffic splitting between the current TanStack Start
 * worker ("worker" bucket) and a fallback origin ("fallback" bucket, e.g.
 * legacy Deco/Fresh site). Designed for migration-period A/B testing.
 *
 * Features:
 * - FNV-1a IP hashing for stable, deterministic bucket assignment
 * - Sticky bucketing via cookie ("bucket:ratioPct[:version]" format) — the
 *   cookie carries a fingerprint of the KV split at the time of assignment:
 *   the ratio and, when set, `abTest.version`. When either changes in KV, all
 *   cookies with the old fingerprint are re-evaluated against the new
 *   threshold, so the distribution rebalances in one visit per user; once
 *   stable, cookies converge and become sticky again. A new `version` is how a
 *   new test starts clean: without it, returning to a ratio an earlier test
 *   used (e.g. 50/50 again) honors that test's cookies.
 * - Query param override for QA (?_deco_bucket=worker)
 * - Circuit breaker: worker errors auto-fallback to legacy origin
 * - Fallback proxy with hostname rewriting (Set-Cookie, Location, body)
 * - Configurable bypass for paths that must always use the worker
 *   (e.g. VTEX checkout proxy paths)
 *
 * @example
 * ```ts
 * import { createDecoWorkerEntry } from "@decocms/start/sdk/workerEntry";
 * import { withABTesting } from "@decocms/start/sdk/abTesting";
 *
 * const decoWorker = createDecoWorkerEntry(serverEntry, { ... });
 *
 * export default withABTesting(decoWorker, {
 *   kvBinding: "SITES_KV",
 *   shouldBypassAB: (request, url) => isVtexPath(url.pathname),
 * });
 * ```
 */

import { readShared, SHARED_SECRET_ENV } from "./sharedRead";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface WorkerExecutionContext {
	waitUntil(promise: Promise<unknown>): void;
	passThroughOnException(): void;
}

export interface WorkerHandler {
	fetch(
		request: Request,
		env: Record<string, unknown>,
		ctx: WorkerExecutionContext,
	): Promise<Response>;
}

interface KVNamespace {
	get<T = string>(key: string, options: { type: "json"; cacheTtl?: number }): Promise<T | null>;
}

/** KV value shape — same as the original cf-gateway config. */
export interface SiteConfig {
	workerName: string;
	fallbackOrigin: string;
	abTest?: {
		ratio: number;
		/**
		 * Identifies one run of the split. Written into the bucket cookie next
		 * to the ratio fingerprint; a cookie written under another version, or
		 * under none, is re-evaluated instead of honored.
		 *
		 * Set a new value when a new test starts. The ratio alone cannot tell
		 * two runs apart: cookies last a year, so going back to a ratio an
		 * earlier test used (50/50 → 0 → 50/50) would bring that test's
		 * assignments back for every visitor who still carries its cookie and
		 * now has another IP.
		 *
		 * `[A-Za-z0-9_.-]`, up to 32 characters (it goes into a cookie value);
		 * anything else is ignored, as if unset. Leave it unset to keep the
		 * `<bucket>:<ratioPct>` cookies already issued.
		 */
		version?: string;
	};
}

export type Bucket = "worker" | "fallback";

export interface ABTestConfig {
	/** KV namespace binding name. @default "SITES_KV" */
	kvBinding?: string;

	/** Cookie name for bucket persistence. @default "_deco_bucket" */
	cookieName?: string;

	/**
	 * Cookie max-age in seconds. @default 31536000 (1 year)
	 *
	 * Long by design: the cookie's split fingerprint handles invalidation
	 * (a change in KV ratio or `abTest.version` implicitly invalidates all
	 * old cookies), so
	 * there's no need for the browser to expire the cookie to pick up
	 * ratio changes. Shorter values just cause more user-bucket churn
	 * across sessions without any rebalancing benefit.
	 */
	cookieMaxAge?: number;

	/** Auto-fallback to legacy on worker errors. @default true */
	circuitBreaker?: boolean;

	/**
	 * Return `true` to bypass A/B for this request — always serve from
	 * the worker regardless of bucket assignment.
	 *
	 * Useful for commerce backend paths (checkout, /api/*) that must
	 * not be proxied through the fallback origin.
	 */
	shouldBypassAB?: (request: Request, url: URL) => boolean;

	/**
	 * Called before the A/B logic runs. Return a `Response` to short-circuit
	 * (e.g. for CMS redirects), or `null` to continue with A/B.
	 */
	preHandler?: (
		request: Request,
		url: URL,
	) => Response | Promise<Response | null> | null;
}

// ---------------------------------------------------------------------------
// FNV-1a 32-bit — fast, good distribution for short strings like IPs.
// Same hash used by the original cf-gateway.
// ---------------------------------------------------------------------------

function fnv1a(str: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < str.length; i++) {
		hash ^= str.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return Math.abs(hash);
}

// ---------------------------------------------------------------------------
// Header constants
// ---------------------------------------------------------------------------

/**
 * Hop-by-hop headers per RFC 7230 §6.1 — must not be forwarded through
 * proxies. Plus `host`, which we always rewrite to the target origin.
 */
const HOP_BY_HOP_HEADERS = new Set([
	"connection",
	"keep-alive",
	"transfer-encoding",
	"te",
	"trailer",
	"upgrade",
	"proxy-authorization",
	"proxy-authenticate",
]);

// ---------------------------------------------------------------------------
// Cookie helpers
// ---------------------------------------------------------------------------

function parseCookies(header: string): Record<string, string> {
	return Object.fromEntries(
		header.split(";").map((c) => {
			const [k, ...v] = c.trim().split("=");
			return [k, v.join("=")];
		}),
	);
}

/**
 * Convert a 0–1 ratio to a 0–100 integer percentage. Anchors the cookie
 * fingerprint to the resolution at which bucketing decisions are actually
 * made (`hash % 100 < ratio * 100`), so two equivalent ratios like 0.5 and
 * 0.500001 produce the same fingerprint and don't invalidate cookies.
 */
const RATIO_PCT_MAX = 100;

function ratioToPct(ratio: number): number {
	if (!Number.isFinite(ratio) || ratio <= 0) return 0;
	if (ratio >= 1) return RATIO_PCT_MAX;
	return Math.round(ratio * RATIO_PCT_MAX);
}

/** What `abTest.version` may contain: it is written verbatim into the cookie value. */
const SPLIT_VERSION_RE = /^[A-Za-z0-9_.-]{1,32}$/;

/**
 * The split version as it goes into the cookie, or `null` when unset or not
 * usable. Typed `unknown`: it comes from JSON in KV, and a number there
 * (`"version": 2026`) would pass `RegExp.test` (which coerces) and come back as
 * a number — written as `:2026`, parsed back as the string "2026", never equal,
 * so every response would re-draw the visitor and re-set the cookie.
 */
function splitVersionOf(version: unknown): string | null {
	if (typeof version !== "string" || version === "") return null;
	return SPLIT_VERSION_RE.test(version) ? version : null;
}

/** The cookie value for a bucket under the current split. */
function bucketCookieValue(bucket: Bucket, ratioPct: number, version: string | null): string {
	return version ? `${bucket}:${ratioPct}:${version}` : `${bucket}:${ratioPct}`;
}

/**
 * Parse the bucket cookie value.
 *
 * Format: "worker:50" or "worker:50:dez26" — the bucket, the ratioPct
 * fingerprint (0–100) and, when the KV split has one, its `version`. The
 * fingerprint is the KV split at the time the cookie was set. Callers must
 * compare it against the current split and only honor the cookie when both
 * the ratio and the version match (see `matchesSplit`).
 *
 * Legacy formats ("worker:1711540800" with unix timestamp, or bare
 * "worker"/"fallback") parse to `null` so they're treated as missing and
 * re-evaluated against the current ratio. Those cookies vanish naturally
 * because the legacy default Max-Age was 1 day.
 */
function parseBucketCookie(
	raw: string | undefined,
): { bucket: Bucket; ratioPct: number; version: string | null } | null {
	if (!raw) return null;

	const [bucket, pct, version, ...rest] = raw.split(":");
	if (rest.length > 0) return null;
	if (bucket !== "worker" && bucket !== "fallback") return null;

	// Up to 3 digits: a legacy unix timestamp must not parse as a ratio.
	if (!pct || !/^\d{1,3}$/.test(pct)) return null;
	const ratioPct = Number(pct);
	if (ratioPct > RATIO_PCT_MAX) return null;

	if (version !== undefined && !SPLIT_VERSION_RE.test(version)) return null;

	return { bucket, ratioPct, version: version ?? null };
}

/** Whether a parsed cookie was written under the current split (ratio and version). */
function matchesSplit(
	parsed: { ratioPct: number; version: string | null },
	ratioPct: number,
	version: string | null,
): boolean {
	return parsed.ratioPct === ratioPct && parsed.version === version;
}

// ---------------------------------------------------------------------------
// Public helpers (exported for custom composition)
// ---------------------------------------------------------------------------

/**
 * Deterministically assign a bucket based on:
 * 1. Query param override (?_deco_bucket=worker)
 * 2. Existing cookie whose split fingerprint matches the current KV split
 *    (ratio and `abTest.version`)
 * 3. IP hash against ratio threshold
 *
 * Step 2 is the key correctness property: a cookie set when the KV split
 * was X is only trusted while the KV split is still X. When the operator
 * changes the ratio — or the version, to start a new test — in KV, all
 * cookies with the old fingerprint fall through to step 3 and are
 * re-evaluated against the new threshold — the fnv1a IP hash being
 * deterministic means each user converges to the new distribution in a
 * single visit, then the cookie is re-issued with the new fingerprint and
 * becomes sticky again.
 */
export function getStableBucket(
	request: Request,
	ratio: number,
	url: URL,
	cookieName: string = "_deco_bucket",
	splitVersion?: string,
): Bucket {
	const override = url.searchParams.get(cookieName);
	if (override === "worker" || override === "fallback") return override;

	const currentRatioPct = ratioToPct(ratio);
	const version = splitVersionOf(splitVersion);
	const cookies = parseCookies(request.headers.get("cookie") ?? "");
	const parsed = parseBucketCookie(cookies[cookieName]);
	if (parsed && matchesSplit(parsed, currentRatioPct, version)) return parsed.bucket;

	if (currentRatioPct <= 0) return "fallback";
	if (currentRatioPct >= RATIO_PCT_MAX) return "worker";

	const ip =
		request.headers.get("cf-connecting-ip") ?? Math.random().toString();
	return fnv1a(ip) % RATIO_PCT_MAX < currentRatioPct ? "worker" : "fallback";
}

/**
 * Tag a response with the bucket assignment and refresh the sticky cookie
 * when the current bucket/split differs from what the cookie carries.
 *
 * The cookie value is `<bucket>:<ratioPct>`, or `<bucket>:<ratioPct>:<version>`
 * when the KV split has a version — see `parseBucketCookie`. The fingerprint
 * is what makes split changes in KV propagate automatically: when the
 * operator bumps the ratio or the version, this function rewrites the cookie
 * on the next response so the user starts honoring the new threshold.
 */
export function tagBucket(
	response: Response,
	bucket: Bucket,
	hostname: string,
	request: Request,
	ratio: number,
	cookieName: string = "_deco_bucket",
	maxAge: number = 60 * 60 * 24 * 365,
	splitVersion?: string,
): Response {
	const res = new Response(response.body, response);
	res.headers.set("x-deco-bucket", bucket);

	const currentRatioPct = ratioToPct(ratio);
	const version = splitVersionOf(splitVersion);
	const cookies = parseCookies(request.headers.get("cookie") ?? "");
	const parsed = parseBucketCookie(cookies[cookieName]);

	const needsSet =
		!parsed ||
		parsed.bucket !== bucket ||
		!matchesSplit(parsed, currentRatioPct, version);

	if (needsSet) {
		res.headers.append(
			"set-cookie",
			`${cookieName}=${bucketCookieValue(bucket, currentRatioPct, version)}; Path=/; Max-Age=${maxAge}; Domain=${hostname}; SameSite=Lax`,
		);
	}

	return res;
}

/**
 * A `TransformStream` that rewrites every occurrence of `search` in a UTF-8 text
 * stream, without ever holding the whole body in memory.
 *
 * Two hazards it exists to handle:
 *
 * - **A match straddling a chunk boundary.** Each pass holds back the last
 *   `search.length - 1` characters and prepends them to the next chunk. The
 *   held-back slice is taken from the RAW input, never from already-replaced
 *   output — otherwise a replacement ending in a prefix of `search` could join
 *   the next chunk and be replaced a second time.
 * - **A multi-byte character split across chunks.** `TextDecoder` with
 *   `{ stream: true }` carries the partial code point across `decode` calls.
 *
 * Peak memory is one chunk plus `search.length - 1` characters, not the body.
 */
export function createReplaceStream(search: string, replace: string): TransformStream<Uint8Array, Uint8Array> {
	const decoder = new TextDecoder("utf-8");
	const encoder = new TextEncoder();
	if (!search) return new TransformStream<Uint8Array, Uint8Array>();
	const keep = search.length - 1;
	let tail = "";

	return new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			const buffer = tail + decoder.decode(chunk, { stream: true });
			// Consume complete matches first (left to right, non-overlapping — same
			// as replaceAll), then hold back only the last `search.length - 1` chars
			// of what follows the last match: a not-yet-complete match can only
			// start there. Cutting before consuming matches can slice a complete,
			// self-overlapping match ("aaa" in "xaaaa") in half.
			let end = 0;
			for (let i = buffer.indexOf(search); i !== -1; i = buffer.indexOf(search, end)) {
				end = i + search.length;
			}
			const cut = Math.max(end, buffer.length - keep);
			tail = buffer.slice(cut);
			const head = buffer.slice(0, cut);
			if (head) controller.enqueue(encoder.encode(head.replaceAll(search, replace)));
		},
		flush(controller) {
			const rest = tail + decoder.decode();
			if (rest) controller.enqueue(encoder.encode(rest.replaceAll(search, replace)));
		},
	});
}

/**
 * Proxy a request to the fallback origin with full hostname rewriting.
 *
 * Rewrites:
 * 1. URL hostname → fallback origin
 * 2. Set-Cookie Domain → real hostname
 * 3. Body text: fallback hostname → real hostname (for Fresh partial URLs)
 * 4. Location header → real hostname
 *
 * **`redirect: "manual"` is critical.** The request body is forwarded as a
 * stream (`duplex: "half"`) and is consumed by this first fetch. If the
 * upstream returns a 301/302 and we let CF auto-follow, the runtime would
 * try to replay the request and throw `Cannot reconstruct a Request with
 * a used body.` Instead we forward the 3xx response to the client so the
 * client (browser/curl) follows it on its own. The Location header is
 * rewritten below so the next hop targets the real hostname.
 */
export async function proxyToFallback(
	request: Request,
	url: URL,
	fallbackOrigin: string,
): Promise<Response> {
	const target = new URL(url.toString());
	target.hostname = fallbackOrigin;

	// Strip hop-by-hop headers + Host before forwarding. Without this the
	// upstream may close the connection (Connection: close) or get confused
	// by Transfer-Encoding/Upgrade meant for the original CF↔client hop.
	const headers = new Headers();
	for (const [key, value] of request.headers.entries()) {
		const lk = key.toLowerCase();
		if (lk === "host") continue;
		if (HOP_BY_HOP_HEADERS.has(lk)) continue;
		headers.set(key, value);
	}
	headers.set("x-forwarded-host", url.hostname);

	const init: RequestInit = {
		method: request.method,
		headers,
		redirect: "manual",
	};
	if (request.method !== "GET" && request.method !== "HEAD") {
		init.body = request.body;
		// @ts-expect-error -- needed for streaming body in Workers
		init.duplex = "half";
	}
	const response = await fetch(target.toString(), init);

	const ct = response.headers.get("content-type") ?? "";
	const isText =
		ct.includes("text/") || ct.includes("json") || ct.includes("javascript");

	// Only rewrite text bodies on 2xx successful responses. Reading
	// `response.text()` on a 3xx (forwarded redirect) or binary response
	// would consume the stream needlessly and could throw on non-text
	// content. The Location header is rewritten separately further down.
	let body: BodyInit | null = response.body;
	let rewrote = false;
	if (
		isText &&
		response.body &&
		response.status >= 200 &&
		response.status < 300 &&
		fallbackOrigin.length > 0
	) {
		// Streamed, not buffered. `response.text()` held the entire body as a
		// JS string (two bytes per character) plus the replaced copy — multiple
		// megabytes of a 128MB isolate budget for a hostname substitution.
		body = response.body.pipeThrough(createReplaceStream(fallbackOrigin, url.hostname));
		rewrote = true;
	}

	const rewritten = new Response(body, response);

	// The rewrite changes the body length, so the upstream `content-length` is
	// now a lie — and a streamed body has no length to state. (This was already
	// wrong on the buffered path; it just never had to be chunked.)
	if (rewrote) rewritten.headers.delete("content-length");

	const setCookies = response.headers.getSetCookie?.() ?? [];
	if (setCookies.length > 0) {
		rewritten.headers.delete("set-cookie");
		for (const cookie of setCookies) {
			rewritten.headers.append(
				"set-cookie",
				cookie.replace(
					new RegExp(
						`Domain=\\.?${fallbackOrigin.replace(/\./g, "\\.")}`,
						"gi",
					),
					`Domain=.${url.hostname}`,
				),
			);
		}
	}

	const location = response.headers.get("location");
	if (location?.includes(fallbackOrigin)) {
		rewritten.headers.set(
			"location",
			location.replaceAll(fallbackOrigin, url.hostname),
		);
	}

	return rewritten;
}

// ---------------------------------------------------------------------------
// Main wrapper
// ---------------------------------------------------------------------------

/**
 * Wrap a Deco worker entry with A/B testing support.
 *
 * Reads config from Cloudflare KV by hostname, assigns buckets,
 * and proxies fallback traffic to the legacy origin.
 *
 * When no KV binding is available or no config exists for the hostname,
 * all traffic goes directly to the inner handler (no A/B).
 */
/**
 * A hostname's config (or its absence) is kept in the isolate, then taken from
 * the data center's copy, then read from KV. Without them every request pays a
 * KV read, and a host with no config pays a miss on every one, for a value that
 * changes when someone edits an A/B ratio. An edit reaches every isolate within
 * the three added up (30 s + 60 s + KV's own 30 s).
 */
const SITE_CONFIG_MEMO_MS = 30_000;
const SITE_CONFIG_SHARED_MS = 60_000;
const SITE_CONFIG_KV_CACHE_TTL_S = 30;
/** How long one request has to refresh it before another tries. */
const SITE_CONFIG_REFRESH_MS = 5_000;

// Keyed by the binding, which is one object per isolate, so two namespaces
// (and two tests) never share entries.
const siteConfigs = new WeakMap<
	KVNamespace,
	Map<string, { value: SiteConfig | null; expiresAt: number; kvReadAt: number }>
>();

async function readSiteConfig(
	kv: KVNamespace,
	hostname: string,
	env: Record<string, unknown>,
	kvBinding: string,
	ctx?: WorkerExecutionContext,
): Promise<SiteConfig | null> {
	let byHost = siteConfigs.get(kv);
	if (!byHost) {
		byHost = new Map();
		siteConfigs.set(kv, byHost);
	}
	const cached = byHost.get(hostname);
	const now = Date.now();
	if (cached && now < cached.expiresAt) return cached.value;
	let kvReadAt = cached?.kvReadAt ?? 0;
	// An isolate that sat idle may hold a value from long ago: that one is not served.
	const expiredAt = cached?.expiresAt ?? 0;
	const usable =
		now - expiredAt < SITE_CONFIG_REFRESH_MS || now - kvReadAt < SITE_CONFIG_SHARED_MS ? cached : undefined;
	// The others keep the old value while this request reads, instead of all reading.
	if (usable) usable.expiresAt = now + SITE_CONFIG_REFRESH_MS;
	const site = env.DECO_SITE_NAME;
	// A failed read throws as before and is not remembered.
	const read = await readShared({
		// Workers on one zone share the cache: without a site name and secret, no sharing.
		key: typeof site === "string" && site ? [site, "ab", kvBinding, hostname] : null,
		secret: env[SHARED_SECRET_ENV],
		ttlMs: SITE_CONFIG_SHARED_MS,
		// Where the shared copy never lands, an isolate still reads KV once a minute.
		allowLoad: !usable || now - kvReadAt >= SITE_CONFIG_SHARED_MS,
		load: async () => {
			const config = await kv.get<SiteConfig>(hostname, {
				type: "json",
				cacheTtl: SITE_CONFIG_KV_CACHE_TTL_S,
			});
			kvReadAt = now;
			return config === null ? null : JSON.stringify(config);
		},
		waitUntil: ctx?.waitUntil ? (p) => ctx.waitUntil(p) : undefined,
	}).catch((error: unknown) => {
		if (usable) usable.expiresAt = expiredAt;
		throw error;
	});
	const value = read
		? read.value === null
			? null
			: (JSON.parse(read.value) as SiteConfig)
		: (usable?.value ?? null);
	byHost.set(hostname, { value, expiresAt: now + SITE_CONFIG_MEMO_MS, kvReadAt });
	return value;
}

export function withABTesting(
	handler: WorkerHandler,
	config: ABTestConfig = {},
): WorkerHandler {
	const {
		kvBinding = "SITES_KV",
		cookieName = "_deco_bucket",
		cookieMaxAge = 60 * 60 * 24 * 365,
		circuitBreaker = true,
		shouldBypassAB,
		preHandler,
	} = config;

	return {
		async fetch(
			request: Request,
			env: Record<string, unknown>,
			ctx: WorkerExecutionContext,
		): Promise<Response> {
			const url = new URL(request.url);

			// Pre-handler (e.g. CMS redirects) — runs before A/B
			if (preHandler) {
				const pre = await preHandler(request, url);
				if (pre) return pre;
			}

			const kv = env[kvBinding] as KVNamespace | undefined;
			if (!kv) {
				return handler.fetch(request, env, ctx);
			}

			const siteConfig = await readSiteConfig(
				kv,
				url.hostname,
				env,
				kvBinding,
				ctx,
			);
			if (!siteConfig?.fallbackOrigin) {
				return handler.fetch(request, env, ctx);
			}

			// Bypass A/B for certain paths (e.g. checkout, API)
			if (shouldBypassAB?.(request, url)) {
				return handler.fetch(request, env, ctx);
			}

			const ratio = siteConfig.abTest?.ratio ?? 0;
			const splitVersion = siteConfig.abTest?.version;
			const bucket = getStableBucket(request, ratio, url, cookieName, splitVersion);

			// Tee the request so the outer `catch` below can still pass the
			// original (with body intact) to `handler.fetch` if proxyToFallback
			// somehow throws after consuming the body. `Request.clone()` is
			// safe in CF Workers — it tees the underlying stream.
			const fallbackRequest = request.clone();

			try {
				if (bucket === "fallback") {
					const response = await proxyToFallback(
						fallbackRequest,
						url,
						siteConfig.fallbackOrigin,
					);
					return tagBucket(
						response,
						bucket,
						url.hostname,
						request,
						ratio,
						cookieName,
						cookieMaxAge,
						splitVersion,
					);
				}

				// Worker bucket
				try {
					const response = await handler.fetch(request, env, ctx);
					return tagBucket(
						response,
						bucket,
						url.hostname,
						request,
						ratio,
						cookieName,
						cookieMaxAge,
						splitVersion,
					);
				} catch (err) {
					if (!circuitBreaker) throw err;
					console.error(
						"[A/B] Worker error, circuit breaker → fallback:",
						err,
					);
					// Use the teed clone — handler.fetch above may have already
					// consumed the original request body before throwing.
					const response = await proxyToFallback(
						fallbackRequest,
						url,
						siteConfig.fallbackOrigin,
					);
					return tagBucket(
						response,
						"fallback",
						url.hostname,
						request,
						ratio,
						cookieName,
						cookieMaxAge,
						splitVersion,
					);
				}
			} catch (err) {
				console.error(
					"[A/B] Fatal proxy error, passing through to handler:",
					err,
				);
				return handler.fetch(request, env, ctx);
			}
		},
	};
}
