import { describe, expect, it } from "vitest";
import { getPath, MAX_LIST_INDEX, parsePath, setPath } from "./path.ts";

describe("field paths", () => {
  it("parsePath reads dot and bracket segments", () => {
    expect(parsePath("title")).toEqual(["title"]);
    expect(parsePath("link.label")).toEqual(["link", "label"]);
    expect(parsePath("posts[2].image.src")).toEqual(["posts", 2, "image", "src"]);
    expect(parsePath("grid[0][1]")).toEqual(["grid", 0, 1]);
  });

  it("parsePath rejects malformed paths", () => {
    for (const path of [
      "",
      ".a",
      "a.",
      "a..b",
      "a[x]",
      "a[-1]",
      "a.[0]",
      "a[0]b",
      "[0]x",
      "a[",
      "a]",
    ]) {
      expect(parsePath(path), path).toBeNull();
    }
  });

  it("parsePath caps list indexes at 10 000", () => {
    expect(MAX_LIST_INDEX).toBe(10_000);
    expect(parsePath("posts[10000].title")).toEqual(["posts", 10_000, "title"]);
    for (const path of ["posts[10001]", "posts[99999]", "posts[123456789]", "a[0][1e9]"]) {
      expect(parsePath(path), path).toBeNull();
    }
    expect(() => setPath({ posts: [] }, "posts[4294967295]", 1)).toThrow();
  });

  it("getPath reads nested values and misses cleanly", () => {
    const props = { title: "T", posts: [{ title: "a" }, { title: "b", image: { src: "/x.png" } }] };
    expect(getPath(props, "title")).toBe("T");
    expect(getPath(props, "posts[1].image.src")).toBe("/x.png");
    expect(getPath(props, "posts[0].image.src")).toBeUndefined();
    expect(getPath(props, "posts[9].title")).toBeUndefined();
    expect(getPath(props, "title.length")).toBeUndefined();
    expect(getPath(props, "a..b")).toBeUndefined();
    expect(getPath(undefined, "title")).toBeUndefined();
    // Only own keys: nothing from the prototype.
    expect(getPath({}, "constructor")).toBeUndefined();
  });

  it("setPath copies along the path and leaves the rest shared", () => {
    const props = { title: "T", posts: [{ title: "a" }, { title: "b" }], link: { label: "L" } };
    const next = setPath(props, "posts[1].title", "B");
    expect(next.posts).toEqual([{ title: "a" }, { title: "B" }]);
    expect(props.posts[1].title, "the input is not mutated").toBe("b");
    expect(next.posts).not.toBe(props.posts);
    expect(next.posts[0], "untouched items are shared").toBe(props.posts[0]);
    expect(next.link).toBe(props.link);
  });

  it("setPath creates missing steps", () => {
    expect(setPath({}, "link.label", "Go")).toEqual({ link: { label: "Go" } });
    expect(setPath({ posts: [] }, "posts[0].image.src", "/a.png")).toEqual({
      posts: [{ image: { src: "/a.png" } }],
    });
  });

  it("setPath refuses invalid paths, forbidden keys and primitives on the way", () => {
    expect(() => setPath({}, "a..b", 1)).toThrow();
    expect(() => setPath({}, "__proto__.polluted", 1)).toThrow();
    expect(() => setPath({}, "a.constructor", 1)).toThrow();
    expect(() => setPath({ title: "T" }, "title.x", 1)).toThrow();
    expect(() => setPath({ posts: {} }, "posts[0]", 1)).toThrow();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
