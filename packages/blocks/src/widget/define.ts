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
   * editor's image or file field would store it. Resolves `null` when the
   * user cancels or the editor refuses, and at once when the field is
   * read-only or the editor can't pick assets (an older one). Call it from a
   * click: the editor may refuse a request without a user gesture. The widget
   * never uploads; to keep the URL, put it in the value with `onChange`.
   */
  pickAsset(options: { accept: WidgetAssetKind }): Promise<string | null>;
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
