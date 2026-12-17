"use client";

/**
 * The site's side of a site widget (protocol: `src/protocol/widget.ts`,
 * exported for the editor from `@decocms/blocks/protocol`): the page a site
 * serves at `/deco/widgets/<name>` renders it, and the deco Editor frames that
 * page above the field's default form.
 *
 * It trusts the list of exact origins the binding passes (`studioOrigins()`),
 * as the Studio channel does. Framed (`window.parent !== window`), it posts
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
 * Renders an empty root on the server and on the first client render: only
 * an effect can tell whether the page is framed.
 */
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import {
  WIDGET_MESSAGE,
  WIDGET_NAME_PATTERN,
  WIDGET_PROTOCOL_VERSION,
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

type Field = Omit<WidgetInitMessage, "type" | "version">;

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
    let bound: string | null = null;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== parent || !trusted.includes(event.origin)) return;
      if (bound !== null && event.origin !== bound) return;
      if (!isInit(event.data)) return;
      bound = event.origin;
      const { value, schema, locale, readOnly } = event.data;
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
    return () => window.removeEventListener("message", onMessage);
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
    content = <Widget key={name} {...state.field} onChange={onChange} />;
  }
  // `flow-root`: the root's height includes its children's margins, so `resize` reports them.
  return (
    <div ref={root} data-deco-widget={name} style={{ display: "flow-root" }}>
      {content}
    </div>
  );
}
