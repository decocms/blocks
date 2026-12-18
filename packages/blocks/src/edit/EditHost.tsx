"use client";

/**
 * The page's side of editing a section inside the preview (protocol:
 * `../protocol/edit.ts`). Mount it once, in the root route or layout. Framed
 * by a trusted editor origin, it posts `ready` with the manifest keys of the
 * sections that export `Edit` (again after each client navigation), and runs
 * the editor's `start` / `update` / `stop` into the edit store, which
 * `EditableSection` reads. Otherwise it does nothing.
 *
 * Trust, as `WidgetHost` (`../widget/trust.ts`): exact origins (the binding's
 * `studioOrigins()`), messages only from `window.parent` at one of them, and
 * after the first `start` from that origin alone; `ready` goes to
 * `location.ancestorOrigins[0]` alone where the browser names it (only when
 * trusted).
 *
 * The origins are read on the server (`DECO_STUDIO_ORIGIN` lives there) and
 * reach the browser in a `data-*` attribute that hydration keeps: a client
 * render can't see the server's environment.
 */
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  EDIT_ASSET_KINDS,
  EDIT_CAPABILITY,
  EDIT_MESSAGE,
  EDIT_PROTOCOL_VERSION,
  type EditStartMessage,
  type EditToEditorMessage,
} from "../protocol/edit.ts";
import { exactOrigins } from "../v8/preview/origins.ts";
import { acceptsMessage, assetUrl, isFramed, newRequestId, readyTargets } from "../widget/trust.ts";
import { parseEditorMessage, sectionSelector } from "./messages.ts";
import { editStore } from "./store.ts";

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

/** How long a `start` waits for the wireframe to mark its section before it answers `error`. */
const FIND_SECTION_MS = 2000;

function editableKeys(props: Pick<EditHostProps, "views" | "keys">): string[] {
  if (props.keys) return [...new Set(props.keys.filter((key) => typeof key === "string"))];
  const views = props.views ?? {};
  return Object.keys(views).filter((key) => typeof views[key]?.Edit === "function");
}

/** Calls `found` with the section's node once it is in the DOM, or `missing` after the wait. */
function whenSection(
  start: EditStartMessage,
  found: (element: Element) => void,
  missing: () => void,
): () => void {
  const selector = sectionSelector(start.manifestKey, start.sectionIndex);
  const now = document.querySelector(selector);
  if (now) {
    found(now);
    return () => {};
  }
  const observer = new MutationObserver(() => {
    const element = document.querySelector(selector);
    if (!element) return;
    stop();
    found(element);
  });
  const timer = setTimeout(() => {
    stop();
    missing();
  }, FIND_SECTION_MS);
  const stop = () => {
    observer.disconnect();
    clearTimeout(timer);
  };
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["data-deco-section-index", "data-manifest-key"],
  });
  return stop;
}

type Channel = { ready(keys: string[]): void };

/**
 * Lets the deco Editor edit a section in place, in its preview, through the
 * section's `Edit`. Renders a hidden marker; does nothing outside a trusted
 * editor's frame.
 */
export function EditHost(props: EditHostProps): ReactNode {
  const { trustedOrigins, location } = props;
  const marker = useRef<HTMLSpanElement>(null);
  const keys = JSON.stringify(editableKeys(props));
  const latestKeys = useRef(keys);
  useEffect(() => {
    latestKeys.current = keys;
  });
  const [channel, setChannel] = useState<Channel | null>(null);

  useEffect(() => {
    const parent = window.parent;
    let trusted: string[] = [];
    try {
      trusted = exactOrigins(JSON.parse(marker.current?.dataset.trustedOrigins ?? "[]"));
    } catch {
      // A malformed list trusts no one.
    }
    const targets = readyTargets(trusted, isFramed(), window.location.ancestorOrigins);
    if (targets.length === 0) return;

    let bound: string | null = null;
    const send = (message: EditToEditorMessage) => {
      for (const origin of bound === null ? targets : [bound]) parent.postMessage(message, origin);
    };

    const pending = new Map<string, (url: string | null) => void>();
    const cancelRequests = () => {
      for (const settle of [...pending.values()]) settle(null);
    };

    editStore.connect({
      send,
      pickAsset(accept) {
        const session = editStore.getSnapshot();
        if (
          bound === null ||
          !session ||
          session.readOnly ||
          !session.capabilities.includes(EDIT_CAPABILITY.pickAsset) ||
          !EDIT_ASSET_KINDS.includes(accept)
        ) {
          return Promise.resolve(null);
        }
        const requestId = newRequestId();
        return new Promise((resolve) => {
          pending.set(requestId, (url) => {
            pending.delete(requestId);
            resolve(url);
          });
          send({ type: EDIT_MESSAGE.pickAsset, requestId, accept });
        });
      },
    });

    // Open asset requests end with their session, or when it turns read-only or loses the
    // capability; the edited node is followed when the page re-renders it.
    let sessionId: number | null = null;
    let follow: MutationObserver | null = null;
    const unsubscribe = editStore.subscribe(() => {
      const session = editStore.getSnapshot();
      if (
        !session ||
        session.id !== sessionId ||
        session.readOnly ||
        !session.capabilities.includes(EDIT_CAPABILITY.pickAsset)
      ) {
        cancelRequests();
      }
      sessionId = session?.id ?? null;
      if (session && !follow) {
        follow = new MutationObserver(() => {
          const current = editStore.getSnapshot();
          if (!current || current.element.isConnected) return;
          const element = document.querySelector(
            sectionSelector(current.manifestKey, current.sectionIndex),
          );
          if (element) editStore.retarget(element);
        });
        follow.observe(document.body, { subtree: true, childList: true });
      } else if (!session && follow) {
        follow.disconnect();
        follow = null;
      }
    });

    let stopFinding = () => {};
    const start = (message: EditStartMessage) => {
      stopFinding();
      const fail = (reason: string) => {
        editStore.end();
        send({
          type: EDIT_MESSAGE.error,
          sectionIndex: message.sectionIndex,
          message: reason,
        });
      };
      if (!JSON.parse(latestKeys.current).includes(message.manifestKey)) {
        fail(`The section "${message.manifestKey}" can't be edited in the preview`);
        return;
      }
      const { type: _type, version: _version, ...session } = message;
      stopFinding = whenSection(
        message,
        (element) => editStore.begin({ ...session, element }),
        () => fail(`Section ${message.sectionIndex} ("${message.manifestKey}") is not in the page`),
      );
    };

    const onMessage = (event: MessageEvent) => {
      if (!acceptsMessage(event, parent, trusted, bound)) return;
      const message = parseEditorMessage(event.data);
      if (!message) {
        if (typeof event.data?.type === "string" && event.data.type.startsWith("deco:edit:")) {
          console.warn("[deco] ignored a malformed editor message:", event.data.type);
        }
        return;
      }
      switch (message.type) {
        case EDIT_MESSAGE.start:
          bound = event.origin;
          start(message);
          return;
        case EDIT_MESSAGE.update:
          editStore.replaceProps(message.sectionIndex, message.props);
          return;
        case EDIT_MESSAGE.stop:
          stopFinding();
          editStore.end();
          return;
        case EDIT_MESSAGE.asset:
          pending.get(message.requestId)?.(assetUrl(message.url));
          return;
      }
    };

    // The person left the frame (the editor's panel, another tab): send what is pending.
    const onBlur = () => editStore.flush();

    window.addEventListener("message", onMessage);
    window.addEventListener("blur", onBlur);
    setChannel({
      ready: (keys) => send({ type: EDIT_MESSAGE.ready, version: EDIT_PROTOCOL_VERSION, keys }),
    });
    return () => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("blur", onBlur);
      stopFinding();
      editStore.end();
      unsubscribe();
      follow?.disconnect();
      cancelRequests();
      editStore.connect(null);
      setChannel(null);
    };
  }, []);

  // `ready` when the host starts and after each client navigation, which ends the edit: the
  // section is gone (the editor sends `stop` too when it notices).
  const shown = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!channel || location === undefined) return;
    if (shown.current !== undefined && shown.current !== location) editStore.end();
    shown.current = location;
    channel.ready(JSON.parse(keys));
  }, [channel, location, keys]);

  return (
    <span
      ref={marker}
      hidden
      data-deco-edit-host=""
      data-trusted-origins={JSON.stringify(exactOrigins(trustedOrigins))}
      suppressHydrationWarning
    />
  );
}
