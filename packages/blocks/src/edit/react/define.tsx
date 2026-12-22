"use client";

/**
 * `defineEdit`: how a section is edited inside the editor's preview. A section module exports
 * `Edit = defineEdit<Props>(render)` beside its default component; `EditableSection` renders it,
 * only for the one section the editor's `start` named, in place of the component.
 *
 * This file is what every visitor downloads with the section: the editing UI itself
 * (`./editor.tsx`) is a separate chunk, imported only when an `Edit` renders (inside the editor's
 * frame) or when `EditHost` finds the page framed by a trusted editor. Until it loads, the view
 * shows as is.
 */
import { type ComponentType, lazy, type ReactNode, Suspense } from "react";

/** What `EditableSection` passes a section's `Edit`. */
export interface EditProps<P> {
  /** The section's real component. */
  View: ComponentType<P>;
  /** The latest props: the editor's, then each local change. */
  props: P;
  locale: string;
  readOnly: boolean;
}

/** Sets one field (`set("posts[1].title", "Hi")`), or the whole props from the latest ones. */
export interface EditSet<P> {
  (field: string, value: unknown): void;
  (update: (props: P) => P): void;
}

/** What `defineEdit`'s `render` gets. */
export interface EditApi<P> {
  /** The real component with `props`; the primitives go inside it. */
  Section: (props: { children?: ReactNode }) => ReactNode;
  props: P;
  set: EditSet<P>;
  /**
   * The element's text edits the string at `field`: Enter or leaving it saves, Esc undoes.
   * `label` names the field for assistive technology (default: `field`).
   */
  Text: (props: { field: string; at: string; placeholder?: string; label?: string }) => ReactNode;
  /** A button over the element opens the editor's asset picker; the URL goes to `field`. */
  Image: (props: { field: string; at: string; label?: string }) => ReactNode;
  /**
   * Each element matching `at` is item `i` of the array at `field`: drag (or the move buttons) to
   * reorder, remove, and "+" to add a copy of the last item with blank strings. `children(i)`
   * holds the item's primitives, whose `at` is searched inside the item.
   */
  List: (props: {
    field: string;
    at: string;
    label?: string;
    children?: (index: number) => ReactNode;
  }) => ReactNode;
  locale: string;
  readOnly: boolean;
}

/** A section's `Edit`, made with {@link defineEdit}. */
export type EditComponent<P> = ComponentType<EditProps<P>>;

let editor: Promise<typeof import("./editor.tsx")> | undefined;

/** The editing UI's chunk, imported once. */
export function loadEditor(): Promise<typeof import("./editor.tsx")> {
  editor ??= import("./editor.tsx");
  return editor;
}

const Editor = /* @__PURE__ */ lazy(loadEditor);

/** Declares how a section is edited in the preview; export it as the section module's `Edit`. */
export function defineEdit<P>(render: (api: EditApi<P>) => ReactNode): EditComponent<P> {
  function Edit(props: EditProps<P>) {
    const View = props.View as ComponentType<any>;
    return (
      <Suspense fallback={<View {...(props.props as object)} />}>
        <Editor
          {...(props as EditProps<any>)}
          render={render as (api: EditApi<any>) => ReactNode}
        />
      </Suspense>
    );
  }
  return Edit;
}
