import { LiveControls, Stats } from "@decocms/blocks/hooks";
import {
  FrameworkOneDollarStats,
  OneDollarStatsMountedByLayout,
  type Props as OneDollarStatsProps,
} from "@decocms/blocks/hooks/OneDollarStats";
import { ANALYTICS_SCRIPT, SPECULATION_DEV_WARN_SCRIPT } from "@decocms/blocks/sdk/analytics";
import { isDevMode } from "@decocms/blocks/sdk/env";
import { getRequestNonce } from "@decocms/blocks/sdk/nonce";
import { HeadContent, ScriptOnce, Scripts, useRouterState } from "@tanstack/react-router";
import { type ReactNode, useEffect } from "react";
import {
  buildSpeculationRules,
  getSpeculationRules,
  type SpeculationRulesConfig,
} from "../sdk/speculationRules";
import { CdnSegmentMarker } from "./CdnSegmentMarker";
import { DraftPreviewIndicator } from "./DraftPreviewIndicator";
import { NavigationProgress } from "./NavigationProgress";
import { PageviewCollectorCheck } from "./PageviewCollectorCheck";
import { StableOutlet } from "./StableOutlet";

declare global {
  interface Window {
    __deco_ready?: boolean;
  }
}

function buildDecoEventsBootstrap(account?: string): string {
  const accountJson = JSON.stringify(account ?? "");
  return `
window.__RUNTIME__ = window.__RUNTIME__ || { account: ${accountJson} };
window.DECO = window.DECO || {};
window.DECO.events = window.DECO.events || {
  _q: [],
  _subs: [],
  dispatch: function(e) {
    this._q.push(e);
    for (var i = 0; i < this._subs.length; i++) {
      try { this._subs[i](e); } catch(err) { console.error('[DECO.events]', err); }
    }
  },
  subscribe: function(fn) {
    this._subs.push(fn);
    for (var i = 0; i < this._q.length; i++) {
      try { fn(this._q[i]); } catch(err) {}
    }
  }
};
window.dataLayer = window.dataLayer || [];
`;
}

export interface DecoRootLayoutProps {
  /** Language attribute for the <html> tag. Default: "en" */
  lang?: string;
  /** DaisyUI data-theme attribute. Default: "light" */
  dataTheme?: string;
  /** Site name for LiveControls (admin iframe communication). Required. */
  siteName: string;
  /** Commerce platform account name for analytics bootstrap (e.g. VTEX account). */
  account?: string;
  /** CSS class for <body>. Default: "bg-base-200 text-base-content" */
  bodyClassName?: string;
  /** Delay in ms before firing deco:ready event. Default: 500 */
  decoReadyDelay?: number;
  /**
   * Opt-in Speculation Rules API config override. Normally activated site-wide
   * via `createDecoWorkerEntry({ speculationRules })` (like `asJson` /
   * `renderJson`) and read from that shared config; pass this prop only to
   * override it for a specific root. When set, emits a
   * `<script type="speculationrules">` in <head> so the browser prerenders/
   * prefetches the next document on intent. Ships DISABLED — only activate on
   * sites whose analytics/pixel loaders are prerender-guarded.
   * @see buildSpeculationRules
   */
  speculationRules?: SpeculationRulesConfig;
  /**
   * Render OneDollarStats — the pageview tracker deco bills by — from the
   * framework, so the site does not have to mount it in `__root.tsx`.
   * `true` uses the defaults (and the `ONEDOLLAR_*` env, incl.
   * `ONEDOLLAR_ENABLED=false` to switch it off); an object passes props.
   *
   * Default OFF: sites that already mount `<OneDollarStats />` themselves
   * keep exactly their current output. With it on, a hand-mounted
   * `<OneDollarStats />` anywhere below this layout renders nothing, so a
   * site that does both still gets one tag and one pageview per navigation
   * (provided it imports the component from a `@decocms/apps-website` /
   * `@decocms/blocks` that has this guard — older copies cannot see it).
   */
  oneDollarStats?: boolean | OneDollarStatsProps;
  /**
   * Extra content rendered inside <body> after the main outlet
   * (e.g. Toast, custom analytics components).
   */
  children?: ReactNode;
}

/**
 * Standard Deco root layout component for use in __root.tsx.
 *
 * Provides:
 * - NavigationProgress (loading bar during SPA nav)
 * - StableOutlet (height-preserved content area)
 * - DECO.events bootstrap (via ScriptOnce — runs before hydration, once)
 * - LiveControls for admin
 * - Analytics script (via ScriptOnce)
 * - Deco Analytics (`Stats`, env-gated) and, with `oneDollarStats`, OneDollarStats
 * - A one-time server warning when the site sends no pageviews at all
 * - deco:ready hydration signal
 *
 * QueryClientProvider should be configured via createDecoRouter's `Wrap` option
 * (per TanStack docs — non-DOM providers go on the router, not in components).
 *
 * Sites that need full control should compose from the individual exported
 * pieces (NavigationProgress, StableOutlet, etc.) instead.
 */
export function DecoRootLayout({
  lang = "en",
  dataTheme = "light",
  siteName,
  account,
  bodyClassName = "bg-base-200 text-base-content",
  decoReadyDelay = 500,
  speculationRules,
  oneDollarStats,
  children,
}: DecoRootLayoutProps) {
  useEffect(() => {
    const id = setTimeout(() => {
      window.__deco_ready = true;
      document.dispatchEvent(new Event("deco:ready"));
    }, decoReadyDelay);
    return () => clearTimeout(id);
  }, [decoReadyDelay]);

  // Pull the resolved CMS page's route pattern (`path` = pathTemplate) and block
  // id (`blockKey`) out of the current route's loader data so LiveControls sends
  // the admin the page the user is actually on — not the hardcoded "/*" fallback.
  // The CMS page loader (cmsRoute) spreads both fields onto its loader data;
  // we scan matches deepest-first to find the one that carries them.
  const page = useRouterState({
    select: (state) => {
      for (let i = state.matches.length - 1; i >= 0; i--) {
        const data = state.matches[i]?.loaderData as
          | { path?: unknown; blockKey?: unknown }
          | undefined;
        if (data && typeof data.path === "string") {
          return {
            id: typeof data.blockKey === "string" ? data.blockKey : undefined,
            pathTemplate: data.path,
          };
        }
      }
      return undefined;
    },
  });

  // Worker-entry option wins; prop is a per-root override. Undefined → disabled.
  const speculation = speculationRules ?? getSpeculationRules();

  return (
    <html lang={lang} data-theme={dataTheme} suppressHydrationWarning>
      <head>
        <HeadContent />
        <CdnSegmentMarker />
        {speculation && (
          <script
            type="speculationrules"
            nonce={getRequestNonce()}
            // JSON is inert; dangerouslySetInnerHTML avoids React escaping
            // `>` in selectors (e.g. "nav > a"). Same pattern as JSON-LD.
            dangerouslySetInnerHTML={{
              __html: buildSpeculationRules(speculation),
            }}
          />
        )}
        {/* Dev-only: console.error when analytics fire during a prerender
				    so the dev fixes unguarded loaders before shipping. */}
        {speculation && isDevMode() && (
          <script
            nonce={getRequestNonce()}
            dangerouslySetInnerHTML={{ __html: SPECULATION_DEV_WARN_SCRIPT }}
          />
        )}
      </head>
      <body className={bodyClassName} suppressHydrationWarning>
        <ScriptOnce children={buildDecoEventsBootstrap(account)} />
        {/*
         * AFTER the bootstrap above, and in the body rather than the head. The collector's
         * deco module subscribes with `window?.DECO?.events?.subscribe?.(…)` — once,
         * optional-chained, with no retry. In the head it is an `async` script the parser
         * can reach and run before the inline bootstrap below it has defined
         * `DECO.events`, and the subscription would simply not happen: pageviews would
         * still flow while every commerce event went nowhere, with no error. Here the
         * parser has already executed the bootstrap.
         *
         * Rendering unconditionally is safe: the component returns null until the site has
         * DECO_ANALYTICS_SITE_KEY, DECO_ANALYTICS_FIRST_PARTY=true or DECO_ANALYTICS_ORIGIN,
         * which is what makes this an env-var change for a site instead of a code change.
         */}
        <Stats />
        {/*
         * Opt-in (see the prop). Same spot as Stats — after the DECO.events bootstrap, which the
         * tracker forwards from. The scope below makes any hand-mounted <OneDollarStats /> in the
         * outlet or children yield to this one.
         */}
        {oneDollarStats ? (
          <FrameworkOneDollarStats {...(oneDollarStats === true ? {} : oneDollarStats)} />
        ) : null}
        {oneDollarStats ? (
          <OneDollarStatsMountedByLayout>
            <NavigationProgress />
            <main>
              <StableOutlet />
            </main>
            {children}
          </OneDollarStatsMountedByLayout>
        ) : (
          <>
            <NavigationProgress />
            <main>
              <StableOutlet />
            </main>
            {children}
          </>
        )}
        <DraftPreviewIndicator />
        <LiveControls site={siteName} page={page} />
        <ScriptOnce children={ANALYTICS_SCRIPT} />
        {/* Last before <Scripts/>: by now every collector in the shell has rendered. Renders nothing. */}
        <PageviewCollectorCheck />
        <Scripts />
      </body>
    </html>
  );
}
