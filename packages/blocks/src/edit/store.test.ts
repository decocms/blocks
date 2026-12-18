import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditToEditorMessage } from "../protocol/edit.ts";
import { CHANGE_DEBOUNCE_MS, EditStore, editStore } from "./store.ts";

const element = {} as Element;
const session = {
  sectionIndex: 2,
  manifestKey: "journal-cards",
  element,
  props: { title: "A" },
  locale: "en",
  readOnly: false,
  capabilities: [],
};

function setup() {
  const sent: EditToEditorMessage[] = [];
  const store = new EditStore();
  store.connect({ send: (message) => sent.push(message), pickAsset: async () => "/a.png" });
  return { store, sent };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the edit store", () => {
  it("is one per page, on globalThis", () => {
    expect((globalThis as Record<symbol, unknown>)[Symbol.for("decocms.blocks.edit.store")]).toBe(
      editStore,
    );
  });

  it("a change re-renders at once and is sent once, debounced", () => {
    const { store, sent } = setup();
    const listener = vi.fn();
    store.subscribe(listener);
    store.begin(session);
    store.change({ title: "B" });
    store.change({ title: "C" });
    expect(store.getSnapshot()?.props).toEqual({ title: "C" });
    expect(listener).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(CHANGE_DEBOUNCE_MS - 1);
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(sent).toEqual([{ type: "deco:edit:change", sectionIndex: 2, value: { title: "C" } }]);
  });

  it("flush sends at once; nothing is sent twice", () => {
    const { store, sent } = setup();
    store.begin(session);
    store.change({ title: "B" });
    store.flush();
    expect(sent).toEqual([{ type: "deco:edit:change", sectionIndex: 2, value: { title: "B" } }]);
    store.flush();
    vi.advanceTimersByTime(CHANGE_DEBOUNCE_MS * 2);
    expect(sent).toHaveLength(1);
  });

  it("end and a new start send the pending change first", () => {
    const { store, sent } = setup();
    store.begin(session);
    store.change({ title: "B" });
    store.begin({ ...session, sectionIndex: 5, element: {} as Element, props: { x: 1 } });
    expect(sent).toEqual([{ type: "deco:edit:change", sectionIndex: 2, value: { title: "B" } }]);
    store.change({ x: 2 });
    store.end();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({ type: "deco:edit:change", sectionIndex: 5, value: { x: 2 } });
    expect(store.getSnapshot()).toBeNull();
    vi.advanceTimersByTime(CHANGE_DEBOUNCE_MS * 2);
    expect(sent, "nothing is sent twice").toHaveLength(2);
  });

  it("a re-start of the same section keeps local edits and its id", () => {
    const { store } = setup();
    store.begin(session);
    const id = store.getSnapshot()?.id;
    store.change({ title: "Mine" });
    store.begin({ ...session, props: { title: "Older" }, readOnly: true });
    expect(store.getSnapshot()?.id).toBe(id);
    expect(store.getSnapshot()?.props).toEqual({ title: "Mine" });
    expect(store.getSnapshot()?.readOnly).toBe(true);
  });

  it("a re-start without local edits takes the editor's props; another section gets a new id", () => {
    const { store } = setup();
    store.begin(session);
    const id = store.getSnapshot()?.id;
    store.begin({ ...session, props: { title: "Saved" } });
    expect(store.getSnapshot()?.props).toEqual({ title: "Saved" });
    expect(store.getSnapshot()?.id).toBe(id);
    store.begin({ ...session, sectionIndex: 4 });
    expect(store.getSnapshot()?.id).not.toBe(id);
  });

  it("an update replaces the props; another section's is ignored", () => {
    const { store } = setup();
    store.begin(session);
    store.replaceProps(9, { title: "Elsewhere" });
    expect(store.getSnapshot()?.props).toEqual({ title: "A" });
    store.replaceProps(2, { title: "Editor" });
    expect(store.getSnapshot()?.props).toEqual({ title: "Editor" });
  });

  it("an update is ignored while a local edit is unsent or typed; the local one is sent", () => {
    const { store, sent } = setup();
    store.begin(session);
    store.change({ title: "Local" });
    store.replaceProps(2, { title: "Editor" });
    expect(store.getSnapshot()?.props).toEqual({ title: "Local" });
    vi.advanceTimersByTime(CHANGE_DEBOUNCE_MS);
    expect(sent).toEqual([
      { type: "deco:edit:change", sectionIndex: 2, value: { title: "Local" } },
    ]);
    store.setTyping(true);
    store.replaceProps(2, { title: "Editor" });
    expect(store.getSnapshot()?.props).toEqual({ title: "Local" });
    store.setTyping(false);
    store.replaceProps(2, { title: "Editor" });
    expect(store.getSnapshot()?.props).toEqual({ title: "Editor" });
  });

  it("the retargeted node keeps the session", () => {
    const { store } = setup();
    store.begin(session);
    const id = store.getSnapshot()?.id;
    const next = {} as Element;
    store.retarget(next);
    expect(store.getSnapshot()).toMatchObject({ id, element: next });
  });

  it("read-only and no session change nothing; a bad value isn't sent", () => {
    const { store, sent } = setup();
    store.change({ title: "x" });
    expect(store.getSnapshot()).toBeNull();
    store.begin({ ...session, readOnly: true });
    store.change({ title: "x" });
    store.flush();
    expect(store.getSnapshot()?.props).toEqual({ title: "A" });
    store.begin({ ...session, sectionIndex: 7 });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    store.change({ __resolveType: "x" });
    store.flush();
    expect(sent).toEqual([]);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("pickAsset answers null without a session or when read-only", async () => {
    const { store } = setup();
    expect(await store.pickAsset("image")).toBeNull();
    store.begin({ ...session, readOnly: true });
    expect(await store.pickAsset("image")).toBeNull();
    store.begin({ ...session, sectionIndex: 3 });
    expect(await store.pickAsset("image")).toBe("/a.png");
  });

  it("fail reports the error and ends the session", () => {
    const { store, sent } = setup();
    store.begin(session);
    store.fail("boom");
    expect(sent).toEqual([{ type: "deco:edit:error", sectionIndex: 2, message: "boom" }]);
    expect(store.getSnapshot()).toBeNull();
    store.fail("again");
    expect(sent, "no session, nothing to report").toHaveLength(1);
  });
});
