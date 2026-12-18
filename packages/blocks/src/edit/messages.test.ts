import { describe, expect, it } from "vitest";
import { EDIT_MAX_CHANGE_BYTES } from "../protocol/edit.ts";
import { changeProblem, parseEditorMessage, sectionSelector } from "./messages.ts";

const start = {
  type: "deco:edit:start",
  version: 1,
  sectionIndex: 3,
  manifestKey: "journal-cards",
  props: { title: "Riverbank" },
  locale: "pt-BR",
  readOnly: false,
  capabilities: ["pick-asset"],
};

describe("the editor's messages, as the page reads them", () => {
  it("a valid start parses", () => {
    expect(parseEditorMessage(start)).toEqual(start);
  });

  it("a start with a bad field is dropped", () => {
    const bad: Record<string, unknown>[] = [
      { version: 2 },
      { sectionIndex: -1 },
      { sectionIndex: 1.5 },
      { sectionIndex: "3" },
      { manifestKey: "" },
      { manifestKey: 7 },
      { props: null },
      { props: [] },
      { props: new Date() },
      { props: { __resolveType: "journal-cards" } },
      { locale: undefined },
      { readOnly: "no" },
    ];
    for (const patch of bad) {
      expect(parseEditorMessage({ ...start, ...patch }), JSON.stringify(patch)).toBeNull();
    }
  });

  it("a start's malformed capabilities count as none", () => {
    expect(parseEditorMessage({ ...start, capabilities: "pick-asset" })).toMatchObject({
      type: start.type,
      capabilities: [],
    });
    expect(parseEditorMessage({ ...start, capabilities: ["pick-asset", 4] })).toMatchObject({
      capabilities: ["pick-asset"],
    });
    expect(parseEditorMessage({ ...start, capabilities: undefined })).toMatchObject({
      capabilities: [],
    });
  });

  it("update, stop and asset parse; malformed ones and other types are dropped", () => {
    expect(parseEditorMessage({ type: "deco:edit:update", sectionIndex: 0, props: {} })).toEqual({
      type: "deco:edit:update",
      sectionIndex: 0,
      props: {},
    });
    expect(parseEditorMessage({ type: "deco:edit:update", sectionIndex: 0 })).toBeNull();
    expect(parseEditorMessage({ type: "deco:edit:update", props: {} })).toBeNull();
    expect(
      parseEditorMessage({
        type: "deco:edit:update",
        sectionIndex: 0,
        props: { __resolveType: "x" },
      }),
    ).toBeNull();
    expect(parseEditorMessage({ type: "deco:edit:stop", extra: 1 })).toEqual({
      type: "deco:edit:stop",
    });
    expect(parseEditorMessage({ type: "deco:edit:asset", requestId: "r", url: null })).toEqual({
      type: "deco:edit:asset",
      requestId: "r",
      url: null,
    });
    expect(parseEditorMessage({ type: "deco:edit:asset", requestId: "r" })).toBeNull();
    expect(parseEditorMessage({ type: "deco:edit:asset", requestId: 1, url: "/a" })).toBeNull();
    // Page → editor types, and anything else, aren't editor messages.
    for (const data of [
      { type: "deco:edit:ready", version: 1, keys: [] },
      { type: "deco:edit:change", sectionIndex: 0, value: {} },
      { type: "deco:widget:init" },
      null,
      "deco:edit:stop",
      [],
    ]) {
      expect(parseEditorMessage(data), JSON.stringify(data)).toBeNull();
    }
  });

  it("changeProblem lets plain JSON props through and stops the rest", () => {
    expect(changeProblem({ title: "T", posts: [] })).toBeNull();
    expect(changeProblem({})).toBeNull();
    expect(changeProblem([])).toBeTruthy();
    expect(changeProblem(null)).toBeTruthy();
    expect(changeProblem({ __resolveType: "x" })).toBeTruthy();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(changeProblem(cyclic)).toBeTruthy();
    expect(changeProblem({ big: "x".repeat(EDIT_MAX_CHANGE_BYTES) })).toBeTruthy();
    expect(changeProblem({ big: "x".repeat(EDIT_MAX_CHANGE_BYTES - 20) })).toBeNull();
  });

  it("sectionSelector names the key and the index, quoted", () => {
    expect(sectionSelector("journal-cards", 2)).toBe(
      '[data-manifest-key="journal-cards"][data-deco-section-index="2"]',
    );
    expect(sectionSelector('a"b\\c', 0)).toBe(
      '[data-manifest-key="a\\"b\\\\c"][data-deco-section-index="0"]',
    );
    const node = document.createElement("section");
    node.setAttribute("data-manifest-key", 'a"b\\c\nd');
    node.setAttribute("data-deco-section-index", "4");
    document.body.append(node);
    expect(document.querySelector(sectionSelector('a"b\\c\nd', 4))).toBe(node);
    node.remove();
  });
});
