/**
 * App system integration pipeline.
 *
 * Consumes AppDefinition objects from @decocms/apps and automates:
 * 1. Invoke handler registration (from manifest + explicit handlers)
 * 2. Section registration (when manifest.sections is available)
 * 3. App middleware registration (with state injection into RequestContext)
 *
 * @example
 * ```ts
 * import { setupApps } from "@decocms/start/sdk/setupApps";
 * import * as vtexApp from "@decocms/apps/vtex/mod";
 * import * as resendApp from "@decocms/apps/resend/mod";
 *
 * const vtex = await vtexApp.configure(blocks["deco-vtex"], resolveSecret);
 * const resend = await resendApp.configure(blocks["deco-resend"], resolveSecret);
 *
 * await setupApps([vtex, resend].filter(Boolean));
 * ```
 */

import {
  clearAppServerOnlyKeys,
  markAppServerOnlyKeys,
  registerInvokeHandlers,
  unregisterInvokeHandler,
} from "../admin/invoke";
import {
  getRegisteredCommerceLoader,
  registerSections,
  registerCommerceLoaders,
  unregisterCommerceLoader,
} from "@decocms/blocks/cms";
import { RequestContext } from "@decocms/blocks/sdk/requestContext";

// ---------------------------------------------------------------------------
// Types — mirrors @decocms/apps/commerce/app-types without importing it
// ---------------------------------------------------------------------------

export interface AppManifest {
  name: string;
  loaders: Record<string, Record<string, unknown>>;
  actions: Record<string, Record<string, unknown>>;
  sections?: Record<string, () => Promise<any>>;
}

export interface AppMiddleware {
  (request: Request, next: () => Promise<Response>): Promise<Response>;
}

export interface AppDefinition<TState = unknown> {
  name: string;
  manifest: AppManifest;
  state: TState;
  middleware?: AppMiddleware;
  dependencies?: AppDefinition[];
  /**
   * Manifest keys that must never be callable over HTTP (`/deco/invoke`,
   * single or batch). Either a module key (`"vtex/actions/masterData"`, covers
   * every export) or a full handler key (`"vtex/actions/masterData/getDocument"`).
   * They stay available to server-side code: CMS `__resolveType` resolution
   * and the in-process `ctx.invoke` proxy. Use for generic, privileged
   * operations (e.g. Master Data CRUD with a caller-chosen entity) that run
   * with the app's credentials and have no per-caller authorization.
   */
  serverOnly?: string[];
}

/**
 * Extended definition with optional explicit handlers.
 * autoconfigApps() attaches mod.handlers here before calling setupApps().
 */
export interface AppDefinitionWithHandlers<TState = unknown>
  extends AppDefinition<TState> {
  /** Pre-wrapped handlers from the app's mod.ts (e.g. unwrapped VTEX actions). */
  handlers?: Record<string, (props: any, request: Request) => Promise<any>>;
}

// ---------------------------------------------------------------------------
// App middleware registry
// ---------------------------------------------------------------------------

/** Per-app state entries — injected into RequestContext.bag on every request. */
const appStates: Array<{ name: string; state: unknown }> = [];

const appMiddlewares: Array<{
  name: string;
  middleware: AppMiddleware;
}> = [];

/**
 * Invoke keys this module added to the handler registry (first-wins, so a key
 * a site registered first is never ours). Re-init removes only these, so site
 * handlers registered with registerInvokeHandlers() survive it (blocks#866).
 */
const appInvokeKeys = new Set<string>();

function clearAppInvokeHandlers() {
  for (const key of appInvokeKeys) unregisterInvokeHandler(key);
  appInvokeKeys.clear();
  clearAppServerOnlyKeys();
}

/**
 * Commerce loaders this module wrote, with the exact function written, so
 * re-init can tell an app-owned entry from one a site has overridden since
 * (registerCommerceLoaders is last-wins).
 */
const appCommerceLoaders = new Map<string, unknown>();

/**
 * Keys a site overrode after setupApps registered them. setupApps never deletes
 * or re-registers these, so the site's loader keeps winning across re-inits
 * (blocks#866).
 */
const siteOverriddenCommerceKeys = new Set<string>();

function clearAppCommerceLoaders() {
  for (const [key, fn] of appCommerceLoaders) {
    if (getRegisteredCommerceLoader(key) === fn) {
      unregisterCommerceLoader(key);
    } else {
      siteOverriddenCommerceKeys.add(key);
    }
  }
  appCommerceLoaders.clear();
  // A key the site has since removed is no longer an override.
  for (const key of siteOverriddenCommerceKeys) {
    if (getRegisteredCommerceLoader(key) === undefined) {
      siteOverriddenCommerceKeys.delete(key);
    }
  }
}

function registerAppInvokeHandlers(
  handlers: Record<string, (props: any, req: Request) => Promise<any>>,
) {
  for (const key of registerInvokeHandlers(handlers)) appInvokeKeys.add(key);
}

function registerAppState(name: string, state: unknown) {
  appStates.push({ name, state });
}

export function registerAppMiddleware(
  name: string,
  mw: AppMiddleware,
) {
  appMiddlewares.push({ name, middleware: mw });
}

/**
 * Clear all registrations. Called before re-running setupApps()
 * on admin hot-reload to prevent duplicate middleware/state entries.
 */
function clearRegistrations() {
  appStates.length = 0;
  appMiddlewares.length = 0;
}

/**
 * Returns a chained middleware that runs all registered app middlewares.
 * The site wires this into its own createMiddleware() chain.
 *
 * Before running app middlewares, all app states are injected into
 * RequestContext.bag so loaders can access them via getAppState().
 *
 * Returns undefined if no app states or middlewares were registered.
 */
export function getAppMiddleware(): AppMiddleware | undefined {
  if (appStates.length === 0 && appMiddlewares.length === 0) return undefined;

  return async (request, next) => {
    // Inject all app states into RequestContext bag
    for (const { name, state } of appStates) {
      RequestContext.setBag(`app:${name}:state`, state);
    }

    // Chain app middlewares (first registered runs outermost)
    if (appMiddlewares.length === 0) return next();
    const run = async (i: number): Promise<Response> => {
      if (i >= appMiddlewares.length) return next();
      return appMiddlewares[i].middleware(request, () => run(i + 1));
    };
    return run(0);
  };
}

// ---------------------------------------------------------------------------
// Dependency flattening
// ---------------------------------------------------------------------------

/**
 * Topological sort: dependencies before parents.
 * Combined with first-wins registration in registerInvokeHandlers,
 * this means parent apps can override handlers from their dependencies
 * by providing explicit `handlers` (registered before manifest flatten).
 */
function flattenDependencies(apps: AppDefinition[]): AppDefinition[] {
  const seen = new Set<string>();
  const result: AppDefinition[] = [];

  function visit(app: AppDefinition) {
    if (seen.has(app.name)) return;
    seen.add(app.name);
    if (app.dependencies) {
      for (const dep of app.dependencies) visit(dep);
    }
    result.push(app);
  }

  for (const app of apps) visit(app);
  return result;
}

/**
 * Register handlers into the commerce-loaders map used by the CMS resolve path
 * (src/cms/resolve.ts). Tracks what it wrote so clearAppCommerceLoaders() can
 * revert it on re-init without clobbering loaders a site registered or
 * overrode. Keys a site overrode are skipped.
 *
 * CommerceLoader receives `(props)` only. The admin invoke path passes
 * `(props, req)`; here `req` is undefined. Handlers that need `req` should
 * rely on RequestContext instead of a positional argument.
 */
function registerAppCommerceHandlers(
  handlers: Record<string, (props: any, req: Request) => Promise<any>>,
) {
  const entries: Record<string, (props: any) => Promise<any>> = {};
  for (const [key, handler] of Object.entries(handlers)) {
    if (siteOverriddenCommerceKeys.has(key)) continue;
    const loader = (props: any) => handler(props, undefined as unknown as Request);
    entries[key] = loader;
    appCommerceLoaders.set(key, loader);
  }
  if (Object.keys(entries).length > 0) registerCommerceLoaders(entries);
}

// ---------------------------------------------------------------------------
// Main pipeline
// ---------------------------------------------------------------------------

/**
 * Initialize apps from their AppDefinitions.
 *
 * Call once in setup.ts after configuring apps via their mod.configure().
 * Handles: invoke handler registration, section registration, middleware setup.
 */
export async function setupApps(
  apps: Array<AppDefinitionWithHandlers | AppDefinition>,
): Promise<void> {
  if (typeof document !== "undefined") return; // server-only

  // Clear previous registrations (safe for hot-reload via onChange)
  // Only app-owned entries are removed: handlers and loaders the site
  // registered after autoconfigApps() must survive the per-isolate
  // reconfigureAppsOnce() (blocks#866).
  clearRegistrations();
  clearAppInvokeHandlers();
  clearAppCommerceLoaders();

  for (const app of flattenDependencies(apps as AppDefinition[])) {
    const appWithHandlers = app as AppDefinitionWithHandlers;

    // Server-only entries are module keys or full handler keys; tolerate a
    // `.ts`/`.tsx` suffix or trailing `/` in what the app wrote, since a
    // non-matching entry would silently leave the handler exposed.
    const serverOnly = (app.serverOnly ?? []).map((entry) =>
      entry.replace(/\/+$/, "").replace(/\.tsx?$/, "")
    );
    const isServerOnly = (key: string) => {
      const k = key.replace(/\.tsx?$/, "");
      return serverOnly.some((entry) => k === entry || k.startsWith(`${entry}/`));
    };

    // 1. Register explicit handlers (pre-unwrapped by the app, e.g. resend)
    //    These also go into the commerce-loaders map so the CMS resolve path
    //    (src/cms/resolve.ts) can dispatch to them by __resolveType.
    if (appWithHandlers.handlers) {
      markAppServerOnlyKeys(
        Object.keys(appWithHandlers.handlers).filter(isServerOnly),
      );
      registerAppInvokeHandlers(appWithHandlers.handlers);
      registerAppCommerceHandlers(appWithHandlers.handlers);
    }

    // 2. Flatten manifest modules → individual invoke handlers.
    //
    //   Convention (mirrors legacy deco-cx/apps):
    //     - `default` export is registered at the moduleKey itself.
    //         shopify/loaders/ProductList.ts (default) → key "shopify/loaders/ProductList"
    //     - Named function exports are registered at `${moduleKey}/${fnName}`.
    //         vtex/actions/checkout.ts ({ getOrCreateCart, addItemsToCart })
    //         → keys "vtex/actions/checkout/getOrCreateCart", ".../addItemsToCart"
    //     - Each key also gets a `.ts` sibling for callers that include the
    //       extension (admin invoke path, some __resolveType producers).
    for (const category of ["loaders", "actions"] as const) {
      const modules = app.manifest[category];
      if (!modules) continue;

      for (const [moduleKey, moduleExports] of Object.entries(modules)) {
        const exports = moduleExports as Record<string, unknown>;

        for (const [fnName, fn] of Object.entries(exports)) {
          if (typeof fn !== "function") continue;
          const key = fnName === "default"
            ? moduleKey
            : `${moduleKey}/${fnName}`;
          // Still registered (server-side resolve + in-process ctx.invoke need
          // it), but refused when a request names it (HTTP /deco/invoke,
          // preview/render input).
          if (isServerOnly(key)) {
            markAppServerOnlyKeys([key]);
          }
          const handler = (props: any, req: Request) =>
            (fn as Function)(props, req);
          registerAppInvokeHandlers({
            [key]: handler,
            [`${key}.ts`]: handler,
          });
          registerAppCommerceHandlers({
            [key]: handler,
            [`${key}.ts`]: handler,
          });
        }
      }
    }

    // 3. Register sections from manifest (future — when apps export sections)
    if (app.manifest.sections) {
      registerSections(
        app.manifest.sections as Record<string, () => Promise<any>>,
      );
    }

    // 4. Always register app state (so getAppState() works for all apps)
    registerAppState(app.name, app.state);

    // 5. Register middleware (optional — not all apps have middleware)
    if (app.middleware) {
      registerAppMiddleware(app.name, app.middleware);
    }
  }
}
