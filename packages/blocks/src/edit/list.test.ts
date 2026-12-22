import { describe, expect, it } from "vitest";
import { addItem, blankLike, dropIndex, inRow, moveItem, removeItem } from "./list.ts";

const box = (x: number, y: number, w = 100, h = 100) => ({ x, y, w, h });

describe("list edits", () => {
  it("moveItem moves an item to its new index without mutating", () => {
    const list = ["a", "b", "c", "d"];
    expect(moveItem(list, 0, 2)).toEqual(["b", "c", "a", "d"]);
    expect(moveItem(list, 3, 0)).toEqual(["d", "a", "b", "c"]);
    expect(moveItem(list, 1, 1)).toEqual(list);
    expect(list).toEqual(["a", "b", "c", "d"]);
  });

  it("moveItem leaves the list unchanged for out-of-range indexes", () => {
    expect(moveItem(["a", "b"], -1, 0)).toEqual(["a", "b"]);
    expect(moveItem(["a", "b"], 0, 5)).toEqual(["a", "b"]);
    expect(moveItem([], 0, 0)).toEqual([]);
  });

  it("removeItem drops one item", () => {
    expect(removeItem(["a", "b", "c"], 1)).toEqual(["a", "c"]);
    expect(removeItem(["a"], 0)).toEqual([]);
    expect(removeItem(["a"], 3)).toEqual(["a"]);
  });

  it("addItem appends a blank copy of the last item's shape", () => {
    const posts = [
      { title: "Old", image: { src: "/a.png", alt: "A" }, scale: 1.2, tags: ["x"] },
      {
        title: "Last",
        dek: "Dek",
        image: { src: "/b.png", alt: "B", position: "50% 50%" },
        scale: 1,
      },
    ];
    const next = addItem(posts);
    expect(next).toHaveLength(3);
    expect(next[2]).toEqual({
      title: "",
      dek: "",
      image: { src: "", alt: "", position: "" },
      scale: 1,
    });
    expect(next[1], "the existing items are kept as they are").toBe(posts[1]);
    expect(addItem([])).toEqual([""]);
    expect(addItem(["a", "b"])).toEqual(["a", "b", ""]);
  });

  it("blankLike keeps numbers, booleans and null, empties arrays", () => {
    expect(blankLike({ a: 1, b: true, c: null, d: ["x"], e: { f: "g" } })).toEqual({
      a: 1,
      b: true,
      c: null,
      d: [],
      e: { f: "" },
    });
  });

  it("dropIndex picks the item under the pointer, else the nearest", () => {
    const grid = [box(0, 0), box(110, 0), box(220, 0), box(0, 110)];
    expect(dropIndex(grid, { x: 150, y: 50 }, 0)).toBe(1);
    expect(dropIndex(grid, { x: 50, y: 150 }, 0)).toBe(3);
    // In the gap between 1 and 2, nearer 2's center.
    expect(dropIndex(grid, { x: 216, y: 50 }, 0)).toBe(2);
    // Past the right edge.
    expect(dropIndex(grid, { x: 900, y: 40 }, 3)).toBe(2);
    expect(dropIndex([null, box(0, 0)], { x: 5, y: 5 }, 0)).toBe(1);
    expect(dropIndex([], { x: 5, y: 5 }, 2)).toBe(2);
  });

  it("inRow tells a grid row from a stacked column", () => {
    const row = [box(0, 0), box(110, 0), box(220, 0)];
    const column = [box(0, 0), box(0, 110), box(0, 220)];
    expect(inRow(row, 2)).toBe(true);
    expect(inRow(column, 1)).toBe(false);
    expect(inRow([box(0, 0)], 0)).toBe(false);
    expect(inRow([null, box(0, 0)], 0)).toBe(false);
  });
});
