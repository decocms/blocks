/**
 * `@decocms/blocks/edit`: editing a section inside the deco Editor's preview,
 * the framework-free core (no React; the React components are in
 * `@decocms/blocks/edit/react`). Protocol: `@decocms/blocks/protocol`,
 * `EDIT_MESSAGE`.
 *
 * - `connectEditor`: the page's side of the protocol; `null` unless a trusted
 *   editor frames the page. A page in a frame imports this subpath lazily, so
 *   a visitor downloads none of it.
 * - `getEditStore` / `EditStore`: the section in edit (start, update, stop,
 *   local changes sent debounced and flushed, change ids and the editor's
 *   acknowledgements, asset requests).
 * - `parsePath` / `getPath` / `setPath`, `moveItem` / `removeItem` /
 *   `addItem` / `blankLike`, `dropIndex` / `inRow`: what an edit UI does to
 *   the props and the items of a list.
 * - `parseEditorMessage`, `propsProblem`, `sectionSelector`: the protocol's
 *   checks, for a host written on another stack.
 */
export {
  type ConnectEditorOptions,
  connectEditor,
  type EditorChannel,
  FIND_SECTION_MS,
  PICK_ASSET_TIMEOUT_MS,
} from "./channel.ts";
export {
  addItem,
  blankLike,
  dropIndex,
  inRow,
  moveItem,
  type Rect,
  removeItem,
} from "./list.ts";
export {
  parseEditorMessage,
  propsProblem,
  sectionSelector,
} from "./messages.ts";
export { getPath, MAX_LIST_INDEX, parsePath, setPath } from "./path.ts";
export {
  CHANGE_DEBOUNCE_MS,
  type EditSession,
  type EditSessionStart,
  EditStore,
  type EditTransport,
  getEditStore,
} from "./store.ts";
