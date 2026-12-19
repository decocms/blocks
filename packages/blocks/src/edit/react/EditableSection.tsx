"use client";

/**
 * Where a site's renderer puts each section: an element carrying `data-manifest-key` (a
 * `<section>` unless `as` names another tag) around the section's view. The deco Editor's
 * wireframe marks that element with the section's index; when the editor edits it (the edit
 * store names the element), the view's `Edit` renders in place of the view, with the props being
 * edited, inside an error boundary that hands a crash back to the editor (`deco:edit:error`) and
 * shows the view again. Everywhere else, production included, it renders the view (or
 * `children`) as is.
 */
import {
  Component,
  type ComponentPropsWithoutRef,
  type ComponentType,
  createElement,
  type ErrorInfo,
  type ReactNode,
  useEffect,
  useState,
} from "react";
import type { EditComponent } from "./define.tsx";
import { editStore, useEditSession } from "./session.ts";

/** A view registry's entry: the section's component and, when it is editable in place, its `Edit`. */
export interface EditableView<P = any> {
  default: ComponentType<P>;
  Edit?: EditComponent<P>;
}

/** The tags `EditableSection` may render as. */
export type EditableSectionTag =
  | "section"
  | "div"
  | "article"
  | "aside"
  | "header"
  | "footer"
  | "main"
  | "nav"
  | "li";

/** The section's block type, its view and props, and any attribute of the wrapping element. */
export interface EditableSectionProps<P = any>
  extends Omit<ComponentPropsWithoutRef<"section">, "children"> {
  /** The section's block type: `data-manifest-key`, how the editor finds the section. */
  manifestKey: string;
  /** The view registry's entry for `manifestKey`. */
  view: EditableView<P>;
  /** The section's props, as the page resolved them. */
  props: P;
  /**
   * The wrapping element's tag. Default `section`; `div` when the view's root is already a
   * `<section>` (no section inside a section), or the tag the page's CSS expects there.
   */
  as?: EditableSectionTag;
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
    editStore()?.fail(`The section's Edit crashed: ${error?.message ?? String(error)}`);
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

/** Renders a section of the page, swapped for its `Edit` while the deco Editor edits it in place. */
export function EditableSection<P>({
  manifestKey,
  view,
  props,
  as = "section",
  children,
  ...attributes
}: EditableSectionProps<P>): ReactNode {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const session = useEditSession(element);
  const View = view.default as ComponentType<any>;
  const Edit = view.Edit;

  // Named by the editor but with nothing to render (a host listing keys it doesn't render).
  useEffect(() => {
    if (session && typeof Edit !== "function") {
      editStore()?.fail(`The section "${manifestKey}" has no Edit`);
    }
  }, [session, Edit, manifestKey]);

  return createElement(
    as,
    { ...attributes, ref: setElement, "data-manifest-key": manifestKey },
    session && typeof Edit === "function" ? (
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
    ),
  );
}
