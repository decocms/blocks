import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditToEditorMessage } from "../protocol/edit.ts";
import { CHANGE_DEBOUNCE_MS, EditStore, getEditStore } from "./store.ts";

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
  let ids = 0;
  const store = new EditStore(() => `id${++ids}`);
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
  it("is one per page, on globalThis, made on first use", () => {
    const key = Symbol.for("decocms.blocks.edit.store");
    const slot = globalThis as Record<symbol, unknown>;
    const before = slot[key];
    delete slot[key];
    try {
      const store = getEditStore();
      expect(slot[key]).toBe(store);
      expect(getEditStore()).toBe(store);
    } finally {
      slot[key] = before;
    }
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
    expect(sent).toEqual([
      { type: "deco:edit:error", sectionIndex: 2, message: "boom", manifestKey: "journal-cards" },
    ]);
    expect(store.getSnapshot()).toBeNull();
    store.fail("again");
    expect(sent, "no session, nothing to report").toHaveLength(1);
  });

  it("a pending change is dropped, never sent, when an update or a stop names another index", () => {
    const { store, sent } = setup();
    store.begin(session);
    store.change({ title: "Stale" });
    store.replaceProps(3, { title: "Moved" });
    vi.advanceTimersByTime(CHANGE_DEBOUNCE_MS * 2);
    store.flush();
    expect(sent).toEqual([]);
    store.change({ title: "Again" });
    store.end(4);
    expect(sent).toEqual([]);
    expect(store.getSnapshot()).toBeNull();
    // A stop for the same index (or none) sends it.
    store.begin(session);
    store.change({ title: "Kept" });
    store.end(2);
    expect(sent).toEqual([{ type: "deco:edit:change", sectionIndex: 2, value: { title: "Kept" } }]);
  });

  it("a stale pending change doesn't make a re-start keep the local props", () => {
    const { store } = setup();
    store.begin(session);
    store.change({ title: "Stale" });
    store.replaceProps(3, { title: "Moved" });
    store.begin({ ...session, props: { title: "Editor" } });
    expect(store.getSnapshot()?.props).toEqual({ title: "Editor" });
  });
});

describe("acknowledged changes (change-ack)", () => {
  const acked = { ...session, capabilities: ["pick-asset", "change-ack"] };

  it("an old editor (no change-ack) gets the old shape", () => {
    const { store, sent } = setup();
    store.begin({ ...session, capabilities: ["pick-asset"] });
    store.change({ title: "B" });
    store.flush();
    expect(sent).toEqual([{ type: "deco:edit:change", sectionIndex: 2, value: { title: "B" } }]);
  });

  it("each change carries a new changeId and the section's manifestKey", () => {
    const { store, sent } = setup();
    store.begin(acked);
    store.change({ title: "B" });
    store.flush();
    store.change({ title: "C" });
    store.end();
    expect(sent).toEqual([
      {
        type: "deco:edit:change",
        sectionIndex: 2,
        value: { title: "B" },
        changeId: "id1",
        manifestKey: "journal-cards",
      },
      {
        type: "deco:edit:change",
        sectionIndex: 2,
        value: { title: "C" },
        changeId: "id2",
        manifestKey: "journal-cards",
      },
    ]);
  });

  it("the default changeIds are unique and at most 64 characters", () => {
    const sent: EditToEditorMessage[] = [];
    const store = new EditStore();
    store.connect({ send: (m) => sent.push(m), pickAsset: async () => null });
    store.begin(acked);
    for (let i = 0; i < 50; i++) {
      store.change({ title: String(i) });
      store.flush();
    }
    const ids = sent.map((m) => (m as { changeId: string }).changeId);
    expect(new Set(ids).size).toBe(50);
    for (const id of ids) expect(id).toMatch(/^.{1,64}$/);
  });

  it("rejected: the editor's props come back, the unsent edit and the edited mark go, the reason shows", () => {
    const { store, sent } = setup();
    const listener = vi.fn();
    store.subscribe(listener);
    store.begin(acked);
    store.change({ title: "Bad" });
    store.flush();
    store.change({ title: "Worse" }); // unsent when the answer comes
    store.rejected("id1", "Unknown key", { title: "A" });
    expect(store.getSnapshot()).toMatchObject({
      props: { title: "A" },
      rejection: { reason: "Unknown key" },
    });
    vi.advanceTimersByTime(CHANGE_DEBOUNCE_MS * 2);
    expect(sent, "the unsent edit is dropped").toHaveLength(1);
    // A re-start takes the editor's props: nothing rejected is kept.
    store.begin({ ...acked, props: { title: "Saved" } });
    expect(store.getSnapshot()?.props).toEqual({ title: "Saved" });
    // An update applies again (nothing unsent).
    store.replaceProps(2, { title: "Side form" });
    expect(store.getSnapshot()?.props).toEqual({ title: "Side form" });
  });

  it("rejected for a section no longer in edit only forgets the change", () => {
    const { store } = setup();
    store.begin(acked);
    store.change({ title: "Bad" });
    store.flush();
    store.begin({ ...acked, sectionIndex: 5, element: {} as Element, props: { x: 1 } });
    store.change({ x: 2 });
    store.rejected("id1", "Unknown key", { title: "A" });
    expect(store.getSnapshot()).toMatchObject({
      sectionIndex: 5,
      props: { x: 2 },
      rejection: null,
    });
  });

  it("rejected for the same section after a stop and a new start still puts the editor's props back", () => {
    const { store } = setup();
    store.begin(acked);
    store.change({ title: "Bad" });
    store.end();
    store.begin({ ...acked, props: { title: "Bad" } });
    store.rejected("id1", "Schema", { title: "A" });
    expect(store.getSnapshot()?.props).toEqual({ title: "A" });
  });

  it("saved and unknown or repeated answers change nothing", () => {
    const { store } = setup();
    store.begin(acked);
    store.change({ title: "B" });
    store.flush();
    store.saved("id1");
    store.rejected("id1", "late", { title: "A" });
    store.rejected("nope", "forged", { title: "A" });
    expect(store.getSnapshot()).toMatchObject({ props: { title: "B" }, rejection: null });
  });
});
