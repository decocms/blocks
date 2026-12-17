/**
 * What a site widget is: a React component that edits one field's value.
 * No `"use client"` here, so a module that lists the site's widgets can call
 * `defineWidget` wherever it is imported; the components themselves run in
 * the browser, inside `WidgetHost`.
 */
import type { ReactNode } from "react";
import type { WidgetAssetKind } from "../protocol/widget.ts";

/** What `WidgetHost` passes a widget's component. */
export interface WidgetProps<T> {
  /** The field's value, as the editor sent it (`undefined` when the field has none). */
  value: T | undefined;
  /** Sets the field's whole new value: the host keeps it and sends it to the editor. */
  onChange(value: T): void;
  /**
   * The field's schema as the editor resolved it, which may hold the editor's
   * own types (`block-ref`, `inline-union`), not the raw JSON Schema: don't
   * depend on its exact shape.
   */
  schema: unknown;
  /** The editor's locale (`pt-BR`, `en`). */
  locale: string;
  /** The editor won't save changes: show the value without editing it. */
  readOnly: boolean;
  /**
   * Opens the editor's own asset picker (its library, upload and drop),
   * filtered by `accept`, and resolves to the chosen asset's URL as the
   * editor's image or file field would store it: an absolute http(s) URL or
   * a root-relative path (`/assets/…`). `null` covers every other outcome:
   * the user cancelled, the editor refused (no user gesture, a picker already
   * open) or failed, or the answer wasn't a usable URL.
   *
   * It resolves `null` at once when the editor can't pick assets (an older
   * one) or the field is read-only, and an open request resolves `null` as
   * soon as `signal` aborts, the editor turns read-only or the widget
   * unmounts (a late answer is then ignored). Otherwise it resolves when the
   * editor answers, which can take as long as the user's upload: there is no
   * timeout.
   *
   * Call it from a click. After the `await`, build the new value from the
   * latest `value` (keep it in a ref), not the one the click rendered: the
   * editor may have sent a newer one while the picker was open. The widget
   * never uploads; to keep the URL, put it in the value with `onChange`.
   */
  pickAsset(options: { accept: WidgetAssetKind; signal?: AbortSignal }): Promise<string | null>;
}

/** A site widget, made with {@link defineWidget}. */
export interface WidgetDefinition<T> {
  readonly component: (props: WidgetProps<T>) => ReactNode;
}

/**
 * Declares a site widget for the field types that say `@widget <name>`; list
 * it under that name in the `widgets` that `WidgetHost` gets.
 */
export function defineWidget<T>(
  component: (props: WidgetProps<T>) => ReactNode,
): WidgetDefinition<T> {
  return Object.freeze({ component });
}
