/**
 * VTEX app module — standard autoconfig contract.
 *
 * Exports `configure` following the AppModContract pattern.
 * The framework's `autoconfigApps()` calls these generically.
 *
 * @example
 * ```ts
 * import * as vtexApp from "@decocms/apps/vtex/mod";
 *
 * const app = await vtexApp.configure(blocks.vtex, resolveSecret);
 * if (app) {
 *   // app.manifest, app.state, app.middleware are available
 * }
 * ```
 */

import type { AppDefinition, AppMiddleware, ResolveSecretFn } from "@decocms/apps-commerce/app-types";
import type { Secret } from "@decocms/apps-website/mod";
import { configureVtex, type VtexConfig } from "./client";
import manifest from "./manifest.gen";
import { extractVtexContext, propagateISCookies, vtexCacheControl } from "./middleware";
import { registerVtexSchemas } from "./schemas";

// -------------------------------------------------------------------------
// CMS Props (mirrors deco-cx/apps/vtex/mod.ts)
// -------------------------------------------------------------------------

/** @title VTEX */
export interface Props {
	/**
	 * @description VTEX Account name
	 */
	account: string;

	/**
	 * @title Public store URL
	 * @description Domain registered on License Manager (e.g. secure.mystore.com.br)
	 */
	publicUrl: string;

	/** @title App Key */
	appKey?: Secret;

	/**
	 * @title App Token
	 * @format password
	 */
	appToken?: Secret;

	/**
	 * @title Default Sales Channel
	 * @deprecated
	 */
	salesChannel?: string;

	/**
	 * @title Set Refresh Token
	 * @default false
	 */
	setRefreshToken?: boolean;

	defaultSegment?: Record<string, unknown>;

	usePortalSitemap?: boolean;

	/**
	 * @hide true
	 * @default vtex
	 */
	platform?: "vtex";

	advancedConfigs?: {
		doNotFetchVariantsForRelatedProducts?: boolean;
		removeUTMFromCacheKey?: boolean;
		/**
		 * @title Invalid ?page= is not found
		 * @description A listing URL whose ?page= names no page (0, -1, abc) renders the PLP's not-found state instead of page 1, as on Deco for Fresh. The PLP section must answer that state with a 404 status, or it becomes a soft 404.
		 * @default false
		 */
		invalidPageNotFound?: boolean;
	};

	/** @title Cached Search Terms */
	cachedSearchTerms?: {
		terms?: unknown;
		extraTerms?: string[];
	};
}

export type { Secret };

// -------------------------------------------------------------------------
// State
// -------------------------------------------------------------------------

export interface VtexState {
	config: VtexConfig;
}

// -------------------------------------------------------------------------
// Middleware
// -------------------------------------------------------------------------

export const vtexMiddleware: AppMiddleware = async (request, next) => {
	const ctx = extractVtexContext(request);
	const response = await next();

	// This middleware wraps the framework's whole edge-cache layer, so it is the
	// LAST writer of Cache-Control — including on a cache HIT. It used to
	// overwrite unconditionally, which downgraded a home page the cache layer had
	// resolved as `s-maxage=900` to vtexCacheControl's generic `s-maxage=60`.
	//
	// Now it only speaks up for the case it actually knows better about: a
	// personalized request, which must not be cached anywhere. And when it does,
	// it clears CDN-Cache-Control too — otherwise a response can go out as
	// `Cache-Control: private, no-store` alongside `CDN-Cache-Control: public,
	// max-age=300`, and Cloudflare gives the CDN header precedence. Same pairing
	// the worker's own bypasses use, and utils/proxy.ts's hardenProxyCacheHeaders.
	if (ctx.isLoggedIn || ctx.hasCustomPricing) {
		response.headers.set("Cache-Control", vtexCacheControl(ctx));
		response.headers.delete("CDN-Cache-Control");
	}

	propagateISCookies(ctx, response);
	return response;
};

// -------------------------------------------------------------------------
// Configure
// -------------------------------------------------------------------------

/**
 * Configure the VTEX app from CMS block data.
 * Returns an AppDefinition or null if required fields are missing.
 */
export async function configure(
	// biome-ignore lint/suspicious/noExplicitAny: block data comes from CMS with no fixed schema
	block: any,
	resolveSecret: ResolveSecretFn,
): Promise<AppDefinition<VtexState> | null> {
	if (!block?.account) return null;

	// Real props schemas for the admin meta — must be in place before
	// setupApps() auto-registers the __resolveType-only stubs.
	registerVtexSchemas();

	const appKey = await resolveSecret(block.appKey, "VTEX_APP_KEY");
	const appToken = await resolveSecret(block.appToken, "VTEX_APP_TOKEN");

	const config: VtexConfig = {
		account: block.account,
		publicUrl: block.publicUrl,
		salesChannel: block.salesChannel || "1",
		locale: block.locale || block.defaultLocale,
		appKey: appKey ?? undefined,
		appToken: appToken ?? undefined,
		country: block.country,
		domain: block.domain,
		invalidPageNotFound: block.advancedConfigs?.invalidPageNotFound === true,
	};

	// Bridge: maintain global singleton for backward compat
	configureVtex(config);

	return {
		name: "vtex",
		manifest,
		state: { config },
		middleware: vtexMiddleware,
		// Loaders/actions that run with the store's appKey/appToken and take a
		// caller-chosen identity selector. Over the unauthenticated `/deco/invoke`
		// (and `/deco/render` / deferred `/_serverFn`) surface these are a BOLA:
		// the identity comes from the store credential, not the caller's session,
		// so request input picks whose data is returned. Server-side code (SSR
		// loaders, the sanctioned `invoke.gen.ts` server fns) still calls them by
		// direct import — only the untrusted resolve/dispatch path is refused.
		//
		//   - `vtex/actions/masterData`: generic Master Data CRUD; a caller-chosen
		//     entity dumps PII (e.g. `searchDocumentsFull({ acronym: "CL" })`).
		//   - `vtex/loaders/profile/getProfileByEmail`: returns a checkout profile
		//     for ANY e-mail (name, address book, masked CPF/phone) with no auth.
		//   - `vtex/loaders/profile/getCurrentProfile`: full profile for a cookie;
		//     only the owner's data, but still PII — keep it off the public door.
		//   - `vtex/loaders/orders`: order history/detail keyed by caller-supplied
		//     `clientEmail`/`orderId` (listOrders, getOrderById, getOrderPlaced).
		//
		// Same policy as PRIVILEGED_ACTIONS in blocks-cli's generate-invoke.ts.
		// Note: `vtex/loaders/address/getAddressByPostalCode` (public CEP lookup)
		// and `vtex/loaders/profile/passwordLastUpdate` are deliberately NOT here
		// — they are client-callable and expose no third-party PII.
		serverOnly: [
			"vtex/actions/masterData",
			"vtex/loaders/profile/getProfileByEmail",
			"vtex/loaders/profile/getCurrentProfile",
			"vtex/loaders/orders",
		],
	};
}

/** Placeholder preview for CMS editor — evolves when admin supports it. */
export const preview = undefined;

/** Default export for schema generation and Deno-style app bridges. */
export default function VTEX(_props: Props) {
	return { state: _props };
}
