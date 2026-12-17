/**
 * Site widgets: a field's own editor, written by the site and shown by the
 * deco Editor in an iframe on the site's origin, in place of the field's
 * default form. The form is not rendered while the widget loads or works;
 * it shows only when the widget fails (no preview origin, no `ready` within
 * 8 s of the iframe's `load`, an `error`). So a widget edits every field the
 * content needs. This changed after 8.31.0, which showed the form below the
 * widget: a widget written then that edits only part of the value must now
 * edit the rest too, or those fields can be edited only in JSON mode.
 * Browser-safe, no dependencies; types plus a few constants, shared by the
 * site's side (`WidgetHost` in `@decocms/blocks/widget`) and the editor,
 * which keeps its own copy of the same values.
 *
 * 1. A type or a field says `@widget <name>` in its JSDoc; `deco schema` puts
 *    `"widget": "<name>"` on its schema node. The editor honours it on a
 *    field only (a section's own props get none), and ignores a name that
 *    doesn't match {@link WIDGET_NAME_PATTERN}: the default form only.
 * 2. The editor frames `${previewOrigin}${WIDGET_PATH_PREFIX}${name}` (the
 *    preview URL's origin alone), a page of the site's own app that renders
 *    `WidgetHost`, served `no-store`, `noindex`, with the `frame-ancestors`
 *    the site's pages carry.
 * 3. Framed, the widget posts `ready` to the editor's origin; the editor
 *    answers `init` with the field's value, its schema, the locale and
 *    whether it may edit, and again whenever the value changes from outside
 *    the widget. The widget posts `change` with the field's whole new value,
 *    `resize` with its content's height in CSS px, and `error` when it can't
 *    serve (an unknown name).
 * 4. An editor that lists `pick-asset` in `init`'s `capabilities` answers
 *    each valid `pick-asset` exactly once, with one `asset` of the same
 *    `requestId`: the URL the user chose in the editor's own asset picker
 *    (upload included), as its image or file field stores it (an absolute
 *    http(s) URL or a root-relative `/assets/…` path), or `null` (cancelled,
 *    refused, failed). It may take as long as the upload. The widget never
 *    uploads and never sees a credential. Without the capability the widget
 *    sends no `pick-asset` (an older editor would never answer).
 *
 * Trust, on both sides: exact origins, and the window the message came from.
 * The widget accepts a message only from `window.parent` at exactly one of
 * the trusted origins it was given (the binding's `studioOrigins()`), and
 * after the first `init` talks to that origin alone. The editor accepts a
 * message only from the iframe's window at the iframe URL's origin, checks
 * every message's shape, and checks a `change` against the field's schema
 * before saving it. Only JSON crosses: the editor never runs site code.
 */

/** The protocol's version, on `ready` and `init`. */
export const WIDGET_PROTOCOL_VERSION = 1;

/** Where a site serves its widgets: `${WIDGET_PATH_PREFIX}<name>`, one path segment. */
export const WIDGET_PATH_PREFIX = "/deco/widgets/";

/** A valid widget name: lower-case letters, digits and `-`, 1 to 64 characters, not starting with `-`. */
export const WIDGET_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The protocol's message types. */
export const WIDGET_MESSAGE = Object.freeze({
  /** widget → editor */
  ready: "deco:widget:ready",
  /** editor → widget */
  init: "deco:widget:init",
  /** widget → editor */
  change: "deco:widget:change",
  /** widget → editor */
  resize: "deco:widget:resize",
  /** widget → editor */
  error: "deco:widget:error",
  /** widget → editor, only when the latest `init` listed `pick-asset` */
  pickAsset: "deco:widget:pick-asset",
  /** editor → widget, the answer to one `pick-asset` */
  asset: "deco:widget:asset",
} as const);

/** What an editor can do for a widget, listed in `init`'s `capabilities`. */
export const WIDGET_CAPABILITY = Object.freeze({
  /** The editor answers `pick-asset` with `asset`. */
  pickAsset: "pick-asset",
} as const);

/** The kinds of asset a widget can ask the editor to pick, `pick-asset`'s `accept`. */
export const WIDGET_ASSET_KINDS = Object.freeze(["image", "video", "file"] as const);

/** One of {@link WIDGET_ASSET_KINDS}. */
export type WidgetAssetKind = (typeof WIDGET_ASSET_KINDS)[number];

/** Widget → editor: the widget is listening; answer with `init`. */
export interface WidgetReadyMessage {
  type: "deco:widget:ready";
  version: typeof WIDGET_PROTOCOL_VERSION;
  /** The widget's name, from the route. */
  name: string;
}

/**
 * Editor → widget: the field's value and what the widget needs to show it.
 * Sent after `ready`, and again whenever the field's value changes from
 * outside the widget; the widget replaces its value each time.
 */
export interface WidgetInitMessage {
  type: "deco:widget:init";
  version: typeof WIDGET_PROTOCOL_VERSION;
  /** The field's current value (`undefined` when it has none). */
  value: unknown;
  /**
   * The field's schema as the editor resolved it (it may hold the editor's own
   * types, such as `block-ref` or `inline-union`), not the raw JSON Schema.
   */
  schema: unknown;
  /** The editor's locale (`pt-BR`, `en`). */
  locale: string;
  /** The editor won't save changes: the widget should show the value without editing it. */
  readOnly: boolean;
  /**
   * What the editor can do for the widget ({@link WIDGET_CAPABILITY}); absent
   * from an older editor, which can do none of it.
   */
  capabilities?: string[];
}

/** Widget → editor: the field's whole new value. */
export interface WidgetChangeMessage {
  type: "deco:widget:change";
  value: unknown;
}

/** Widget → editor: the widget's content height, in CSS px. */
export interface WidgetResizeMessage {
  type: "deco:widget:resize";
  height: number;
}

/** Widget → editor: the widget can't serve (an unknown name); the editor shows the default form only. */
export interface WidgetErrorMessage {
  type: "deco:widget:error";
  message: string;
}

/**
 * Widget → editor: open the editor's asset picker. Sent only when the latest
 * `init` listed `pick-asset`; the editor answers with one `asset` of the same
 * `requestId`, `url: null` when it opens no picker (one is already open, the
 * field is read-only, no user gesture).
 */
export interface WidgetPickAssetMessage {
  type: "deco:widget:pick-asset";
  /** Chosen by the widget, 1 to 64 characters, unique among its open requests. */
  requestId: string;
  accept: WidgetAssetKind;
}

/** Editor → widget: the answer to a `pick-asset`. */
export interface WidgetAssetMessage {
  type: "deco:widget:asset";
  /** The `pick-asset`'s `requestId`. */
  requestId: string;
  /**
   * The chosen asset's URL, as the editor's own image or file field would
   * store it, or `null`: cancelled, refused, read-only, or a picker already open.
   */
  url: string | null;
}

/** What a widget posts to the editor. */
export type WidgetToEditorMessage =
  | WidgetReadyMessage
  | WidgetChangeMessage
  | WidgetResizeMessage
  | WidgetErrorMessage
  | WidgetPickAssetMessage;

/** What the editor posts to a widget. */
export type EditorToWidgetMessage = WidgetInitMessage | WidgetAssetMessage;
