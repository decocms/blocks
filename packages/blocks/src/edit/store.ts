/**
 * The section in edit, as an external store (`useSyncExternalStore`):
 * `EditHost` starts, updates and ends the session from the editor's
 * messages; `EditableSection` reads it to swap its view for `Edit`;
 * `defineEdit`'s `set` changes the props through it. A change re-renders the
 * section at once and goes to the editor debounced
 * ({@link CHANGE_DEBOUNCE_MS}), flushed on blur, on stop and before a new start.
 */

import type { EditToEditorMessage } from "../protocol/edit.ts";
import { EDIT_MESSAGE, type EditAssetKind, type EditSectionProps } from "../protocol/edit.ts";
import { changeProblem } from "./messages.ts";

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
}

/** How the store reaches the editor; `EditHost` provides it. */
export interface EditTransport {
  send(message: EditToEditorMessage): void;
  pickAsset(accept: EditAssetKind): Promise<string | null>;
}

/** How long after the last local change the page posts `change`. */
export const CHANGE_DEBOUNCE_MS = 400;

export class EditStore {
  private session: EditSession | null = null;
  private listeners = new Set<() => void>();
  private transport: EditTransport | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Local props not sent yet. */
  private unsent: { sectionIndex: number; props: EditSectionProps } | null = null;
  /** Whether this session's props changed locally (a re-`start` of the same section keeps them). */
  private edited = false;
  /** A `Text` is being typed in: its value isn't in the props until it commits. */
  private typing = false;
  private nextId = 1;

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
   * props when they changed here, so an echo of older saved props can't undo
   * an edit; its locale, read-only and capabilities apply.
   */
  begin(next: Omit<EditSession, "id">): void {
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
    this.set({ ...next, id: same ? current.id : this.nextId++ });
  }

  /** The section's node was re-rendered: follow it without restarting. */
  retarget(element: Element): void {
    if (this.session && this.session.element !== element) this.set({ ...this.session, element });
  }

  /**
   * The editor's `update`: its props replace the local ones, unless the page
   * holds an edit the editor hasn't seen (a pending change, a `Text` being
   * typed in). That edit wins when it is sent.
   */
  replaceProps(sectionIndex: number, props: EditSectionProps): void {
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
    this.unsent = { sectionIndex: session.sectionIndex, props };
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), CHANGE_DEBOUNCE_MS);
    this.set({ ...session, props });
  }

  /** Sends the pending change now, if any. */
  flush(): void {
    const unsent = this.unsent;
    this.cancel();
    if (!unsent || !this.transport) return;
    const problem = changeProblem(unsent.props);
    if (problem) {
      console.error(`[deco] the section's change was not sent: ${problem}`);
      return;
    }
    try {
      this.transport.send({
        type: EDIT_MESSAGE.change,
        sectionIndex: unsent.sectionIndex,
        value: unsent.props,
      });
    } catch (error) {
      console.error("[deco] the section's change can't be sent to the editor:", error);
    }
  }

  /** Ends the session, sending its pending change first. */
  end(): void {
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
    });
    this.end();
  }

  /** The editor's asset picker; `null` when not editing, read-only or the editor can't pick. */
  pickAsset(accept: EditAssetKind): Promise<string | null> {
    if (!this.session || this.session.readOnly || !this.transport) return Promise.resolve(null);
    return this.transport.pickAsset(accept);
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
 * The page's one store, on `globalThis` so two copies of the package (a
 * source and a built one) share it. Empty on the server: only browser
 * effects fill it.
 */
const slot = globalThis as { [STORE]?: EditStore };
slot[STORE] ??= new EditStore();
export const editStore: EditStore = slot[STORE];
