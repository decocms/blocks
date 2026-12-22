/**
 * Editing a section inside the preview (protocol version 1): the preview page
 * and the deco Editor exchange `deco:edit:*` messages. Browser-safe, no
 * dependencies; types plus a few constants, shared by the page's side
 * (`EditHost` in `@decocms/blocks/edit`) and the editor, which keeps its own
 * copy of the same values. The trust rules are the site widgets' (`./widget.ts`).
 *
 * 1. A section module exports, beside its component, `Edit = defineEdit(...)`.
 *    The page renders it only inside the editor's preview, only for the one
 *    section the editor asks for; production never renders it.
 * 2. The editor's wireframe module (loaded through the Studio channel) aligns
 *    the page's sections to their DOM nodes (`[data-manifest-key]`) and marks
 *    the outermost aligned node of section `i` with
 *    `data-deco-section-index="<i>"` ({@link EDIT_SECTION_INDEX_ATTRIBUTE}).
 * 3. Framed, the page posts `ready` with the manifest keys of the sections
 *    that export `Edit` (again after each client navigation). The editor
 *    sends `start` only for a key it listed, when the person selects such a
 *    section, with the section's saved props without `__resolveType`; `update`
 *    when that section changes outside the preview (only when it differs from
 *    what the page last sent); `stop` when the selection goes.
 * 4. The page posts `change` with the section's whole new props (no
 *    `__resolveType`, at most {@link EDIT_MAX_CHANGE_BYTES} of JSON), `error`
 *    when it can't edit the section it was asked for, and `pick-asset` (only
 *    when the latest `start` listed {@link EDIT_CAPABILITY}`.pickAsset` and
 *    isn't read-only), which the editor answers with one `asset` of the same
 *    `requestId`, as it does for a site widget.
 * 5. When the latest `start` listed {@link EDIT_CAPABILITY}`.changeAck`, each
 *    `change` carries a `changeId` and the section's `manifestKey`, and the
 *    editor answers it with `saved`, or with `rejected` and the section's
 *    accepted props, which the page shows again.
 *
 * Trust, on both sides: exact origins, and the window the message came from.
 * The page accepts a message only from `window.parent` at exactly one of the
 * trusted origins it was given (the binding's `studioOrigins()`), and after
 * the first `start` from that origin alone. The editor accepts a message only
 * from the preview frame's window at the preview's origin, checks every
 * shape, and checks a `change` against the section's schema (no new keys the
 * schema doesn't list, no `__resolveType`) before saving it as its side form
 * would. Only JSON crosses: the editor never runs site code.
 */

/** The protocol's version, on `ready` and `start`. */
export const EDIT_PROTOCOL_VERSION = 1;

/** The protocol's message types. */
export const EDIT_MESSAGE = Object.freeze({
  /** page → editor */
  ready: "deco:edit:ready",
  /** editor → page */
  start: "deco:edit:start",
  /** editor → page */
  update: "deco:edit:update",
  /** editor → page */
  stop: "deco:edit:stop",
  /** page → editor */
  change: "deco:edit:change",
  /** page → editor */
  error: "deco:edit:error",
  /** page → editor, only when the latest `start` listed `pick-asset` and isn't read-only */
  pickAsset: "deco:edit:pick-asset",
  /** editor → page, the answer to one `pick-asset` */
  asset: "deco:edit:asset",
  /** editor → page, a `change` with a `changeId` was accepted (only with {@link EDIT_CAPABILITY}`.changeAck`) */
  saved: "deco:edit:saved",
  /** editor → page, a `change` with a `changeId` was dropped; carries the section's accepted props */
  rejected: "deco:edit:rejected",
} as const);

/** What an editor can do for the page, listed in `start`'s `capabilities`. */
export const EDIT_CAPABILITY = Object.freeze({
  /** The editor answers `pick-asset` with `asset`. */
  pickAsset: "pick-asset",
  /**
   * The editor answers each `change` that carries a `changeId` with `saved`
   * or `rejected`; the page sends `changeId` and `manifestKey` only then.
   */
  changeAck: "change-ack",
} as const);

/** The kinds of asset the page can ask the editor to pick, `pick-asset`'s `accept`. */
export const EDIT_ASSET_KINDS = Object.freeze(["image", "video", "file"] as const);

/** One of {@link EDIT_ASSET_KINDS}. */
export type EditAssetKind = (typeof EDIT_ASSET_KINDS)[number];

/**
 * The editor drops a `change` bigger than this (bytes of JSON); the page
 * doesn't send one, and refuses a `start` or `update` whose props are bigger.
 */
export const EDIT_MAX_CHANGE_BYTES = 1024 * 1024;

/** The attribute a section's DOM node carries with its block type. */
export const EDIT_MANIFEST_KEY_ATTRIBUTE = "data-manifest-key";

/** The attribute the editor's wireframe puts on the node of section `i`, `"<i>"`. */
export const EDIT_SECTION_INDEX_ATTRIBUTE = "data-deco-section-index";

/** A section's props on the wire: a plain JSON object without `__resolveType`. */
export type EditSectionProps = Record<string, unknown>;

/** Page → editor: the page can edit these sections in place; select one to `start`. */
export interface EditReadyMessage {
  type: "deco:edit:ready";
  version: typeof EDIT_PROTOCOL_VERSION;
  /** The manifest keys (block types) of the sections that export `Edit`. */
  keys: string[];
}

/**
 * Editor → page: edit section `sectionIndex` in place. A new `start` replaces
 * the previous edit.
 */
export interface EditStartMessage {
  type: "deco:edit:start";
  version: typeof EDIT_PROTOCOL_VERSION;
  /** The section's index in the page, as the wireframe marked its node. */
  sectionIndex: number;
  /** The section's block type, one of `ready`'s `keys`. */
  manifestKey: string;
  /** The section's saved props, without `__resolveType`. */
  props: EditSectionProps;
  /** The editor's locale (`pt-BR`, `en`). */
  locale: string;
  /** The editor won't save changes: show the section without editing it. */
  readOnly: boolean;
  /** What the editor can do for the page ({@link EDIT_CAPABILITY}). */
  capabilities: string[];
}

/**
 * Editor → page: the section changed outside the preview (the side form, an
 * undo, a conflict choice). Sent only when it differs from what the page last sent.
 */
export interface EditUpdateMessage {
  type: "deco:edit:update";
  sectionIndex: number;
  props: EditSectionProps;
}

/**
 * Editor → page: the edit is over; render the normal component again. A
 * `sectionIndex`, when the editor names one, that isn't a pending change's
 * drops that change instead of sending it.
 */
export interface EditStopMessage {
  type: "deco:edit:stop";
  sectionIndex?: number;
}

/** Page → editor: the section's whole new props. */
export interface EditChangeMessage {
  type: "deco:edit:change";
  sectionIndex: number;
  /** Without `__resolveType`; the editor keeps the section's own. */
  value: EditSectionProps;
  /**
   * 1 to 64 characters, unique in the page's session; sent, with
   * `manifestKey`, only when the latest `start` listed
   * {@link EDIT_CAPABILITY}`.changeAck`. The editor answers it with one
   * `saved` or `rejected`.
   */
  changeId?: string;
  /** The section's block type, as in `start`: a change for another section is rejected. */
  manifestKey?: string;
}

/** Page → editor: the page can't edit that section (no node in the page, no `Edit`, `Edit` crashed). */
export interface EditErrorMessage {
  type: "deco:edit:error";
  sectionIndex: number;
  message: string;
  /** The section's block type, as in `start`. */
  manifestKey?: string;
}

/** Editor → page: the `change` with this `changeId` was accepted and saved as the side form saves. */
export interface EditSavedMessage {
  type: "deco:edit:saved";
  changeId: string;
}

/**
 * Editor → page: the `change` with this `changeId` was dropped (schema, size,
 * wrong section, read-only, no edit in progress). The page shows `props`
 * again, forgets its unsent edit, and shows `reason` briefly.
 */
export interface EditRejectedMessage {
  type: "deco:edit:rejected";
  changeId: string;
  /** A short text for the person. */
  reason: string;
  /** The section's accepted props, without `__resolveType`. */
  props: EditSectionProps;
}

/** Page → editor: open the editor's asset picker (the site widgets' `pick-asset` rules). */
export interface EditPickAssetMessage {
  type: "deco:edit:pick-asset";
  /** Chosen by the page, 1 to 64 characters, unique among its open requests. */
  requestId: string;
  accept: EditAssetKind;
}

/** Editor → page: the answer to a `pick-asset`. */
export interface EditAssetMessage {
  type: "deco:edit:asset";
  /** The `pick-asset`'s `requestId`. */
  requestId: string;
  /** The chosen asset's URL, as the editor's image or file field stores it, or `null`. */
  url: string | null;
}

/** What the page posts to the editor. */
export type EditToEditorMessage =
  | EditReadyMessage
  | EditChangeMessage
  | EditErrorMessage
  | EditPickAssetMessage;

/** What the editor posts to the page. */
export type EditorToEditMessage =
  | EditStartMessage
  | EditUpdateMessage
  | EditStopMessage
  | EditAssetMessage
  | EditSavedMessage
  | EditRejectedMessage;
