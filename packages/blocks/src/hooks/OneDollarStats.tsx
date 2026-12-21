/**
 * OneDollarStats — deco's lightweight in-house analytics.
 *
 * Posts pageviews (initial load + SPA navigations) and forwards DECO
 * events to the lilstts collector. These are the pageviews deco bills by,
 * so a site without them is invisible to billing.
 *
 * On TanStack, prefer letting the framework mount it:
 *
 * ```tsx
 * <DecoRootLayout siteName="…" oneDollarStats />
 * ```
 *
 * Mounting it by hand still works exactly as before:
 *
 * ```tsx
 * <DecoRootLayout … >
 *   <OneDollarStats />
 * </DecoRootLayout>
 * ```
 *
 * If a site does both, the hand-mounted one renders nothing (see
 * {@link OneDollarStatsMountedByLayout}), so there is one tracker tag and one
 * pageview per navigation.
 *
 * The component is env-gated and self-mounting — no CMS wiring needed.
 *
 * ## Why it lives in `@decocms/blocks`
 *
 * It used to live in `@decocms/apps-website`, which still re-exports it from
 * `components/OneDollarStats`, so existing imports keep working and resolve to
 * this very module. It moved for the same reason `Stats` did: `DecoRootLayout`
 * can mount it now, and `@decocms/tanstack` importing from an apps package
 * would add an edge to a dependency graph this repo keeps one-way on purpose.
 * Being one module is also what makes the double-mount guard work — the
 * layout's context and a site's `<OneDollarStats />` are the same symbols.
 *
 * The environment is read at render, not at import (same fix as `Stats`,
 * #780): `DecoRootLayout` now imports this module, so it reaches every
 * TanStack client bundle, and `process` does not exist in a browser unless the
 * bundler provides it. The values read are the same as before.
 *
 * ## Why this design
 *
 * 1. **We own pageviews.** The lilstts SDK has its own auto-pageview path
 *    (driven by `history.pushState` wrapping). We disable it via
 *    `data-autocollect="false"` and call `window.stonks.view(flags)`
 *    ourselves. This is the only way to attach `deco_segment` cookie
 *    flags to pageviews — the SDK's auto-path doesn't know about them.
 *
 * 2. **`useEffect` for client logic.** All side-effects (initial pageview,
 *    pushState wrap, DECO event subscribe) run inside a `useEffect`,
 *    which fires after hydration. By then `<ScriptOnce>` in
 *    `DecoRootLayout` has bootstrapped `window.DECO.events`. The SDK
 *    `<script>` (rendered as a sibling) is `async`, so `window.stonks`
 *    may or may not exist yet — see (4) and (5). No inline
 *    `dangerouslySetInnerHTML` snippet, no fragile script-execution-order
 *    dependency.
 *
 * 3. **Module-level guards.** `window.DECO.events.subscribe()` returns no
 *    unsubscribe handle, so we cannot clean up on unmount. We use a
 *    module-level `initialized` flag to ensure init runs exactly once
 *    per page lifetime, surviving HMR and React StrictMode double-mount.
 *
 * 4. **Bounded readiness polling.** `window.stonks` and `window.DECO`
 *    might not be ready the instant our effect fires (race with script
 *    load). We poll every 50 ms for up to 10 s. Production: resolves
 *    within one tick.
 *
 * 5. **The tracker `<script>` is `async`, never `defer`.** A third-party
 *    analytics tag must not be able to hold the host page's lifecycle
 *    hostage: with `defer`, an unreachable `s.lilstts.com` (adblock,
 *    blocked route, DNS/CDN outage) delays DOMContentLoaded/load until
 *    the TCP timeout — a real client saw the browser spin for ~5 min
 *    with the page already painted. `async` is non-blocking for both
 *    parsing and DOMContentLoaded. Because the tracker can then resolve
 *    at any point, the first pageview is fired from whichever comes
 *    first: the readiness poll, or the tracker's own `load` event
 *    (which also covers a tracker that arrives after the 10 s poll
 *    window closes). See `deco-cx/apps@e0af145` for the Fresh-side fix.
 *
 * ## Behavioural parity vs Fresh `deco-cx/apps`
 *
 * Mirrors the Path B snippet (`analytics/loaders/OneDollarScript.ts`):
 * unconditional first pageview with flag enrichment, SPA nav tracking,
 * and DECO event forwarding. Diverges from the Fresh component variant
 * (which depended on a synthesised `{ name: "deco" }` event from
 * `Events.tsx`'s subscribe-replay — no equivalent in TanStack).
 *
 * `pageId` enrichment is intentionally dropped — no admin dashboard
 * consumes it. Add later if a flag-segmented dashboard needs it.
 */

import { createContext, type ReactNode, useContext, useEffect } from "react";
import { markOneDollarStatsRendered } from "../sdk/pageviewGuard";

declare global {
	interface Window {
		stonks?: {
			view?: (params?: Record<string, string | boolean | number>) => void;
			event?: (name: string, params?: Record<string, string | boolean | number>) => void;
		};
	}
}

export interface Props {
	/** lilstts collector URL. Defaults to {@link DEFAULT_COLLECTOR_ADDRESS}. */
	collectorAddress?: string;
	/** lilstts static script URL. Defaults to {@link DEFAULT_ANALYTICS_SCRIPT_URL}. */
	staticScriptUrl?: string;
}

/** DOM id of the tracker `<script>`; we listen to its `load` event. */
const TRACKER_ID = "onedollarstats-tracker";

export const DEFAULT_COLLECTOR_ADDRESS = "https://d.lilstts.com/events";
export const DEFAULT_ANALYTICS_SCRIPT_URL = "https://s.lilstts.com/deco.js";

/**
 * True below a layout that renders its own tracker (`DecoRootLayout` with
 * `oneDollarStats`). A hand-mounted `<OneDollarStats />` under it then renders
 * nothing, so a site that both passes the flag and still mounts the component
 * gets ONE tracker tag and one pageview per navigation, not two.
 *
 * A context rather than a scan of the layout's `children`: it holds at any
 * depth (a site may mount the component inside its own wrapper), and it is
 * decided the same way on the server and during hydration.
 */
const MountedByLayoutContext = createContext(false);

/**
 * Wrap a layout's subtree in this when the layout renders
 * {@link FrameworkOneDollarStats} itself. Framework-internal; sites never need it.
 */
export function OneDollarStatsMountedByLayout({ children }: { children?: ReactNode }) {
	return <MountedByLayoutContext.Provider value={true}>{children}</MountedByLayoutContext.Provider>;
}

/**
 * Set `ONEDOLLAR_ENABLED=false` on the Worker to disable. Default: enabled.
 * Matches the Fresh-side Deno env contract.
 */
function OneDollarStats(props: Props) {
	// The layout already renders the tracker — see MountedByLayoutContext.
	if (useContext(MountedByLayoutContext)) return null;
	return <OneDollarStatsTag {...props} />;
}

/**
 * The tracker as a layout mounts it: the same tag, without the yield to a
 * layout above it (it IS the layout's). Framework-internal.
 */
export function FrameworkOneDollarStats(props: Props) {
	return <OneDollarStatsTag {...props} />;
}

function OneDollarStatsTag({ collectorAddress, staticScriptUrl }: Props) {
	// Read at render, not at import — see the module doc.
	if (process.env.ONEDOLLAR_ENABLED === "false") return null;

	const collector = collectorAddress ?? process.env.ONEDOLLAR_COLLECTOR ?? DEFAULT_COLLECTOR_ADDRESS;
	const staticScript =
		staticScriptUrl ?? process.env.ONEDOLLAR_STATIC_SCRIPT ?? DEFAULT_ANALYTICS_SCRIPT_URL;

	// Server only: tells the runtime "no pageviews" check that this response
	// carries a pageview tracker. A flag write, nothing rendered differently.
	if (typeof window === "undefined") markOneDollarStatsRendered();

	return (
		<>
			<link rel="dns-prefetch" href={collector} />
			<link rel="preconnect" href={collector} crossOrigin="anonymous" />
			<script
				id={TRACKER_ID}
				data-autocollect="false"
				data-hash-routing="true"
				data-url={collector}
				src={staticScript}
				async
			/>
			<OneDollarStatsClient />
		</>
	);
}

/**
 * Client-only side-effects. Mounted as a child of {@link OneDollarStats};
 * does not render any DOM.
 */
function OneDollarStatsClient() {
	useEffect(() => {
		initOneDollarStats();
	}, []);
	return null;
}

// ---------------------------------------------------------------------------
// Module-level state — survives StrictMode double-mount and HMR remounts.
// ---------------------------------------------------------------------------

let initialized = false;
let cachedFlags: Record<string, boolean> | null = null;

interface DecoSegmentCookie {
	active?: string[];
	inactiveDrawn?: string[];
}

/**
 * Read A/B test flags from the `deco_segment` cookie. Cached after first
 * read for the lifetime of the page — flags are baked at request time
 * server-side and don't change mid-session.
 *
 * Exported for testing.
 */
export function readFlagsFromCookie(
	cookieString: string = typeof document !== "undefined" ? document.cookie : "",
): Record<string, boolean> {
	if (cachedFlags && cookieString === (typeof document !== "undefined" ? document.cookie : "")) {
		return cachedFlags;
	}
	const flags: Record<string, boolean> = {};
	try {
		const cookies = parseCookies(cookieString);
		const raw = cookies.deco_segment;
		if (raw) {
			const seg = JSON.parse(decodeURIComponent(atob(raw))) as DecoSegmentCookie;
			for (const name of seg.active ?? []) flags[name] = true;
			for (const name of seg.inactiveDrawn ?? []) flags[name] = false;
		}
	} catch {
		// Malformed cookie — proceed with empty flags rather than crashing analytics.
	}
	cachedFlags = flags;
	return flags;
}

function parseCookies(cookieString: string): Record<string, string> {
	return cookieString.split(";").reduce<Record<string, string>>((acc, c) => {
		const idx = c.indexOf("=");
		if (idx > 0) acc[c.slice(0, idx).trim()] = c.slice(idx + 1).trim();
		return acc;
	}, {});
}

/**
 * Truncate any value to the lilstts payload limit (~1 KB per field).
 * Exported for testing.
 */
export function truncate(v: unknown): string {
	const s = typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v);
	return s.slice(0, 990);
}

/**
 * Poll for a global to become available, then invoke `cb` exactly once.
 * Bounded by `maxAttempts * intervalMs` (default ~10 s). On timeout, no-op.
 */
function whenReady<T>(
	check: () => T | undefined,
	cb: (value: T) => void,
	{ intervalMs = 50, maxAttempts = 200 }: { intervalMs?: number; maxAttempts?: number } = {},
): void {
	const initial = check();
	if (initial !== undefined) {
		cb(initial);
		return;
	}
	let attempts = 0;
	const iv = setInterval(() => {
		attempts++;
		const v = check();
		if (v !== undefined) {
			clearInterval(iv);
			cb(v);
		} else if (attempts >= maxAttempts) {
			clearInterval(iv);
		}
	}, intervalMs);
}

interface DecoEvents {
	subscribe: (fn: (event: { name?: string; params?: Record<string, unknown> } | null | undefined) => void) => void;
}

type StonksView = NonNullable<NonNullable<Window["stonks"]>["view"]>;

function getStonksView(): StonksView | undefined {
	return typeof window.stonks?.view === "function"
		? window.stonks.view.bind(window.stonks)
		: undefined;
}

/**
 * Wire up the analytics integration. Idempotent — only the first call has
 * any effect.
 *
 * @internal exported for tests; do not call from app code.
 */
export function initOneDollarStats(): void {
	if (initialized) return;
	initialized = true;
	// Page-wide as well as module-wide: if a bundle ends up with two copies of
	// this module (two resolved @decocms/blocks versions), only the first one to
	// run wires pageviews, so a page never counts twice.
	if (typeof window !== "undefined") {
		const w = window as Window & { __decoOneDollarStatsInit?: true };
		if (w.__decoOneDollarStatsInit) return;
		w.__decoOneDollarStatsInit = true;
	}

	const flags = readFlagsFromCookie();

	// 1) Initial pageview + SPA nav tracking, with flag enrichment.
	//
	// The tracker is `async`, so `window.stonks` may land before hydration,
	// after it, or after the poll window closes. Two independent triggers,
	// first one wins (`started` guard) — otherwise a slow tracker silently
	// drops the landing pageview, since `data-autocollect="false"` means the
	// SDK will never send one for us.
	let started = false;
	const start = (view: StonksView) => {
		if (started) return;
		started = true;
		view(flags);
		wrapHistoryPushState(() => view(flags));
		addEventListener("popstate", () => view(flags));
	};

	whenReady(getStonksView, start);
	document.getElementById(TRACKER_ID)?.addEventListener(
		"load",
		() => {
			const view = getStonksView();
			if (view) start(view);
		},
		{ once: true },
	);

	// 2) Forward DECO events to stonks.event with flag enrichment.
	whenReady(
		() => {
			// Typed locally: the `window.DECO` global augmentation lives in
			// @decocms/apps-website (components/Analytics), which this package
			// must not import; a second augmentation here would conflict with it.
			const events = (window as unknown as { DECO?: { events?: DecoEvents } }).DECO?.events;
			return typeof events?.subscribe === "function" ? events.subscribe.bind(events) : undefined;
		},
		(subscribe) => {
			subscribe((event: { name?: string; params?: Record<string, unknown> } | null | undefined) => {
				if (!event || !event.name || event.name === "deco") return;
				if (typeof window.stonks?.event !== "function") return;
				const values: Record<string, string | boolean | number> = { ...flags };
				for (const [k, v] of Object.entries(event.params ?? {})) {
					if (v == null) continue;
					values[k] = truncate(v);
				}
				window.stonks.event(event.name, values);
			});
		},
	);
}

/**
 * Wrap `history.pushState` to invoke `onPush` after each call. Idempotent
 * via a marker property on the wrapper. The lilstts SDK installs its own
 * wrapper too — with `data-autocollect="false"` its handler is a no-op,
 * so we don't double-fire.
 */
function wrapHistoryPushState(onPush: () => void): void {
	const ANY_HISTORY = history as History & { __onedollarstats_wrapped?: true };
	if (ANY_HISTORY.__onedollarstats_wrapped) return;
	const original = history.pushState;
	const wrapped = function (this: History, ...args: Parameters<History["pushState"]>): void {
		original.apply(this, args);
		try {
			onPush();
		} catch (err) {
			console.error("[OneDollarStats] pushState handler", err);
		}
	} as History["pushState"];
	(wrapped as unknown as { __onedollarstats_wrapped: true }).__onedollarstats_wrapped = true;
	history.pushState = wrapped;
	ANY_HISTORY.__onedollarstats_wrapped = true;
}

/**
 * @internal — reset module state for tests. NEVER call from app code.
 */
export function __resetForTests(): void {
	initialized = false;
	cachedFlags = null;
	if (typeof window !== "undefined") {
		delete (window as Window & { __decoOneDollarStatsInit?: true }).__decoOneDollarStatsInit;
	}
	if (typeof history !== "undefined") {
		const h = history as History & { __onedollarstats_wrapped?: true };
		delete h.__onedollarstats_wrapped;
	}
}

export default OneDollarStats;
