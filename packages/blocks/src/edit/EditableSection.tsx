"use client";

/**
 * Where a site's renderer puts each section: a `<section data-manifest-key>`
 * around the section's view. The deco Editor's wireframe marks that element
 * with the section's index; when the editor edits it (`EditHost` named it in
 * the edit store), the view's `Edit` renders in place of the view, with the
 * props being edited, inside an error boundary that hands a crash back to
 * the editor (`deco:edit:error`) and shows the view again. Everywhere else,
 * production included, it renders the view (or `children`) as is.
 */
import {
  Component,
  type ComponentPropsWithoutRef,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import type { EditComponent } from "./define.tsx";
import { type EditSession, editStore } from "./store.ts";

/** A view registry's entry: the section's component and, when it is editable in place, its `Edit`. */
export interface EditableView<P = any> {
  default: ComponentType<P>;
  Edit?: EditComponent<P>;
}

/** The section's block type, its view and props, and any attribute of the `<section>`. */
export interface EditableSectionProps<P = any>
  extends Omit<ComponentPropsWithoutRef<"section">, "children"> {
  /** The section's block type: `data-manifest-key`, how the editor finds the section. */
  manifestKey: string;
  /** The view registry's entry for `manifestKey`. */
  view: EditableView<P>;
  /** The section's props, as the page resolved them. */
  props: P;
  /** What renders when the section isn't in edit. Default: `<view.default {...props} />`. */
  children?: ReactNode;
}

class EditBoundary extends Component<
  { manifestKey: string; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(
      `[deco] the Edit of "${this.props.manifestKey}" crashed:`,
      error,
      info.componentStack,
    );
    editStore.fail(`The section's Edit crashed: ${error?.message ?? String(error)}`);
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

const none = () => null;

/** Renders a section of the page, swapped for its `Edit` while the deco Editor edits it in place. */
export function EditableSection<P>({
  manifestKey,
  view,
  props,
  children,
  ...attributes
}: EditableSectionProps<P>): ReactNode {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const session = useSyncExternalStore<EditSession | null>(
    editStore.subscribe,
    () => {
      const current = editStore.getSnapshot();
      return current && element && current.element === element ? current : null;
    },
    none,
  );
  const View = view.default as ComponentType<any>;
  const Edit = view.Edit;

  // Named by the editor but with nothing to render (a host listing keys it doesn't render).
  useEffect(() => {
    if (session && typeof Edit !== "function") {
      editStore.fail(`The section "${manifestKey}" has no Edit`);
    }
  }, [session, Edit, manifestKey]);

  return (
    <section {...attributes} ref={setElement} data-manifest-key={manifestKey}>
      {session && typeof Edit === "function" ? (
        // Keyed by session: a new `start` mounts a fresh `Edit`, and `stop` the view again.
        <EditBoundary key={`edit-${session.id}`} manifestKey={manifestKey}>
          <Edit
            View={View}
            props={session.props as P}
            locale={session.locale}
            readOnly={session.readOnly}
          />
        </EditBoundary>
      ) : (
        (children ?? <View {...props} />)
      )}
    </section>
  );
}
