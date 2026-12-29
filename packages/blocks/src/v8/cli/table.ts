/**
 * Plain-text tables for a terminal. With a width, the columns that hold long text (`flex`) shrink first, then the
 * `optional` ones go, the last first; with no width (a pipe, a file, an agent) nothing is cut. Cell text can come from
 * a site's visitors, so it is always cleaned (`cleanText`) before it reaches the terminal.
 */
import type { Paint } from "./color.ts";

export interface Column<T> {
  title: string;
  value: (row: T) => string;
  right?: boolean;
  /** Long text: it is cut with `…` when the table is too wide. */
  flex?: boolean;
  /** It may be left out on a narrow terminal. */
  optional?: boolean;
  /** Colour, applied after the cell is cut and padded. */
  color?: (text: string, row: T) => string;
}

const INDENT = "  ";
const GAP = "  ";
const MIN_FLEX = 14;

/** One line of printable text: no control characters (terminal escapes), no direction overrides, no line breaks. */
export function cleanText(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu, "")
    .trim();
}

const WIDE =
  /[\p{Emoji_Presentation}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/u;
const charWidth = (char: string) => (/[\p{M}\p{Cf}]/u.test(char) ? 0 : WIDE.test(char) ? 2 : 1);

/** The cells of the terminal that `text` takes. */
export function textWidth(text: string): number {
  let width = 0;
  for (const char of text) width += charWidth(char);
  return width;
}

/** `text` in at most `width` cells, with `…` when it is cut. */
export function cut(text: string, width: number): string {
  if (textWidth(text) <= width) return text;
  let out = "";
  let used = 0;
  for (const char of text) {
    if (used + charWidth(char) > width - 1) break;
    out += char;
    used += charWidth(char);
  }
  return width > 0 ? `${out}…` : "";
}

/** `text` in lines of at most `width` cells, broken at spaces; as it is with no width. */
export function wrap(text: string, width: number | undefined): string {
  if (width === undefined) return text;
  const lines = [""];
  for (const word of text.split(" ")) {
    const line = lines.at(-1)!;
    if (line && textWidth(line) + 1 + textWidth(word) > width) lines.push(word);
    else lines[lines.length - 1] = line ? `${line} ${word}` : word;
  }
  return lines.join("\n");
}

/** The table's lines, and the titles of the columns that did not fit. */
export function renderTable<T>(
  columns: Column<T>[],
  rows: T[],
  options: { width?: number; paint: Paint },
): { lines: string[]; hidden: string[] } {
  const limit = options.width ?? Number.POSITIVE_INFINITY;
  let shown = columns.map((column) => {
    const cells = rows.map((row) => cleanText(column.value(row)));
    const natural = Math.max(textWidth(column.title), ...cells.map(textWidth));
    return { column, cells, natural, width: natural };
  });
  const hidden: string[] = [];
  const total = () =>
    INDENT.length + shown.reduce((sum, s) => sum + s.width, 0) + GAP.length * (shown.length - 1);
  const shrink = (min: number) => {
    for (;;) {
      const over = total() - limit;
      if (over <= 0) return true;
      const widest = shown
        .filter((s) => s.column.flex && s.width > min)
        .sort((a, b) => b.width - a.width)[0];
      if (!widest) return false;
      widest.width--;
    }
  };
  while (!shrink(MIN_FLEX)) {
    const last = shown.map((s) => Boolean(s.column.optional)).lastIndexOf(true);
    if (last === -1) {
      shrink(1);
      break;
    }
    hidden.unshift(shown[last]!.column.title);
    shown = shown.filter((_, i) => i !== last);
    for (const s of shown) s.width = s.natural;
  }
  const line = (cell: (s: (typeof shown)[number]) => string, row?: T) =>
    INDENT +
    shown
      .map((s, i) => {
        const text = cut(cell(s), s.width);
        const pad = " ".repeat(s.width - textWidth(text));
        const last = i === shown.length - 1;
        const padded = s.column.right ? pad + text : last ? text : text + pad;
        return row !== undefined && s.column.color ? s.column.color(padded, row) : padded;
      })
      .join(GAP);
  const lines = rows.map((row, i) => line((s) => s.cells[i]!, row));
  if (columns.some((c) => c.title)) lines.unshift(options.paint.dim(line((s) => s.column.title)));
  return { lines, hidden };
}
