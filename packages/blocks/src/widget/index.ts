/**
 * `@decocms/blocks/widget`: site widgets, a field's own editor written by the
 * site. A type or a field says `@widget <name>` in its JSDoc; the deco Editor
 * frames the site's `/deco/widgets/<name>` in place of the field's default
 * form (which shows only when the widget fails to load), and they exchange
 * the field's value as JSON (protocol: `@decocms/blocks/protocol`,
 * `WIDGET_MESSAGE`).
 *
 * - `defineWidget`: declares a widget, a React component that gets the
 *   field's `value`, sets a new one with `onChange`, and asks the editor's
 *   asset picker for a URL with `pickAsset`.
 * - `WidgetHost`: the page at `/deco/widgets/<name>` renders it with the
 *   site's widgets and the binding's `studioOrigins()` (a `"use client"`
 *   component: in Next.js, render it from a client module that imports the
 *   widgets).
 */
export {
  defineWidget,
  type WidgetDefinition,
  type WidgetProps,
} from "./define.ts";
export { WidgetHost, type WidgetHostProps } from "./WidgetHost.tsx";
