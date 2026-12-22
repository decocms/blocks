"use client";

/**
 * The page's side of editing a section inside the preview, as a React component. Mount it once,
 * in the root route or layout. It renders a hidden marker carrying the trusted origins as the
 * server read them (`DECO_STUDIO_ORIGIN` lives there; hydration keeps the attribute). In the
 * browser, only when the page is in a frame, it imports the editor channel (`connectEditor` from
 * `@decocms/blocks/edit`), which decides whether the frame's parent is a trusted editor; only then
 * does it load the editing UI. A visitor (not framed) downloads neither. Then it posts `ready`
 * with the manifest keys of the sections that export `Edit`, when the page's location is known
 * and again after each client navigation (which ends the edit).
 *
 * Built only on `@decocms/blocks/edit`'s public API (`../index.ts`).
 */
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { EditorChannel } from "../index.ts";
import { loadEditor } from "./define.tsx";
import { provideEditStore } from "./session.ts";

interface EditHostBase {
  /**
   * The editor's origins (the binding's `studioOrigins()`): the only origins
   * the page talks to, each compared exactly. A value that isn't an http(s)
   * origin is dropped; with none left the host stays off.
   */
  trustedOrigins: readonly string[];
  /**
   * The page's URL as the router resolved it (`undefined` until it has): the
   * host posts `ready` when it is known and again whenever it changes (a
   * client navigation), which also ends the edit.
   */
  location: string | undefined;
}

/** `views` or `keys`, plus the editor's origins and the page's location. */
export type EditHostProps = EditHostBase &
  (
    | {
        /** The site's view registry: a section edits in the preview when its entry has `Edit`. */
        views: Readonly<
          Record<string, { readonly default?: unknown; readonly Edit?: unknown } | undefined>
        >;
        keys?: undefined;
      }
    | {
        /**
         * The manifest keys of the sections that export `Edit`, for a host
         * that can't receive the components (a Next.js root layout, a Server
         * Component, passes strings).
         */
        keys: readonly string[];
        views?: undefined;
      }
  );

function editableKeys(props: Pick<EditHostProps, "views" | "keys">): string[] {
  if (props.keys) return [...new Set(props.keys.filter((key) => typeof key === "string"))];
  const views = props.views ?? {};
  return Object.keys(views).filter((key) => typeof views[key]?.Edit === "function");
}

/**
 * Lets the deco Editor edit a section in place, in its preview, through the
 * section's `Edit`. Renders a hidden marker; does nothing (and loads nothing)
 * outside a trusted editor's frame.
 */
export function EditHost(props: EditHostProps): ReactNode {
  const { trustedOrigins, location } = props;
  const marker = useRef<HTMLSpanElement>(null);
  const keys = JSON.stringify(editableKeys(props));
  const [channel, setChannel] = useState<EditorChannel | null>(null);

  useEffect(() => {
    // Not in a frame (every visitor): load nothing. The trust check is the core's, after import.
    if (Object.is(window.parent, window)) return;
    let trusted: string[] = [];
    try {
      const list: unknown = JSON.parse(marker.current?.dataset.trustedOrigins ?? "[]");
      if (Array.isArray(list)) trusted = list.filter((o): o is string => typeof o === "string");
    } catch {
      // A malformed list trusts no one.
    }
    let live = true;
    let opened: EditorChannel | null = null;
    import("./connect.ts").then(
      ({ connectEditor, getEditStore }) => {
        if (!live) return;
        opened = connectEditor({ trustedOrigins: trusted });
        if (!opened) return;
        provideEditStore(getEditStore());
        // The editing UI too, so the first `start` doesn't wait for it.
        loadEditor().catch(() => {});
        setChannel(opened);
      },
      (error) => console.error("[deco] the preview's editing code didn't load:", error),
    );
    return () => {
      live = false;
      opened?.close();
      setChannel(null);
    };
  }, []);

  useEffect(() => {
    if (channel && location !== undefined) channel.ready(JSON.parse(keys), location);
  }, [channel, location, keys]);

  return (
    <span
      ref={marker}
      hidden
      data-deco-edit-host=""
      data-trusted-origins={JSON.stringify(trustedOrigins.filter((o) => typeof o === "string"))}
      suppressHydrationWarning
    />
  );
}
