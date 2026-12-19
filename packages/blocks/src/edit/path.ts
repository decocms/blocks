/**
 * Field paths in a section's props: dot and bracket segments (`title`, `link.label`,
 * `posts[2].image.src`). `setPath` never mutates: it copies each object and array on the way down.
 */

type PathSegment = string | number;

/** The largest list index a path may name: a `setPath` past it would allocate a huge sparse array. */
export const MAX_LIST_INDEX = 10_000;

/**
 * `path` split into keys and array indexes, or `null` when it isn't a valid
 * path (or names an index above {@link MAX_LIST_INDEX}).
 */
export function parsePath(path: string): PathSegment[] | null {
  const segments: PathSegment[] = [];
  const pattern = /([^.[\]]+)|\[(\d{1,5})\]/y;
  let at = 0;
  while (at < path.length) {
    if (segments.length > 0 && path[at] === ".") {
      at += 1;
      if (path[at] === "[" || at === path.length) return null;
    }
    pattern.lastIndex = at;
    const match = pattern.exec(path);
    if (!match) return null;
    if (match[2] !== undefined && Number(match[2]) > MAX_LIST_INDEX) return null;
    segments.push(match[2] !== undefined ? Number(match[2]) : match[1]);
    at = pattern.lastIndex;
    if (at < path.length && path[at] !== "." && path[at] !== "[") return null;
  }
  return segments.length > 0 ? segments : null;
}

/** The value at `path`, or `undefined` when the path or any step is missing. */
export function getPath(value: unknown, path: string): unknown {
  const segments = parsePath(path);
  if (!segments) return undefined;
  let current = value;
  for (const segment of segments) {
    if (current === null || typeof current !== "object") return undefined;
    if (!Object.hasOwn(current, segment)) return undefined;
    current = (current as Record<PathSegment, unknown>)[segment];
  }
  return current;
}

const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);

/**
 * A copy of `root` with `next` at `path`. Missing steps are created (an object for a key, an
 * array for an index). Throws on an invalid path, a forbidden key (`__proto__`), or a step that
 * holds a primitive.
 */
export function setPath<T extends object>(root: T, path: string, next: unknown): T {
  const segments = parsePath(path);
  if (!segments) throw new Error(`Invalid field path "${path}"`);
  const write = (current: unknown, index: number): unknown => {
    const segment = segments[index];
    if (typeof segment === "string" && FORBIDDEN.has(segment)) {
      throw new Error(`Invalid field path "${path}"`);
    }
    const leaf = index === segments.length - 1;
    if (typeof segment === "number") {
      if (current !== undefined && !Array.isArray(current)) {
        throw new Error(`"${path}": step ${index} is not an array`);
      }
      const copy = [...((current as unknown[] | undefined) ?? [])];
      copy[segment] = leaf ? next : write(copy[segment], index + 1);
      return copy;
    }
    if (current !== undefined && (current === null || typeof current !== "object")) {
      throw new Error(`"${path}": step ${index} is not an object`);
    }
    const copy = {
      ...((current as Record<string, unknown> | undefined) ?? {}),
    };
    copy[segment] = leaf ? next : write(copy[segment], index + 1);
    return copy;
  };
  return write(root, 0) as T;
}
