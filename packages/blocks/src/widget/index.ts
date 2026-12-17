/**
 * `@decocms/blocks/widget`: site widgets, a field's own editor written by the
 * site. A type or a field says `@widget <name>` in its JSDoc; the deco Editor
 * frames the site's `/deco/widgets/<name>` above the field's default form,
 * and they exchange the field's value as JSON (protocol:
 * `@decocms/blocks/protocol`, `WIDGET_MESSAGE`).
 *
 * - `defineWidget`: declares a widget, a React component that gets the
 *   field's `value` and sets a new one with `onChange`.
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
