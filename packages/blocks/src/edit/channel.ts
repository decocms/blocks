/**
 * The page's side of the edit protocol (`../protocol/edit.ts`), with no
 * framework: {@link connectEditor} talks to the deco Editor that frames the
 * page and runs its `start` / `update` / `stop` / `saved` / `rejected` into
 * the edit store (`./store.ts`), which a renderer reads. Not framed by a
 * trusted editor, it connects nothing.
 *
 * Trust, as the site widgets' host (`./trust.ts`): exact origins (the
 * binding's `studioOrigins()`), messages only from `window.parent` at one of
 * them, and after the first `start` from that origin alone; `ready` goes to
 * `location.ancestorOrigins[0]` alone where the browser names it (only when
 * trusted).
 */
import {
  EDIT_ASSET_KINDS,
  EDIT_CAPABILITY,
  EDIT_MESSAGE,
  EDIT_PROTOCOL_VERSION,
  type EditStartMessage,
  type EditToEditorMessage,
} from "../protocol/edit.ts";
import { exactOrigins } from "../v8/preview/origins.ts";
import { parseEditorMessage, propsProblem, sectionSelector } from "./messages.ts";
import { type EditStore, getEditStore } from "./store.ts";
import { acceptsMessage, assetUrl, isFramed, newRequestId, readyTargets } from "./trust.ts";

/** How long a `start` waits for the wireframe to mark its section before it answers `error`. */
export const FIND_SECTION_MS = 2000;

/** How long a `pick-asset` waits for the editor's `asset` before it resolves `null`. */
export const PICK_ASSET_TIMEOUT_MS = 60_000;

export interface ConnectEditorOptions {
  /**
   * The editor's origins (the binding's `studioOrigins()`): the only origins
   * the page talks to, each compared exactly. A value that isn't an http(s)
   * origin is dropped; with none left nothing connects.
   */
  trustedOrigins: readonly string[];
  /** The store to run; default: the page's one store ({@link getEditStore}). */
  store?: EditStore;
}

export interface EditorChannel {
  /**
   * Posts `ready` with the manifest keys of the sections that export `Edit`;
   * a `start` for any other key is answered `error`. Call it when the page
   * shows and after each client navigation: a `location` other than the last
   * one's ends the edit (its section is gone).
   */
  ready(keys: readonly string[], location: string): void;
  /** Stops listening, ends the edit (sending what is pending) and settles open asset requests. */
  close(): void;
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

/**
 * Connects the page to the deco Editor that frames it, or returns `null`
 * when no trusted editor does (not framed, framed by another origin, no valid
 * origin). One channel per page: a second one replaces the first's transport.
 */
export function connectEditor(options: ConnectEditorOptions): EditorChannel | null {
  if (typeof window === "undefined") return null;
  const store = options.store ?? getEditStore();
  const parent = window.parent;
  const trusted = exactOrigins(options.trustedOrigins);
  const targets = readyTargets(trusted, isFramed(), window.location.ancestorOrigins);
  if (targets.length === 0) return null;

  let keys: readonly string[] = [];
  let shown: string | undefined;
  let bound: string | null = null;
  const send = (message: EditToEditorMessage) => {
    for (const origin of bound === null ? targets : [bound]) parent.postMessage(message, origin);
  };

  const pending = new Map<string, (url: string | null) => void>();
  const cancelRequests = () => {
    for (const settle of [...pending.values()]) settle(null);
  };

  store.connect({
    send,
    pickAsset(accept, signal) {
      const session = store.getSnapshot();
      if (
        bound === null ||
        !session ||
        session.readOnly ||
        !session.capabilities.includes(EDIT_CAPABILITY.pickAsset) ||
        !EDIT_ASSET_KINDS.includes(accept) ||
        signal?.aborted
      ) {
        return Promise.resolve(null);
      }
      const requestId = newRequestId();
      return new Promise((resolve) => {
        // Settles once: the answer, the timeout, the signal, or the session ending.
        const settle = (url: string | null) => {
          pending.delete(requestId);
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          resolve(url);
        };
        const abort = () => settle(null);
        const timer = setTimeout(abort, PICK_ASSET_TIMEOUT_MS);
        signal?.addEventListener("abort", abort, { once: true });
        pending.set(requestId, settle);
        send({ type: EDIT_MESSAGE.pickAsset, requestId, accept });
      });
    },
  });

  // Open asset requests end with their session, or when it turns read-only or loses the
  // capability; the edited node is followed when the page re-renders it.
  let sessionId: number | null = null;
  let follow: MutationObserver | null = null;
  const unsubscribe = store.subscribe(() => {
    const session = store.getSnapshot();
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
        const current = store.getSnapshot();
        if (!current || current.element.isConnected) return;
        const element = document.querySelector(
          sectionSelector(current.manifestKey, current.sectionIndex),
        );
        if (element) store.retarget(element);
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
      store.end();
      send({
        type: EDIT_MESSAGE.error,
        sectionIndex: message.sectionIndex,
        message: reason,
        manifestKey: message.manifestKey,
      });
    };
    if (!keys.includes(message.manifestKey)) {
      fail(`The section "${message.manifestKey}" can't be edited in the preview`);
      return;
    }
    const tooBig = propsProblem(message.props);
    if (tooBig) {
      fail(`The section's props can't be edited in the preview: ${tooBig}`);
      return;
    }
    const { type: _type, version: _version, ...session } = message;
    stopFinding = whenSection(
      message,
      (element) => store.begin({ ...session, element }),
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
      case EDIT_MESSAGE.update: {
        const tooBig = propsProblem(message.props);
        if (tooBig) {
          const session = store.getSnapshot();
          send({
            type: EDIT_MESSAGE.error,
            sectionIndex: message.sectionIndex,
            message: `The update was not applied: ${tooBig}`,
            ...(session?.sectionIndex === message.sectionIndex
              ? { manifestKey: session.manifestKey }
              : {}),
          });
          return;
        }
        store.replaceProps(message.sectionIndex, message.props);
        return;
      }
      case EDIT_MESSAGE.stop:
        stopFinding();
        store.end(message.sectionIndex);
        return;
      case EDIT_MESSAGE.asset:
        pending.get(message.requestId)?.(assetUrl(message.url));
        return;
      case EDIT_MESSAGE.saved:
        store.saved(message.changeId);
        return;
      case EDIT_MESSAGE.rejected:
        if (propsProblem(message.props)) return;
        store.rejected(message.changeId, message.reason, message.props);
        return;
    }
  };

  // The person left the frame (the editor's panel, another tab): send what is pending.
  const onBlur = () => store.flush();

  window.addEventListener("message", onMessage);
  window.addEventListener("blur", onBlur);
  let closed = false;
  return {
    ready(next, location) {
      if (closed) return;
      keys = [...new Set(next.filter((key) => typeof key === "string"))];
      if (shown !== undefined && shown !== location) store.end();
      shown = location;
      send({
        type: EDIT_MESSAGE.ready,
        version: EDIT_PROTOCOL_VERSION,
        keys: [...keys],
      });
    },
    close() {
      if (closed) return;
      closed = true;
      window.removeEventListener("message", onMessage);
      window.removeEventListener("blur", onBlur);
      stopFinding();
      store.end();
      unsubscribe();
      follow?.disconnect();
      cancelRequests();
      store.connect(null);
    },
  };
}
