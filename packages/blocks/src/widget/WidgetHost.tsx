"use client";

/**
 * The site's side of a site widget (protocol: `src/protocol/widget.ts`,
 * exported for the editor from `@decocms/blocks/protocol`): the page a site
 * serves at `/deco/widgets/<name>` renders it, and the deco Editor frames that
 * page in place of the field's default form.
 *
 * It trusts the list of exact origins the binding passes (`studioOrigins()`),
 * and, unlike the Studio channel, no MCP app in deco.chat's sandbox: anyone's app
 * runs there, and a widget holds the field's value. Framed (`window.parent !== window`), it posts
 * `ready` with each trusted origin as the `targetOrigin` (where the browser
 * names the parent's origin, `location.ancestorOrigins`, to that one alone,
 * when it is trusted). It accepts a message only from `window.parent` at
 * exactly one of those origins, and after the first `init` from that origin
 * alone. On `init` it renders the named widget with the field's value, and
 * replaces the value on each later `init`; the widget's `onChange` keeps the
 * new value and posts `change`; a `ResizeObserver` on its root posts `resize`.
 * An unknown name posts `error`. Not framed, or framed by an origin it
 * doesn't trust: a line saying to open it in the deco Editor, nothing else.
 *
 * `pickAsset` posts `pick-asset` with a new `requestId` only while the latest
 * `init` lists the `pick-asset` capability and isn't read-only (else it
 * resolves `null` at once: an older editor would never answer), and resolves
 * on the `asset` with that id from the bound editor, with its `url` only when
 * that is an absolute http(s) URL or a root-relative path (else `null`). A
 * request still open resolves `null` when an `init` drops the capability or
 * turns read-only, when its `signal` aborts, and when the host unmounts; its
 * id is forgotten then, so a late answer settles nothing. There is no timeout:
 * an upload in the editor's picker can take long.
 *
 * Renders an empty root on the server and on the first client render: only
 * an effect can tell whether the page is framed.
 */
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import {
  WIDGET_ASSET_KINDS,
  WIDGET_CAPABILITY,
  WIDGET_MESSAGE,
  WIDGET_NAME_PATTERN,
  WIDGET_PROTOCOL_VERSION,
  type WidgetAssetKind,
  type WidgetAssetMessage,
  type WidgetInitMessage,
  type WidgetToEditorMessage,
} from "../protocol/widget.ts";
import { exactOrigins } from "../v8/preview/origins.ts";
import type { WidgetDefinition } from "./define.ts";

export interface WidgetHostProps {
  /** The widget's name: the route's last segment (`/deco/widgets/<name>`). */
  name: string;
  /** The site's widgets by name, each made with `defineWidget`. */
  widgets: Readonly<Record<string, WidgetDefinition<any>>>;
  /**
   * The editor's origins (the binding's `studioOrigins()`): the only origins
   * the widget talks to, each compared exactly. A value that isn't an
   * http(s) origin is dropped; with none left the widget stays off.
   */
  trustedOrigins: readonly string[];
}

type Field = Pick<WidgetInitMessage, "value" | "schema" | "locale" | "readOnly">;

/** The bound editor as of its latest `init`, read when the widget calls `pickAsset`. */
type Session = { origin: string; readOnly: boolean; pickAsset: boolean };

type State =
  /** Server render, and the first client render. */
  | { phase: "starting" }
  /** Not framed, or framed by an origin the widget doesn't trust. */
  | { phase: "outside" }
  /** The route names no widget the site has. */
  | { phase: "unknown" }
  /** `ready` sent, no `init` yet. */
  | { phase: "waiting" }
  | { phase: "editing"; origin: string; field: Field };

function isInit(data: unknown): data is WidgetInitMessage {
  if (typeof data !== "object" || data === null) return false;
  const message = data as Record<string, unknown>;
  return (
    message.type === WIDGET_MESSAGE.init &&
    message.version === WIDGET_PROTOCOL_VERSION &&
    typeof message.locale === "string" &&
    typeof message.readOnly === "boolean"
  );
}

function isAsset(data: unknown): data is WidgetAssetMessage {
  if (typeof data !== "object" || data === null) return false;
  const message = data as Record<string, unknown>;
  return (
    message.type === WIDGET_MESSAGE.asset &&
    typeof message.requestId === "string" &&
    (message.url === null || typeof message.url === "string")
  );
}

const URL_BASE = "https://widget.invalid";

/**
 * The `asset` answer's URL as the widget may use it: an absolute http(s) URL,
 * or a root-relative path (`/assets/a.png`) that stays on the page's origin
 * (not `//host`, nor `/\host` and the like, which the URL parser reads as
 * another host). Anything else (empty, `javascript:`, `data:`, a path without
 * the leading `/`) is `null`.
 */
function assetUrl(url: string | null): string | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url, URL_BASE);
  } catch {
    return null;
  }
  if (url.startsWith("/")) return parsed.origin === URL_BASE ? url : null;
  return /^https?:\/\//i.test(url) ? url : null;
}

/** A malformed `capabilities` counts as none: the init itself still renders the widget. */
function canPickAsset(message: WidgetInitMessage): boolean {
  return (
    Array.isArray(message.capabilities) &&
    message.capabilities.includes(WIDGET_CAPABILITY.pickAsset)
  );
}

let requestCount = 0;

/** Unique within the page and across remounts, so a late answer can't settle a newer request. */
function newRequestId(): string {
  requestCount += 1;
  return `${requestCount.toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Where `ready` goes: the parent's origin alone where the browser names it
 * (only when trusted), else each trusted origin (the browser delivers it only
 * to a parent at one of them).
 */
function readyTargets(trusted: readonly string[]): readonly string[] {
  const ancestors = window.location.ancestorOrigins;
  if (ancestors && ancestors.length > 0) {
    return trusted.includes(ancestors[0]) ? [ancestors[0]] : [];
  }
  return trusted;
}

function post(origin: string, message: WidgetToEditorMessage): void {
  window.parent.postMessage(message, origin);
}

/** Runs the site widget protocol for the widget `name` names. Render it as the route's whole page. */
export function WidgetHost({ name, widgets, trustedOrigins }: WidgetHostProps): ReactNode {
  const definition =
    WIDGET_NAME_PATTERN.test(name) && Object.hasOwn(widgets, name) ? widgets[name] : undefined;
  const known = definition !== undefined;
  // A string, so a new array with the same origins doesn't start the protocol again.
  const origins = JSON.stringify(exactOrigins(trustedOrigins));
  const [state, setState] = useState<State>({ phase: "starting" });
  const root = useRef<HTMLDivElement>(null);
  const session = useRef<Session | null>(null);
  /** Each open request's `settle`, which forgets the request and resolves its promise. */
  const pending = useRef(new Map<string, (url: string | null) => void>());

  useEffect(() => {
    const parent = window.parent;
    const trusted: string[] = JSON.parse(origins);
    const targets = parent === window ? [] : readyTargets(trusted);
    if (targets.length === 0) {
      setState({ phase: "outside" });
      return;
    }
    if (!known) {
      for (const origin of targets) {
        post(origin, {
          type: WIDGET_MESSAGE.error,
          message: `Unknown widget "${name}"`,
        });
      }
      setState({ phase: "unknown" });
      return;
    }
    const requests = pending.current;
    const cancelRequests = () => {
      for (const settle of [...requests.values()]) settle(null);
    };
    let bound: string | null = null;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== parent || !trusted.includes(event.origin)) return;
      if (bound !== null && event.origin !== bound) return;
      if (isAsset(event.data)) {
        requests.get(event.data.requestId)?.(assetUrl(event.data.url));
        return;
      }
      if (!isInit(event.data)) return;
      bound = event.origin;
      const { value, schema, locale, readOnly } = event.data;
      const pickAsset = canPickAsset(event.data);
      session.current = { origin: bound, readOnly, pickAsset };
      if (readOnly || !pickAsset) cancelRequests();
      setState({
        phase: "editing",
        origin: bound,
        field: { value, schema, locale, readOnly },
      });
    };
    window.addEventListener("message", onMessage);
    setState({ phase: "waiting" });
    for (const origin of targets) {
      post(origin, {
        type: WIDGET_MESSAGE.ready,
        version: WIDGET_PROTOCOL_VERSION,
        name,
      });
    }
    return () => {
      window.removeEventListener("message", onMessage);
      session.current = null;
      cancelRequests();
    };
  }, [name, origins, known]);

  const editor = state.phase === "editing" ? state.origin : undefined;
  const readOnly = state.phase === "editing" && state.field.readOnly;

  const onChange = useCallback(
    (value: unknown) => {
      if (editor === undefined || readOnly) return;
      try {
        post(editor, { type: WIDGET_MESSAGE.change, value });
      } catch (error) {
        // Not structured-cloneable (a function, a DOM node): the editor never sees it.
        console.error("[deco] the widget's value can't be sent to the editor:", error);
        return;
      }
      setState((s) => (s.phase === "editing" ? { ...s, field: { ...s.field, value } } : s));
    },
    [editor, readOnly],
  );

  // Stable, and reads the session when called: an old closure still asks the current editor, or gets null.
  const pickAsset = useCallback(
    (options: { accept: WidgetAssetKind; signal?: AbortSignal }): Promise<string | null> => {
      const editor = session.current;
      const accept = options?.accept;
      const signal = options?.signal;
      if (
        !editor ||
        editor.readOnly ||
        !editor.pickAsset ||
        !WIDGET_ASSET_KINDS.includes(accept) ||
        signal?.aborted
      ) {
        return Promise.resolve(null);
      }
      const requests = pending.current;
      const requestId = newRequestId();
      return new Promise((resolve) => {
        const abort = () => settle(null);
        const settle = (url: string | null) => {
          requests.delete(requestId);
          signal?.removeEventListener("abort", abort);
          resolve(url);
        };
        requests.set(requestId, settle);
        signal?.addEventListener("abort", abort, { once: true });
        post(editor.origin, { type: WIDGET_MESSAGE.pickAsset, requestId, accept });
      });
    },
    [],
  );

  useEffect(() => {
    const element = root.current;
    if (editor === undefined || !element || typeof ResizeObserver !== "function") return;
    let last = -1;
    const report = () => {
      const height = Math.ceil(element.getBoundingClientRect().height);
      if (height === last) return;
      last = height;
      post(editor, { type: WIDGET_MESSAGE.resize, height });
    };
    const observer = new ResizeObserver(report);
    observer.observe(element);
    report();
    return () => observer.disconnect();
  }, [editor]);

  let content: ReactNode = null;
  if (state.phase === "outside") {
    content = <p>Open this page in the deco Editor to use this widget.</p>;
  } else if (state.phase === "unknown") {
    content = <p>This site has no widget named "{name}".</p>;
  } else if (state.phase === "editing" && definition) {
    const Widget = definition.component;
    content = <Widget key={name} {...state.field} onChange={onChange} pickAsset={pickAsset} />;
  }
  // `flow-root`: the root's height includes its children's margins, so `resize` reports them.
  return (
    <div ref={root} data-deco-widget={name} style={{ display: "flow-root" }}>
      {content}
    </div>
  );
}
