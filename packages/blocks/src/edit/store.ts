/**
 * The section in edit, as an external store (`subscribe`/`getSnapshot`, for
 * React's `useSyncExternalStore` or anything else): the editor channel
 * (`./channel.ts`) starts, updates and ends the session from the editor's
 * messages; a renderer reads it to swap the section's view for its `Edit`;
 * local edits change the props through it. A change re-renders the section at
 * once and goes to the editor debounced ({@link CHANGE_DEBOUNCE_MS}), flushed
 * on blur, on stop and before a new start.
 *
 * With an editor that acknowledges changes (`change-ack` in `start`), each
 * `change` carries a `changeId` and the section's `manifestKey`; a `rejected`
 * answer puts the editor's props back, forgets the unsent edit and leaves the
 * reason in the session (`rejection`) for the UI to show.
 */

import {
  EDIT_CAPABILITY,
  EDIT_MESSAGE,
  type EditAssetKind,
  type EditChangeMessage,
  type EditSectionProps,
  type EditToEditorMessage,
} from "../protocol/edit.ts";
import { newChangeId as defaultChangeId, propsProblem } from "./messages.ts";

export interface EditSession {
  /** New on every `start` of another section: a re-start remounts the section's `Edit`. */
  readonly id: number;
  readonly sectionIndex: number;
  readonly manifestKey: string;
  /** The section's DOM node the editor named (`data-deco-section-index`). */
  readonly element: Element;
  /** The latest props: the editor's, then each local change. */
  readonly props: EditSectionProps;
  readonly locale: string;
  readonly readOnly: boolean;
  readonly capabilities: readonly string[];
  /** The editor refused the latest change: why (a new object on each refusal), else `null`. */
  readonly rejection: { readonly id: number; readonly reason: string } | null;
}

/** What `start` gives the store: the session without what the store owns. */
export type EditSessionStart = Omit<EditSession, "id" | "rejection">;

/** How the store reaches the editor; the editor channel provides it. */
export interface EditTransport {
  send(message: EditToEditorMessage): void;
  /** The editor's picker: a URL, or `null` (cancelled, refused, no answer in time, `signal` aborted). */
  pickAsset(accept: EditAssetKind, signal?: AbortSignal): Promise<string | null>;
}

/** How long after the last local change the page posts `change`. */
export const CHANGE_DEBOUNCE_MS = 400;

/** Changes awaiting the editor's answer that the store remembers (older ones are forgotten). */
const MAX_IN_FLIGHT = 64;

interface Unsent {
  sectionIndex: number;
  manifestKey: string;
  props: EditSectionProps;
  /** Whether the session that made it lists `change-ack`. */
  ack: boolean;
}

export class EditStore {
  private session: EditSession | null = null;
  private listeners = new Set<() => void>();
  private transport: EditTransport | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Local props not sent yet. */
  private unsent: Unsent | null = null;
  /** Sent changes the editor hasn't answered: `changeId` → the section that sent it. */
  private inFlight = new Map<string, { sectionIndex: number; manifestKey: string }>();
  /** Whether this session's props changed locally (a re-`start` of the same section keeps them). */
  private edited = false;
  /** A `Text` is being typed in: its value isn't in the props until it commits. */
  private typing = false;
  private nextId = 1;
  private nextRejection = 1;
  private changeIds: () => string;

  /** `changeIds` makes each `changeId` (tests pass a counter). */
  constructor(changeIds: () => string = defaultChangeId) {
    this.changeIds = changeIds;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): EditSession | null => this.session;

  connect(transport: EditTransport | null): void {
    this.transport = transport;
  }

  /**
   * Starts editing a section. Another section's pending change is sent first.
   * A `start` for the section already in edit (a re-select) keeps the local
   * props when they changed here and the editor hasn't refused them, so an
   * echo of older saved props can't undo an edit; its locale, read-only and
   * capabilities apply.
   */
  begin(next: EditSessionStart): void {
    const current = this.session;
    const same =
      current !== null &&
      current.sectionIndex === next.sectionIndex &&
      current.manifestKey === next.manifestKey &&
      current.element === next.element;
    this.flush();
    if (same && this.edited) {
      this.set({ ...current, ...next, props: current.props });
      return;
    }
    this.edited = false;
    this.set({
      ...next,
      id: same ? current.id : this.nextId++,
      rejection: same ? current.rejection : null,
    });
  }

  /** The section's node was re-rendered: follow it without restarting. */
  retarget(element: Element): void {
    if (this.session && this.session.element !== element) this.set({ ...this.session, element });
  }

  /**
   * The editor's `update`: its props replace the local ones, unless the page
   * holds an edit the editor hasn't seen (a pending change, a `Text` being
   * typed in). That edit wins when it is sent. A pending change of another
   * section index is stale (the editor's sections moved): it is dropped, never
   * sent with that index.
   */
  replaceProps(sectionIndex: number, props: EditSectionProps): void {
    this.dropStale(sectionIndex);
    if (this.session?.sectionIndex !== sectionIndex || this.unsent || this.typing) return;
    this.set({ ...this.session, props });
  }

  /** A `Text` took or left the focus. */
  setTyping(typing: boolean): void {
    this.typing = typing;
  }

  /** A local change: re-renders at once, posts `change` after {@link CHANGE_DEBOUNCE_MS}. */
  change(props: EditSectionProps): void {
    const session = this.session;
    if (!session || session.readOnly) return;
    this.edited = true;
    this.unsent = {
      sectionIndex: session.sectionIndex,
      manifestKey: session.manifestKey,
      props,
      ack: session.capabilities.includes(EDIT_CAPABILITY.changeAck),
    };
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), CHANGE_DEBOUNCE_MS);
    this.set({ ...session, props });
  }

  /** Sends the pending change now, if any. */
  flush(): void {
    const unsent = this.unsent;
    this.cancel();
    if (!unsent || !this.transport) return;
    const problem = propsProblem(unsent.props);
    if (problem) {
      console.error(`[deco] the section's change was not sent: ${problem}`);
      return;
    }
    const message: EditChangeMessage = {
      type: EDIT_MESSAGE.change,
      sectionIndex: unsent.sectionIndex,
      value: unsent.props,
    };
    if (unsent.ack) {
      message.changeId = this.changeIds();
      message.manifestKey = unsent.manifestKey;
      this.inFlight.set(message.changeId, {
        sectionIndex: unsent.sectionIndex,
        manifestKey: unsent.manifestKey,
      });
      if (this.inFlight.size > MAX_IN_FLIGHT) {
        this.inFlight.delete(this.inFlight.keys().next().value as string);
      }
    }
    try {
      this.transport.send(message);
    } catch (error) {
      console.error("[deco] the section's change can't be sent to the editor:", error);
    }
  }

  /** The editor's `saved`: the change is in the draft. */
  saved(changeId: string): void {
    this.inFlight.delete(changeId);
  }

  /**
   * The editor's `rejected`: `props` are the accepted props of the section the
   * change named. When that section (same index and key) is still in edit, it
   * shows them again, its unsent edit and "edited" mark are dropped (so a
   * re-`start` takes the editor's props), and `rejection` carries the reason.
   * Otherwise the change is only forgotten. An answer to a change the store
   * didn't send does nothing.
   */
  rejected(changeId: string, reason: string, props: EditSectionProps): void {
    const change = this.inFlight.get(changeId);
    if (!change) return;
    this.inFlight.delete(changeId);
    const session = this.session;
    if (
      !session ||
      session.sectionIndex !== change.sectionIndex ||
      session.manifestKey !== change.manifestKey
    ) {
      return;
    }
    this.cancel();
    this.edited = false;
    this.set({
      ...session,
      props,
      rejection: { id: this.nextRejection++, reason: reason.slice(0, 300) },
    });
  }

  /**
   * Ends the session, sending its pending change first, unless the editor's
   * `stop` names another section index than the change's (it is stale then).
   */
  end(sectionIndex?: number): void {
    if (sectionIndex !== undefined) this.dropStale(sectionIndex);
    this.flush();
    this.edited = false;
    this.typing = false;
    if (this.session !== null) this.set(null);
  }

  /** The session's `Edit` can't run (it crashed, or the section has none): tell the editor, render the view. */
  fail(message: string): void {
    const session = this.session;
    if (!session) return;
    this.transport?.send({
      type: EDIT_MESSAGE.error,
      sectionIndex: session.sectionIndex,
      message,
      manifestKey: session.manifestKey,
    });
    this.end();
  }

  /**
   * The editor's asset picker: a URL, or `null` when not editing, read-only,
   * the editor can't pick, the person cancels (`signal`), or no answer comes
   * in time.
   */
  pickAsset(accept: EditAssetKind, signal?: AbortSignal): Promise<string | null> {
    if (!this.session || this.session.readOnly || !this.transport || signal?.aborted) {
      return Promise.resolve(null);
    }
    return this.transport.pickAsset(accept, signal);
  }

  private dropStale(sectionIndex: number): void {
    if (this.unsent && this.unsent.sectionIndex !== sectionIndex) {
      this.cancel();
      this.edited = false;
    }
  }

  private cancel(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.unsent = null;
  }

  private set(session: EditSession | null): void {
    this.session = session;
    for (const listener of [...this.listeners]) listener();
  }
}

const STORE = Symbol.for("decocms.blocks.edit.store");

/**
 * The page's one store, made on first use (importing this module touches
 * nothing) and kept on `globalThis`, so two copies of the package (a source
 * and a built one) share it. Empty on the server: only the editor channel
 * fills it, in the browser.
 */
export function getEditStore(): EditStore {
  const slot = globalThis as { [STORE]?: EditStore };
  slot[STORE] ??= new EditStore();
  return slot[STORE];
}
