/**
 * How the sections reach the edit store without importing the core statically: `EditHost` hands
 * the store over once it has loaded the editor channel (inside a trusted editor's frame), and
 * until then no section is in edit. So a visitor's bundle holds none of the core: only this hand-off.
 */
import { useSyncExternalStore } from "react";
import type { EditSession, EditStore } from "../index.ts";

let current: EditStore | null = null;
const listeners = new Set<() => void>();

/** `EditHost`: the page's store, once the channel is loaded. */
export function provideEditStore(store: EditStore): void {
  if (current === store) return;
  current = store;
  for (const listener of [...listeners]) listener();
}

/** The store, if `EditHost` handed it over. */
export function editStore(): EditStore | null {
  return current;
}

const subscribeStore = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const noSubscribe = () => () => {};
const nothing = () => null;

/** The session in edit when it names `element`, else `null` (always `null` on the server). */
export function useEditSession(element: { readonly current: Element | null }): EditSession | null {
  const store = useSyncExternalStore(subscribeStore, editStore, nothing);
  return useSyncExternalStore<EditSession | null>(
    store ? store.subscribe : noSubscribe,
    () => {
      // Read from a ref, not state: keeping the node in state re-rendered every section once on
      // hydration. The store only gets a session after mount and notifies on begin/retarget, so
      // the snapshot is read again with the ref set.
      const session = store?.getSnapshot() ?? null;
      const current = element.current;
      return session && current && session.element === current ? session : null;
    },
    nothing,
  );
}
