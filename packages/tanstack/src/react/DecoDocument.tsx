/**
 * The document every page of a Deco TanStack site renders in. Mount it as the
 * root route's component (or shell). Everything is always on:
 *
 * - `<html data-theme="light">` (DaisyUI reads its colors from it);
 * - the `DECO.events` bus and the `data-event` observer analytics go through;
 * - a progress bar during client-side navigation, and a content area that
 *   keeps its height while the next page loads;
 * - the CDN segment token and the draft this request renders, for
 *   `decoServerFnFetch` and the draft badge;
 * - `StudioChannel` (every page, production included: framed by one of
 *   Studio's origins, `studioOrigins` / `DECO_STUDIO_ORIGIN` / Studio's
 *   production and staging origins, each exact, it loads the editor's own
 *   modules from that origin; otherwise it does nothing) and `DraftBadge`
 *   (only on a draft page outside Studio's frame), from
 *   `@decocms/blocks/preview`. The worker adds the same origins to the
 *   page's CSP `script-src` and `frame-ancestors`;
 * - `StudioRefresh`: after a save, Studio shows the new content by rerunning
 *   the loaders (`router.invalidate()`), with React still attached, instead
 *   of replacing the document;
 * - with `views` (the site's view registry), `EditHost` from
 *   `@decocms/blocks/edit/react`: framed by one of the same origins, a section
 *   whose view has an `Edit` is edited in place in the editor's preview (the
 *   site renders each section through `EditableSection`); the page's
 *   location comes from the router. Without `views`, nothing of it renders;
 * - v7's "." edit shortcut (`../studioShortcut.ts`: outside Studio's frame,
 *   "." opens the page in Studio's editor, with the page's `pathTemplate`
 *   from the route's loader data). v8 only: v7's framed handler
 *   (`scrollToComponent`, `editor::rerender`) is gone, so no script compares
 *   the window with `top` or `parent` in a form a test runner's
 *   "frame-busting" rewrite matches (Cypress's `modifyObstructiveCode`).
 *
 * A site that keeps its own document renders `DecoPreview` in its `<body>`
 * for the bridge, the badge and the draft they read (and, with `views`,
 * editing in the preview).
 */
import { EditHost } from "@decocms/blocks/edit/react";
import { DraftBadge, StudioChannel } from "@decocms/blocks/preview";
import { HeadContent, Outlet, ScriptOnce, Scripts, useRouterState } from "@tanstack/react-router";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { studioOrigins } from "../studio.ts";
import { StudioShortcut } from "../studioShortcut.ts";
import { pageValues, publishScript } from "./pageValues.ts";
import { StudioRefresh } from "./StudioRefresh.ts";
import { DATA_EVENT_OBSERVER, eventsBootstrap, PROGRESS_CSS } from "./scripts.ts";

declare global {
  interface Window {
    __deco_ready?: boolean;
  }
}

export interface NavigationProgressProps {
  /** Any CSS color. Default: the site's `--color-brand-primary-500`, else the text color. */
  color?: string;
}

/** A loading bar at the top of the page during client-side navigation. */
export function NavigationProgress({
  color = "var(--color-brand-primary-500, currentColor)",
}: NavigationProgressProps) {
  const isLoading = useRouterState({ select: (s) => s.isLoading });
  if (!isLoading) return null;
  return (
    <div
      className="fixed top-0 left-0 right-0 z-[9999] h-1 overflow-hidden"
      style={{ color }}
      role="progressbar"
      aria-label="Carregando página"
    >
      <style dangerouslySetInnerHTML={{ __html: PROGRESS_CSS }} />
      {/* Track and bar are siblings so the track's 20% alpha does not inherit onto the bar. */}
      <div className="absolute inset-0" style={{ backgroundColor: "currentColor", opacity: 0.2 }} />
      <div
        className="nav-progress-bar absolute inset-y-0 left-0 w-1/3 rounded-full"
        style={{ backgroundColor: "currentColor" }}
      />
    </div>
  );
}

/** Keeps the content area's height while the next page loads, so the footer doesn't jump. */
export function StableOutlet() {
  const isLoading = useRouterState({ select: (s) => s.isLoading });
  const ref = useRef<HTMLDivElement>(null);
  const [savedHeight, setSavedHeight] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (isLoading && ref.current) setSavedHeight(ref.current.offsetHeight);
    else if (!isLoading) setSavedHeight(undefined);
  }, [isLoading]);
  return (
    <div ref={ref} style={savedHeight ? { minHeight: savedHeight } : undefined}>
      <Outlet />
    </div>
  );
}

/**
 * The page the "." shortcut opens in Studio: the deepest matched route whose
 * loader data carries a string `pathTemplate` (the page block's `path`, as
 * `matchRoute` matched it) and, optionally, `pageId`. v7's document read the
 * same thing from its CMS route's `path` and `blockKey`.
 */
function studioPageOf(
  matches: readonly { loaderData?: unknown }[],
): { pathTemplate: string; id?: string } | undefined {
  for (let i = matches.length - 1; i >= 0; i--) {
    const data = matches[i]?.loaderData as { pathTemplate?: unknown; pageId?: unknown } | undefined;
    if (data && typeof data === "object" && typeof data.pathTemplate === "string") {
      return {
        pathTemplate: data.pathTemplate,
        id: typeof data.pageId === "string" ? data.pageId : undefined,
      };
    }
  }
  return undefined;
}

/** `EditHost` with the page's location as the router resolved it (each navigation posts `ready` again). */
function EditInPreview({
  views,
  trustedOrigins,
}: {
  views: EditableViews;
  trustedOrigins: readonly string[];
}) {
  const location = useRouterState({
    select: (s) =>
      s.resolvedLocation ? s.resolvedLocation.pathname + s.resolvedLocation.searchStr : undefined,
  });
  return <EditHost views={views} trustedOrigins={trustedOrigins} location={location} />;
}

/** The "." shortcut, with the page on screen, the Studio channel, and the badge for the request's draft. */
function StudioPieces({
  site,
  editShortcut,
  nonce,
  studioOrigins: origins,
  views,
  draft,
  draftUnavailable,
}: Pick<DecoPreviewProps, "site" | "editShortcut" | "nonce" | "studioOrigins" | "views"> & {
  draft: string | undefined;
  draftUnavailable?: boolean;
}) {
  // Two primitives, so a navigation that keeps the page doesn't re-render the document.
  const pathTemplate = useRouterState({ select: (s) => studioPageOf(s.matches)?.pathTemplate });
  const pageId = useRouterState({ select: (s) => studioPageOf(s.matches)?.id });
  const trusted = studioOrigins(origins);
  return (
    <>
      <StudioShortcut
        site={site}
        editShortcut={editShortcut}
        page={{ pathTemplate, id: pageId }}
        nonce={nonce}
      />
      <StudioChannel studioOrigins={trusted} nonce={nonce} />
      <StudioRefresh />
      {views && <EditInPreview views={views} trustedOrigins={trusted} />}
      <DraftBadge pointer={draft ?? null} unavailable={draftUnavailable} />
    </>
  );
}

/** A view registry: each section's block type to its entry, whose `Edit` (if any) edits it in place. */
export type EditableViews = Readonly<
  Record<string, { readonly default?: unknown; readonly Edit?: unknown } | undefined>
>;

export interface DecoPreviewProps {
  /** The site's name in Deco (the "." shortcut opens the page under it). */
  site: string;
  /**
   * The "." shortcut that opens the page in Studio (on by default; `false`
   * turns it off). It opens the page whose route returns `pathTemplate` (and
   * optionally `pageId`) in its loader data; without one, Studio picks the
   * page from the URL.
   */
  editShortcut?: boolean;
  /** The CSP nonce for the inline scripts, when the site enforces one. */
  nonce?: string;
  /**
   * The Studio origins the Studio channel trusts, each an exact origin.
   * Default: `DECO_STUDIO_ORIGIN` (comma-separated), else Studio's production
   * and staging origins (`DEFAULT_STUDIO_ORIGINS`). A site that sets it sets
   * the worker's `studioOrigins` too, so its CSP allows the same origins.
   */
  studioOrigins?: readonly string[];
  /**
   * The site's view registry (block type → `{ default, Edit? }`). With it,
   * the page mounts `EditHost` from `@decocms/blocks/edit/react` (trusting the
   * same Studio origins as the channel), and the deco Editor edits a section
   * whose entry has an `Edit` (`defineEdit`) in place, in its preview. The
   * site renders each section through `EditableSection`. Without it, nothing
   * changes.
   */
  views?: EditableViews;
}

/**
 * What `DecoDocument` mounts for Studio and draft previews, for a site that
 * keeps its own document (a skip link before `<main>`, say): the request's
 * draft and CDN segment token published to the browser, the "." shortcut,
 * `StudioChannel`, `DraftBadge` and, with `views`, `EditHost`. Render it
 * once, in the `<body>`.
 */
export function DecoPreview({ site, editShortcut, nonce, studioOrigins, views }: DecoPreviewProps) {
  const values = pageValues();
  const publish = publishScript(values);
  return (
    <>
      {publish && (
        <script
          nonce={nonce}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{ __html: publish }}
        />
      )}
      <StudioPieces
        site={site}
        editShortcut={editShortcut}
        nonce={nonce}
        studioOrigins={studioOrigins}
        views={views}
        draft={values.draft}
        draftUnavailable={values.draftUnavailable}
      />
    </>
  );
}

export interface DecoDocumentProps {
  /** The site's name in Deco (the "." shortcut opens the page under it). */
  site: string;
  /** `<html lang>`. Default `"en"`. */
  lang?: string;
  /** `<body class>`. Default `"bg-base-200 text-base-content"`. */
  bodyClassName?: string;
  /** The commerce account, for `window.__RUNTIME__` (analytics scripts read it). */
  account?: string;
  /** Milliseconds after hydration before `deco:ready` fires. Default 500. */
  readyDelay?: number;
  /** The element around the page: `"main"` (default), or `"div"` when the page renders its own `<main>`. */
  outlet?: "main" | "div";
  /**
   * The "." shortcut that opens the page in Studio (on by default; `false`
   * turns it off). It opens the page whose route returns `pathTemplate` (and
   * optionally `pageId`) in its loader data; without one, Studio picks the
   * page from the URL.
   */
  editShortcut?: boolean;
  /** The CSP nonce for the inline scripts, when the site enforces one. */
  nonce?: string;
  /**
   * The Studio origins the Studio channel trusts, each an exact origin.
   * Default: `DECO_STUDIO_ORIGIN` (comma-separated), else Studio's production
   * and staging origins (`DEFAULT_STUDIO_ORIGINS`). A site that sets it sets
   * the worker's `studioOrigins` too, so its CSP allows the same origins.
   */
  studioOrigins?: readonly string[];
  /**
   * The site's view registry (block type → `{ default, Edit? }`). With it,
   * the page mounts `EditHost` from `@decocms/blocks/edit/react` (trusting the
   * same Studio origins as the channel), and the deco Editor edits a section
   * whose entry has an `Edit` (`defineEdit`) in place, in its preview. The
   * site renders each section through `EditableSection`. Without it, nothing
   * changes.
   */
  views?: EditableViews;
  /** Rendered after the page (toasts, drawers, analytics). */
  children?: ReactNode;
}

export function DecoDocument({
  site,
  lang = "en",
  bodyClassName = "bg-base-200 text-base-content",
  account = "",
  readyDelay = 500,
  outlet = "main",
  editShortcut,
  nonce,
  studioOrigins,
  views,
  children,
}: DecoDocumentProps) {
  // Pages wait for this signal before running work that must follow hydration.
  useEffect(() => {
    const id = setTimeout(() => {
      window.__deco_ready = true;
      document.dispatchEvent(new Event("deco:ready"));
    }, readyDelay);
    return () => clearTimeout(id);
  }, [readyDelay]);

  const values = pageValues();
  const publish = publishScript(values);
  const Outer = outlet;

  return (
    <html lang={lang} data-theme="light" suppressHydrationWarning>
      <head>
        <HeadContent />
        {publish && (
          <script
            nonce={nonce}
            suppressHydrationWarning
            dangerouslySetInnerHTML={{ __html: publish }}
          />
        )}
      </head>
      <body className={bodyClassName} suppressHydrationWarning>
        <ScriptOnce>{eventsBootstrap(account)}</ScriptOnce>
        <NavigationProgress />
        <Outer>
          <StableOutlet />
        </Outer>
        {children}
        <StudioPieces
          site={site}
          editShortcut={editShortcut}
          nonce={nonce}
          studioOrigins={studioOrigins}
          views={views}
          draft={values.draft}
          draftUnavailable={values.draftUnavailable}
        />
        <ScriptOnce>{DATA_EVENT_OBSERVER}</ScriptOnce>
        <Scripts />
      </body>
    </html>
  );
}
