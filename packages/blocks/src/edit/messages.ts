/**
 * The page's checks on the edit protocol (`../protocol/edit.ts`): the
 * editor's messages it takes, the props it may send, and how it finds the
 * section the editor named. The editor checks its side with its own copy.
 */
import {
  EDIT_MANIFEST_KEY_ATTRIBUTE,
  EDIT_MAX_CHANGE_BYTES,
  EDIT_MESSAGE,
  EDIT_PROTOCOL_VERSION,
  EDIT_SECTION_INDEX_ATTRIBUTE,
  type EditorToEditMessage,
  type EditSectionProps,
} from "../protocol/edit.ts";

/** A JSON object: not null, not an array, a plain object (what `structuredClone` of JSON gives). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const isIndex = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

/** A `changeId` (and a `requestId`): 1 to 64 characters. */
const isId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 64;

/** Props as the page may keep them: a plain object without `__resolveType`. */
function isProps(value: unknown): value is EditSectionProps {
  return isPlainObject(value) && !Object.hasOwn(value, "__resolveType");
}

/**
 * The editor's message, checked, or `null` when `data` isn't one of them. A
 * malformed `capabilities` counts as none (the `start` itself still applies),
 * as the widget host reads `init`.
 */
export function parseEditorMessage(data: unknown): EditorToEditMessage | null {
  if (!isPlainObject(data)) return null;
  switch (data.type) {
    case EDIT_MESSAGE.start: {
      const { version, sectionIndex, manifestKey, props, locale, readOnly, capabilities } = data;
      if (
        version !== EDIT_PROTOCOL_VERSION ||
        !isIndex(sectionIndex) ||
        typeof manifestKey !== "string" ||
        manifestKey === "" ||
        !isProps(props) ||
        typeof locale !== "string" ||
        typeof readOnly !== "boolean"
      ) {
        return null;
      }
      return {
        type: EDIT_MESSAGE.start,
        version,
        sectionIndex,
        manifestKey,
        props,
        locale,
        readOnly,
        capabilities: Array.isArray(capabilities)
          ? capabilities.filter((c): c is string => typeof c === "string")
          : [],
      };
    }
    case EDIT_MESSAGE.update: {
      const { sectionIndex, props } = data;
      if (!isIndex(sectionIndex) || !isProps(props)) return null;
      return { type: EDIT_MESSAGE.update, sectionIndex, props };
    }
    case EDIT_MESSAGE.stop:
      return isIndex(data.sectionIndex)
        ? { type: EDIT_MESSAGE.stop, sectionIndex: data.sectionIndex }
        : { type: EDIT_MESSAGE.stop };
    case EDIT_MESSAGE.asset: {
      const { requestId, url } = data;
      if (typeof requestId !== "string" || (url !== null && typeof url !== "string")) return null;
      return { type: EDIT_MESSAGE.asset, requestId, url };
    }
    case EDIT_MESSAGE.saved: {
      const { changeId } = data;
      return isId(changeId) ? { type: EDIT_MESSAGE.saved, changeId } : null;
    }
    case EDIT_MESSAGE.rejected: {
      const { changeId, reason, props } = data;
      if (!isId(changeId) || typeof reason !== "string" || !isProps(props)) return null;
      return { type: EDIT_MESSAGE.rejected, changeId, reason, props };
    }
    default:
      return null;
  }
}

/**
 * Why `value` can't be a section's props on the wire (`null` when it can):
 * not a plain object, carries `__resolveType`, isn't JSON, or is bigger than
 * {@link EDIT_MAX_CHANGE_BYTES}. The page checks its `change` with it, and
 * the props of the editor's `start` and `update` (a key order doesn't change
 * the size, so this is the stable JSON's size too).
 */
export function propsProblem(value: unknown): string | null {
  if (!isProps(value)) return "the props must be a plain object without __resolveType";
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    return "the props are not JSON";
  }
  if (new TextEncoder().encode(json).length > EDIT_MAX_CHANGE_BYTES) {
    return `the props are bigger than ${EDIT_MAX_CHANGE_BYTES} bytes`;
  }
  return null;
}

let changeCount = 0;

/** A `changeId`: unique in the page's session, at most 64 characters. */
export function newChangeId(): string {
  changeCount += 1;
  return `c${changeCount.toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** The DOM node the editor's wireframe aligned to section `sectionIndex`. */
export function sectionSelector(manifestKey: string, sectionIndex: number): string {
  return `[${EDIT_MANIFEST_KEY_ATTRIBUTE}="${cssString(manifestKey)}"][${EDIT_SECTION_INDEX_ATTRIBUTE}="${sectionIndex}"]`;
}

/** `value` escaped for a double-quoted CSS string. */
function cssString(value: string): string {
  return value
    .replace(/["\\]/g, "\\$&")
    .replace(/[\n\r\f]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `);
}
