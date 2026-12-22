// @vitest-environment jsdom
/**
 * The core's editor channel, with no React: trust, `ready`, `start`/`update`/`stop`, the size
 * limits, asset requests (answer, timeout, cancel) and the editor's acknowledgements.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EDIT_MAX_CHANGE_BYTES, EDIT_MESSAGE } from "../protocol/edit.ts";
import {
  CHANGE_DEBOUNCE_MS,
  connectEditor,
  type EditorChannel,
  EditStore,
  PICK_ASSET_TIMEOUT_MS,
} from "./index.ts";

const EDITOR = "https://editor.decocms.com";
const STUDIO = "https://studio.decocms.com";
const realParent = window.parent;

let channel: EditorChannel | null = null;
let frame: HTMLIFrameElement | null = null;

beforeEach(() => {
  document.body.innerHTML =
    '<section data-manifest-key="cards" data-deco-section-index="0"></section>' +
    '<section data-manifest-key="cards" data-deco-section-index="1"></section>';
});
afterEach(() => {
  channel?.close();
  channel = null;
  Object.defineProperty(window, "parent", {
    value: realParent,
    configurable: true,
  });
  delete (window.location as { ancestorOrigins?: unknown }).ancestorOrigins;
  frame?.remove();
  frame = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function framed(ancestors?: string[]) {
  frame = document.body.appendChild(document.createElement("iframe"));
  const parent = frame.contentWindow as Window;
  const posted = vi.spyOn(parent, "postMessage").mockImplementation(() => {});
  Object.defineProperty(window, "parent", {
    value: parent,
    configurable: true,
  });
  if (ancestors) {
    Object.defineProperty(window.location, "ancestorOrigins", {
      value: ancestors,
      configurable: true,
    });
  }
  const send = (data: unknown, origin = EDITOR, source: Window | null = parent) =>
    window.dispatchEvent(new MessageEvent("message", { data, origin, source }));
  const sent = () => posted.mock.calls.map(([message]) => message as Record<string, unknown>);
  return { parent, posted, send, sent };
}

const start = (extra: Record<string, unknown> = {}) => ({
  type: EDIT_MESSAGE.start,
  version: 1,
  sectionIndex: 0,
  manifestKey: "cards",
  props: { title: "A" },
  locale: "en",
  readOnly: false,
  capabilities: ["pick-asset", "change-ack"],
  ...extra,
});

function connected(ancestors = [EDITOR]) {
  const page = framed(ancestors);
  let ids = 0;
  const store = new EditStore(() => `c${++ids}`);
  channel = connectEditor({ trustedOrigins: [EDITOR, STUDIO], store });
  channel?.ready(["cards"], "/");
  page.posted.mockClear();
  return { ...page, store };
}

describe("connectEditor", () => {
  it("connects nothing outside a trusted frame", () => {
    expect(connectEditor({ trustedOrigins: [EDITOR] })).toBeNull();
    framed(["https://evil.example"]);
    expect(connectEditor({ trustedOrigins: [EDITOR] })).toBeNull();
    expect(connectEditor({ trustedOrigins: ["https://*.decocms.com", "nope"] })).toBeNull();
  });

  it("posts ready to the named parent; a new location ends the edit", () => {
    const page = framed([EDITOR]);
    const store = new EditStore();
    channel = connectEditor({ trustedOrigins: [EDITOR], store });
    channel?.ready(["cards", "cards"], "/a");
    expect(page.posted.mock.calls).toEqual([
      [{ type: "deco:edit:ready", version: 1, keys: ["cards"] }, EDITOR],
    ]);
    page.send(start());
    expect(store.getSnapshot()).not.toBeNull();
    channel?.ready(["cards"], "/a");
    expect(store.getSnapshot(), "the same location keeps it").not.toBeNull();
    channel?.ready(["cards"], "/b");
    expect(store.getSnapshot()).toBeNull();
  });

  it("refuses a start or an update bigger than the limit, with error", () => {
    const page = connected();
    const big = { title: "x".repeat(EDIT_MAX_CHANGE_BYTES) };
    page.send(start({ props: big }));
    expect(page.store.getSnapshot()).toBeNull();
    expect(page.sent()).toEqual([
      expect.objectContaining({
        type: "deco:edit:error",
        sectionIndex: 0,
        manifestKey: "cards",
      }),
    ]);
    page.posted.mockClear();
    page.send(start());
    page.send({ type: EDIT_MESSAGE.update, sectionIndex: 0, props: big });
    expect(page.store.getSnapshot()?.props).toEqual({ title: "A" });
    expect(page.sent()).toEqual([
      expect.objectContaining({
        type: "deco:edit:error",
        sectionIndex: 0,
        manifestKey: "cards",
      }),
    ]);
  });

  it("an error for a key it didn't list carries the manifest key", () => {
    const page = connected();
    page.send(start({ manifestKey: "other" }));
    expect(page.sent()).toEqual([
      {
        type: "deco:edit:error",
        sectionIndex: 0,
        manifestKey: "other",
        message: 'The section "other" can\'t be edited in the preview',
      },
    ]);
  });

  it("rejected (end to end): the page shows the editor's props again", () => {
    const page = connected();
    page.send(start());
    page.store.change({ title: "Bad" });
    page.store.flush();
    expect(page.sent()).toEqual([
      {
        type: "deco:edit:change",
        sectionIndex: 0,
        value: { title: "Bad" },
        changeId: "c1",
        manifestKey: "cards",
      },
    ]);
    page.send({ type: EDIT_MESSAGE.saved, changeId: "c1" });
    page.store.change({ title: "Worse" });
    page.store.flush();
    page.send({
      type: EDIT_MESSAGE.rejected,
      changeId: "c2",
      reason: "Unknown key",
      props: { title: "A" },
    });
    expect(page.store.getSnapshot()).toMatchObject({
      props: { title: "A" },
      rejection: { reason: "Unknown key" },
    });
  });

  it("a stop naming another index drops the pending change", () => {
    vi.useFakeTimers();
    const page = connected();
    page.send(start());
    page.store.change({ title: "Stale" });
    page.send({ type: EDIT_MESSAGE.stop, sectionIndex: 1 });
    vi.advanceTimersByTime(CHANGE_DEBOUNCE_MS * 2);
    expect(page.sent()).toEqual([]);
  });

  it("an update for another index drops the pending change", () => {
    vi.useFakeTimers();
    const page = connected();
    page.send(start());
    page.store.change({ title: "Stale" });
    page.send({
      type: EDIT_MESSAGE.update,
      sectionIndex: 1,
      props: { title: "B" },
    });
    vi.advanceTimersByTime(CHANGE_DEBOUNCE_MS * 2);
    page.send({ type: EDIT_MESSAGE.stop });
    expect(page.sent()).toEqual([]);
  });

  it("pickAsset resolves null after 60 s without an answer, and forgets the id", async () => {
    vi.useFakeTimers();
    const page = connected();
    page.send(start());
    const picked = page.store.pickAsset("image");
    const [request] = page.sent() as { type: string; requestId: string }[];
    expect(request.type).toBe("deco:edit:pick-asset");
    vi.advanceTimersByTime(PICK_ASSET_TIMEOUT_MS - 1);
    let settled = false;
    void picked.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    vi.advanceTimersByTime(1);
    expect(await picked).toBeNull();
    page.send({
      type: EDIT_MESSAGE.asset,
      requestId: request.requestId,
      url: "/late.png",
    });
    expect(page.store.getSnapshot()?.props).toEqual({ title: "A" });
  });

  it("pickAsset resolves null when its signal aborts (the cancel button)", async () => {
    const page = connected();
    page.send(start());
    const controller = new AbortController();
    const picked = page.store.pickAsset("image", controller.signal);
    controller.abort();
    expect(await picked).toBeNull();
    expect(await page.store.pickAsset("image", controller.signal)).toBeNull();
    expect(page.sent(), "an aborted signal asks nothing").toHaveLength(1);
  });

  it("close stops listening", () => {
    const page = connected();
    channel?.close();
    page.send(start());
    expect(page.store.getSnapshot()).toBeNull();
  });
});

describe("the core", () => {
  it("imports no React and no React layer", () => {
    const dir = import.meta.dirname;
    const files = readdirSync(dir).filter((f) => /\.tsx?$/.test(f) && !f.includes(".test."));
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      expect(file, "the core has no .tsx").toMatch(/\.ts$/);
      const code = readFileSync(join(dir, file), "utf-8");
      expect(code, file).not.toMatch(/from ["'](react|react-dom)(\/[^"']*)?["']/);
      expect(code, file).not.toMatch(/from ["']\.\/react\//);
    }
  });

  it("the React layer reaches the core only through its public index", () => {
    const dir = join(import.meta.dirname, "react");
    for (const file of readdirSync(dir).filter((f) => !f.includes(".test."))) {
      const code = readFileSync(join(dir, file), "utf-8");
      for (const [, specifier] of code.matchAll(/from ["']([^"']+)["']/g)) {
        if (specifier.startsWith("../")) {
          expect(specifier, file).toMatch(/^\.\.\/index\.ts$|^\.\.\/\.\.\/protocol\/index\.ts$/);
        }
      }
    }
  });
});
