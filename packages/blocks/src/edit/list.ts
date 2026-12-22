/** What `List` does to an array, without mutating it. */

/** `list` with the item at `from` moved to `to` (it ends at index `to`). Out of range: unchanged. */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const copy = [...list];
  if (from === to || !(from in copy) || !(to in copy)) return copy;
  const [item] = copy.splice(from, 1);
  copy.splice(to, 0, item);
  return copy;
}

/** `list` without the item at `index`. Out of range: unchanged. */
export function removeItem<T>(list: readonly T[], index: number): T[] {
  return list.filter((_, i) => i !== index);
}

/**
 * A new item shaped like `value`: every string blank, numbers and booleans kept, arrays empty,
 * objects copied key by key. A primitive item gives its blank (`""` for a string).
 */
export function blankLike(value: unknown): unknown {
  if (typeof value === "string") return "";
  if (Array.isArray(value)) return [];
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, blankLike(v)]));
  }
  return value;
}

/** `list` with a new item at the end, shaped like the last one (blank strings); `""` when empty. */
export function addItem(list: readonly unknown[]): unknown[] {
  return [...list, list.length > 0 ? blankLike(list[list.length - 1]) : ""];
}

/** A box in the section's coordinates (CSS px). */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Whether two boxes share a row: they overlap vertically by more than half the shorter one. */
function sameRow(a: Rect, b: Rect): boolean {
  const overlap = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return overlap > Math.min(a.h, b.h) / 2;
}

/** Whether item `index` sits in a row with another item (a grid, a row), not stacked alone. */
export function inRow(rects: readonly (Rect | null)[], index: number): boolean {
  const rect = rects[index];
  if (!rect) return false;
  return rects.some((other, i) => i !== index && other !== null && sameRow(rect, other));
}

/**
 * Where a dragged item lands: the item under `point`, else the nearest by center (a gap, the
 * edge of a grid). `from` when there are no boxes.
 */
export function dropIndex(
  rects: readonly (Rect | null)[],
  point: { x: number; y: number },
  from: number,
): number {
  let best = from;
  let bestDistance = Number.POSITIVE_INFINITY;
  rects.forEach((rect, index) => {
    if (!rect) return;
    const inside =
      point.x >= rect.x &&
      point.x <= rect.x + rect.w &&
      point.y >= rect.y &&
      point.y <= rect.y + rect.h;
    const distance = inside
      ? -1
      : Math.hypot(point.x - (rect.x + rect.w / 2), point.y - (rect.y + rect.h / 2));
    if (distance < bestDistance) {
      best = index;
      bestDistance = distance;
    }
  });
  return best;
}
