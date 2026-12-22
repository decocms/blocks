"use client";

/**
 * The editing UI a section's `Edit` renders (`./define.tsx` imports this chunk lazily, so a
 * visitor never downloads it): `Section` (the real component with the current props, plus a layer
 * for the controls), and the primitives `Text`, `Image` and `List`. A primitive finds its element
 * with `at`, a CSS selector inside the section (inside the item, within `List`), and edits the
 * field at `field`, a dot/bracket path of the props (`title`, `posts[2].title`). The controls are
 * drawn over the real elements and follow them (resize, scroll, each render); the real component
 * re-renders after each change. Every control is a focusable button named after its field, and
 * a group of controls shows on hover and while the focus is in its item or on the controls.
 *
 * Built only on `@decocms/blocks/edit`'s public API (`../index.ts`).
 */
import {
  type ComponentType,
  createContext,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { EditSectionProps } from "../../protocol/index.ts";
import {
  addItem,
  dropIndex,
  getEditStore,
  getPath,
  inRow,
  moveItem,
  type Rect,
  removeItem,
  setPath,
} from "../index.ts";
import type { EditApi, EditProps, EditSet } from "./define.tsx";
import { chip, EDIT_CSS, GripIcon, ICONS, Icon, type Labels, labelsFor, ui } from "./ui.tsx";

type SectionProps = EditSectionProps;

interface EditContextValue {
  View: ComponentType<any>;
  props: SectionProps;
  readOnly: boolean;
  t: Labels;
  set: EditSet<SectionProps>;
}

const EditContext = /* @__PURE__ */ createContext<EditContextValue | null>(null);

interface Frame {
  root: HTMLElement;
  /** Where the real component renders: the primitives search it, never the controls. */
  content: HTMLElement;
  /** Bumps when the page moves under the controls (resize, scroll, a DOM change). */
  tick: number;
  /** The pointer, in the section's coordinates, while it is over the section. */
  pointer: { x: number; y: number } | null;
  /** The focused element inside the section (its content or a control), else `null`. */
  focus: Element | null;
}

const FrameContext = /* @__PURE__ */ createContext<Frame | null>(null);

/** Where a primitive's `at` is searched: the item inside `List`, else the section. */
const ScopeContext = /* @__PURE__ */ createContext<Element | null>(null);

/** An item is being dragged: the items' own controls hide meanwhile. */
const DraggingContext = /* @__PURE__ */ createContext(false);

/** How long the editor's refusal of a change shows over the section. */
const REJECTION_MS = 5000;

const within = (element: Element | null, focus: Element | null) =>
  !!element && !!focus && element.contains(focus);

function useEdit(): EditContextValue {
  const value = useContext(EditContext);
  if (!value) throw new Error("Use the edit primitives inside defineEdit's render");
  return value;
}

/**
 * `element`'s box in `root`'s coordinates, cut by every clipping ancestor in between (a
 * horizontally scrolled row), or `null` when nothing of it shows.
 */
function measure(element: Element, root: Element): Rect | null {
  const rect = element.getBoundingClientRect();
  let { left, top, right, bottom } = rect;
  for (let a = element.parentElement; a && a !== root; a = a.parentElement) {
    const style = getComputedStyle(a);
    const clipX = style.overflowX !== "visible";
    const clipY = style.overflowY !== "visible";
    if (!clipX && !clipY) continue;
    const box = a.getBoundingClientRect();
    if (clipX) [left, right] = [Math.max(left, box.left), Math.min(right, box.right)];
    if (clipY) [top, bottom] = [Math.max(top, box.top), Math.min(bottom, box.bottom)];
  }
  if (right - left < 1 || bottom - top < 1) return null;
  const origin = root.getBoundingClientRect();
  return {
    x: left - origin.left,
    y: top - origin.top,
    w: right - left,
    h: bottom - top,
  };
}

const sameRect = (a: Rect | null, b: Rect | null) =>
  a === b || (!!a && !!b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h);

const contains = (rect: Rect | null, point: { x: number; y: number } | null, pad = 0) =>
  !!rect &&
  !!point &&
  point.x >= rect.x - pad &&
  point.x <= rect.x + rect.w + pad &&
  point.y >= rect.y - pad &&
  point.y <= rect.y + rect.h + pad;

function query(scope: Element, at: string, all: true): Element[];
function query(scope: Element, at: string, all: false): Element | null;
function query(scope: Element, at: string, all: boolean) {
  try {
    return all ? [...scope.querySelectorAll(at)] : scope.querySelector(at);
  } catch {
    console.warn(`[deco] edit: invalid selector "${at}"`);
    return all ? [] : null;
  }
}

/** The element `at` names in the current scope and its box, re-measured after every render. */
function useTarget(at: string): {
  element: HTMLElement | null;
  rect: Rect | null;
} {
  const frame = useContext(FrameContext);
  const scope = useContext(ScopeContext) ?? frame?.content ?? null;
  const [target, setTarget] = useState<{
    element: HTMLElement | null;
    rect: Rect | null;
  }>({
    element: null,
    rect: null,
  });
  useLayoutEffect(() => {
    const found = scope ? query(scope, at, false) : null;
    const element = found instanceof HTMLElement ? found : null;
    const rect = element && frame ? measure(element, frame.root) : null;
    setTarget((prev) =>
      prev.element === element && sameRect(prev.rect, rect) ? prev : { element, rect },
    );
  });
  return target;
}

/** A section's `Edit`, once the editing UI loaded: runs `render` with the primitives. */
export default function EditRenderer({
  render,
  View,
  props,
  locale,
  readOnly,
}: EditProps<SectionProps> & { render: (api: EditApi<SectionProps>) => ReactNode }) {
  // The session this `Edit` was mounted for (`EditableSection` keys it by session): a late `set`
  // (an asset picked after the edit moved on) changes nothing.
  const [sessionId] = useState(() => getEditStore().getSnapshot()?.id ?? null);
  const set = useMemo<EditSet<SectionProps>>(
    () => (fieldOrUpdate: string | ((props: SectionProps) => SectionProps), value?: unknown) => {
      const store = getEditStore();
      const session = store.getSnapshot();
      if (!session || session.id !== sessionId || session.readOnly) return;
      try {
        store.change(
          typeof fieldOrUpdate === "function"
            ? fieldOrUpdate(session.props)
            : setPath(session.props, fieldOrUpdate, value),
        );
      } catch (error) {
        console.error("[deco] edit:", error);
      }
    },
    [sessionId],
  );
  const context = useMemo<EditContextValue>(
    () => ({ View, props, readOnly, t: labelsFor(locale), set }),
    [View, props, readOnly, locale, set],
  );
  return (
    <EditContext.Provider value={context}>
      {render({ Section, props, set, Text, Image, List, locale, readOnly })}
    </EditContext.Provider>
  );
}

function Section({ children }: { children?: ReactNode }) {
  const { View, props } = useEdit();
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  return (
    <div ref={setRoot} data-deco-edit-root="" style={{ position: "relative" }}>
      <style>{EDIT_CSS}</style>
      <div ref={setContent}>
        <View {...props} />
      </div>
      {root && content && (
        <Overlay root={root} content={content}>
          {children}
        </Overlay>
      )}
    </div>
  );
}

/** The editor's latest refusal of a change, shown for {@link REJECTION_MS}. */
function useRejection(): string | null {
  const store = getEditStore();
  const rejection = useSyncExternalStore(
    store.subscribe,
    () => store.getSnapshot()?.rejection ?? null,
    () => null,
  );
  const [shown, setShown] = useState<{ id: number; reason: string } | null>(null);
  useEffect(() => {
    if (!rejection) return;
    setShown(rejection);
    const timer = setTimeout(
      () => setShown((current) => (current?.id === rejection.id ? null : current)),
      REJECTION_MS,
    );
    return () => clearTimeout(timer);
  }, [rejection]);
  return shown?.reason ?? null;
}

/**
 * The controls' layer, over the section. It owns the pointer, the focus and the re-measure tick,
 * so the pointer moving re-renders the controls and not the section.
 */
function Overlay({
  root,
  content,
  children,
}: {
  root: HTMLElement;
  content: HTMLElement;
  children?: ReactNode;
}) {
  const { t } = useEdit();
  const [tick, setTick] = useState(0);
  const [client, setClient] = useState<{ x: number; y: number } | null>(null);
  const [origin, setOrigin] = useState({ x: 0, y: 0 });
  const [focus, setFocus] = useState<Element | null>(null);
  const rejection = useRejection();

  useEffect(() => {
    let frame: ReturnType<typeof nextFrame> | 0 = 0;
    const bump = () => {
      if (frame) return;
      frame = nextFrame(() => {
        frame = 0;
        setTick((t) => t + 1);
      });
    };
    const onMove = (event: PointerEvent) => setClient({ x: event.clientX, y: event.clientY });
    const onLeave = () => setClient(null);
    const onFocusIn = (event: FocusEvent) => setFocus(event.target as Element | null);
    const onFocusOut = (event: FocusEvent) => {
      const next = event.relatedTarget as Element | null;
      setFocus(next && root.contains(next) ? next : null);
    };
    // Editing, a link doesn't navigate (the editor's wireframe cancels it too).
    const onClick = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (target?.closest?.("a[href]") && content.contains(target)) event.preventDefault();
    };
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(bump) : null;
    resize?.observe(content);
    const mutations = new MutationObserver(bump);
    mutations.observe(content, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    root.addEventListener("pointermove", onMove);
    root.addEventListener("pointerleave", onLeave);
    root.addEventListener("focusin", onFocusIn);
    root.addEventListener("focusout", onFocusOut);
    root.addEventListener("click", onClick, true);
    content.addEventListener("load", bump, true);
    addEventListener("resize", bump, { passive: true });
    addEventListener("scroll", bump, { capture: true, passive: true });
    document.fonts?.ready.then(bump, () => {});
    return () => {
      if (frame) cancelFrame(frame);
      resize?.disconnect();
      mutations.disconnect();
      root.removeEventListener("pointermove", onMove);
      root.removeEventListener("pointerleave", onLeave);
      root.removeEventListener("focusin", onFocusIn);
      root.removeEventListener("focusout", onFocusOut);
      root.removeEventListener("click", onClick, true);
      content.removeEventListener("load", bump, true);
      removeEventListener("resize", bump);
      removeEventListener("scroll", bump, { capture: true });
    };
  }, [root, content]);

  useLayoutEffect(() => {
    const rect = root.getBoundingClientRect();
    setOrigin((prev) =>
      prev.x === rect.left && prev.y === rect.top ? prev : { x: rect.left, y: rect.top },
    );
  });

  const frame = useMemo<Frame>(
    () => ({
      root,
      content,
      tick,
      pointer: client ? { x: client.x - origin.x, y: client.y - origin.y } : null,
      focus,
    }),
    [root, content, tick, client, origin, focus],
  );

  return (
    <div
      data-deco-edit-overlay=""
      style={{
        position: "absolute",
        inset: 0,
        pointerEvents: "none",
        zIndex: 2147483000,
      }}
    >
      <FrameContext.Provider value={frame}>{children}</FrameContext.Provider>
      <div
        role="status"
        aria-live="polite"
        data-deco-edit-rejection=""
        style={
          rejection
            ? {
                ...chip,
                left: "50%",
                top: 8,
                transform: "translateX(-50%)",
                height: "auto",
                maxWidth: "min(90%, 420px)",
                padding: "8px 12px",
                gap: 8,
                lineHeight: 1.35,
                color: ui.danger,
                cursor: "default",
              }
            : { position: "absolute", width: 1, height: 1, overflow: "hidden" }
        }
      >
        {rejection && (
          <>
            <strong>{t.notSaved}:</strong> {rejection}
          </>
        )}
      </div>
    </div>
  );
}

/** The next frame, or a timer where there is no `requestAnimationFrame`. */
function nextFrame(callback: () => void): number | ReturnType<typeof setTimeout> {
  return typeof requestAnimationFrame === "function"
    ? requestAnimationFrame(callback)
    : setTimeout(callback, 16);
}

function cancelFrame(handle: number | ReturnType<typeof setTimeout>): void {
  if (typeof cancelAnimationFrame === "function" && typeof handle === "number") {
    cancelAnimationFrame(handle);
  } else {
    clearTimeout(handle);
  }
}

function setEditable(element: HTMLElement): void {
  element.setAttribute("contenteditable", "plaintext-only");
  // An older browser ignores the value: rich editing, read back as plain text on commit.
  if ("isContentEditable" in element && !element.isContentEditable) {
    element.setAttribute("contenteditable", "true");
  }
}

/** Sets `name` on `element` for the edit, and gives back what was there before. */
function lend(element: HTMLElement, name: string, value: string): () => void {
  const before = element.getAttribute(name);
  element.setAttribute(name, value);
  return () => {
    if (before === null) element.removeAttribute(name);
    else element.setAttribute(name, before);
  };
}

function Text({
  field,
  at,
  placeholder,
  label,
}: {
  field: string;
  at: string;
  placeholder?: string;
  label?: string;
}) {
  const { readOnly, set, t } = useEdit();
  const frame = useContext(FrameContext);
  const { element, rect } = useTarget(at);
  const [focused, setFocused] = useState(false);
  const dragging = useContext(DraggingContext);
  const hint = placeholder ?? t.typeHere;
  const name = label ?? field;

  useLayoutEffect(() => {
    if (!element || readOnly) return;
    // The text is the element's only content, so React writes it as one `textContent`: setting
    // it back never breaks React's nodes. An element with markup inside isn't editable as text.
    if (element.children.length > 0 || element.childNodes.length > 1) {
      console.warn(`[deco] edit: "${at}" holds more than text; it is not editable as "${field}"`);
      return;
    }
    const store = getEditStore();
    let before = "";
    let reverted = false;
    const saved = () => {
      const value = getPath(store.getSnapshot()?.props, field);
      return typeof value === "string" ? value : "";
    };
    const onFocus = () => {
      before = element.textContent ?? "";
      reverted = false;
      store.setTyping(true);
      setFocused(true);
    };
    const onBlur = () => {
      store.setTyping(false);
      setFocused(false);
      if (reverted) return;
      const next = (element.textContent ?? "").replace(/\s*[\r\n]+\s*/g, " ");
      // One text node again, as React rendered it.
      if (element.textContent !== next || element.childNodes.length > 1) {
        element.textContent = next;
      }
      if (next !== saved()) set(field, next);
      store.flush();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === "Enter") {
        event.preventDefault();
        element.blur();
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        element.textContent = before;
        reverted = true;
        element.blur();
      }
    };
    setEditable(element);
    const restore = [
      lend(element, "data-deco-edit-text", ""),
      lend(element, "data-deco-placeholder", hint),
      lend(element, "role", "textbox"),
      lend(element, "aria-label", name),
      lend(element, "aria-multiline", "false"),
    ];
    element.addEventListener("focus", onFocus);
    element.addEventListener("blur", onBlur);
    element.addEventListener("keydown", onKeyDown);
    return () => {
      if (document.activeElement === element) store.setTyping(false);
      element.removeEventListener("focus", onFocus);
      element.removeEventListener("blur", onBlur);
      element.removeEventListener("keydown", onKeyDown);
      element.removeAttribute("contenteditable");
      for (const undo of restore) undo();
    };
  }, [element, readOnly, field, at, hint, name, set]);

  if (readOnly || !rect) return null;
  const hovered = !dragging && contains(rect, frame?.pointer ?? null, 2);
  if (!hovered && !focused) return null;
  return (
    <>
      <div
        style={{
          position: "absolute",
          left: rect.x - 4,
          top: rect.y - 3,
          width: rect.w + 8,
          height: rect.h + 6,
          borderRadius: 10,
          boxShadow: focused
            ? `0 0 0 2px ${ui.lime}, 0 0 0 3px rgba(10,10,9,.35)`
            : `0 0 0 1.5px ${ui.lime}, 0 0 0 2.5px rgba(10,10,9,.18)`,
          background: focused ? "rgba(208,236,26,.08)" : "transparent",
        }}
      />
      {focused && (
        <div
          aria-hidden="true"
          style={{
            ...chip,
            cursor: "default",
            height: 24,
            padding: "0 8px",
            fontSize: 11.5,
            color: ui.muted,
            whiteSpace: "nowrap",
            // Beside the text when there is room, else above it: never over the next line.
            ...(frame && rect.x + rect.w + 200 < frame.root.clientWidth
              ? { left: rect.x + rect.w + 12, top: rect.y + rect.h / 2 - 12 }
              : { left: rect.x - 4, top: rect.y - 34 }),
          }}
        >
          {t.textHint}
        </div>
      )}
    </>
  );
}

function Image({ field, at, label }: { field: string; at: string; label?: string }) {
  const { readOnly, set, t, props } = useEdit();
  const frame = useContext(FrameContext);
  const { element, rect } = useTarget(at);
  const [picking, setPicking] = useState<AbortController | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  const dragging = useContext(DraggingContext);

  // While picking, the focus waits on "Cancel"; after, it goes back to the button.
  useEffect(() => {
    if (picking) {
      cancel.current?.focus();
      return;
    }
    if (!refocus.current) return;
    refocus.current = false;
    button.current?.focus();
  }, [picking]);

  if (readOnly || !rect || (dragging && !picking)) return null;
  const current = getPath(props, field);
  const empty = typeof current !== "string" || current === "";
  const active =
    empty ||
    picking !== null ||
    contains(rect, frame?.pointer ?? null) ||
    within(element, frame?.focus ?? null);

  const pick = async () => {
    const controller = new AbortController();
    setPicking(controller);
    const url = await getEditStore().pickAsset("image", controller.signal);
    refocus.current = document.activeElement === cancel.current;
    setPicking(null);
    if (url) set(field, url);
  };
  const name = label ?? field;
  const center = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
  return (
    <div data-deco-edit-controls="" data-active={active ? "" : undefined}>
      <button
        ref={button}
        type="button"
        disabled={picking !== null}
        onClick={pick}
        aria-label={`${empty ? t.chooseImage : t.changeImage}: ${name}`}
        style={{
          ...chip,
          padding: "0 12px",
          left: center.x,
          top: center.y,
          transform: "translate(-50%, -50%)",
          cursor: picking ? "progress" : "pointer",
        }}
      >
        <Icon d={ICONS.image} />
        {picking ? t.choosing : empty ? t.chooseImage : t.changeImage}
      </button>
      {picking && (
        <button
          ref={cancel}
          type="button"
          onClick={() => picking.abort()}
          aria-label={`${t.cancel}: ${name}`}
          style={{
            ...chip,
            padding: "0 10px",
            left: center.x,
            top: center.y + 22,
            transform: "translateX(-50%)",
          }}
        >
          <Icon d={ICONS.close} size={13} />
          {t.cancel}
        </button>
      )}
    </div>
  );
}

type Drag = {
  from: number;
  to: number;
  x: number;
  y: number;
  dx: number;
  dy: number;
};

function List({
  field,
  at,
  label,
  children,
}: {
  field: string;
  at: string;
  label?: string;
  children?: (index: number) => ReactNode;
}) {
  const { readOnly, set, t, props } = useEdit();
  const frame = useContext(FrameContext);
  const scope = useContext(ScopeContext) ?? frame?.content ?? null;
  const [items, setItems] = useState<{
    elements: Element[];
    rects: (Rect | null)[];
  }>({
    elements: [],
    rects: [],
  });
  const [drag, setDrag] = useState<Drag | null>(null);
  const ghost = useRef<HTMLDivElement>(null);
  /** The dragged item's element, kept when the drag starts. */
  const dragged = useRef<Element | null>(null);

  useLayoutEffect(() => {
    const elements = scope ? query(scope, at, true) : [];
    const rects = frame ? elements.map((element) => measure(element, frame.root)) : [];
    setItems((prev) =>
      prev.elements.length === elements.length &&
      prev.elements.every((element, i) => element === elements[i]) &&
      prev.rects.every((rect, i) => sameRect(rect, rects[i]))
        ? prev
        : { elements, rects },
    );
  });

  // The ghost is a copy of the dragged item's markup, so it looks like the card being moved. Only
  // when a drag starts: the item's markup doesn't change while it moves.
  const dragging = drag?.from ?? null;
  useLayoutEffect(() => {
    const host = ghost.current;
    const source = dragging === null ? null : dragged.current;
    if (!host || !source) return;
    const copy = source.cloneNode(true) as HTMLElement;
    for (const node of [copy, ...copy.querySelectorAll("*")]) {
      for (const name of [
        "id",
        "contenteditable",
        "role",
        "aria-label",
        "data-deco-edit-text",
        "data-deco-section-index",
      ]) {
        node.removeAttribute(name);
      }
    }
    copy.style.margin = "0";
    copy.style.width = "100%";
    copy.style.animation = "none";
    host.replaceChildren(copy);
    return () => host.replaceChildren();
  }, [dragging]);

  useEffect(() => {
    if (dragging === null) return;
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && setDrag(null);
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [dragging]);

  const value = getPath(props, field);
  const list = Array.isArray(value) ? value : [];
  const count = Math.min(list.length, items.elements.length);
  const elements = items.elements.slice(0, count);
  const rects = items.rects.slice(0, count);

  const scoped = (
    <DraggingContext.Provider value={drag !== null}>
      {elements.map((element, index) => (
        <ScopeContext.Provider key={index} value={element}>
          {children?.(index)}
        </ScopeContext.Provider>
      ))}
    </DraggingContext.Provider>
  );
  if (readOnly || !frame) return scoped;

  const name = label ?? field;
  const pointer = frame.pointer;
  const hovered = drag ? -1 : rects.findIndex((rect) => contains(rect, pointer, 6));
  const focused = drag ? -1 : elements.findIndex((element) => within(element, frame.focus));
  const local = (event: ReactPointerEvent) => {
    const origin = frame.root.getBoundingClientRect();
    return { x: event.clientX - origin.left, y: event.clientY - origin.top };
  };
  const latestList = (): unknown[] => {
    const current = getPath(getEditStore().getSnapshot()?.props, field);
    return Array.isArray(current) ? current : [];
  };
  const itemName = (index: number) => `${t.item} ${index + 1} ${t.of} ${name}`;

  /** Item `index`'s controls: the drag handle, move before/after, remove. */
  const controls = (index: number, rect: Rect | null) => {
    if (!rect) return null;
    const active = drag ? drag.from === index : index === hovered || index === focused;
    const row = inRow(rects, index);
    const moveBy = (step: number) => set(field, moveItem(latestList(), index, index + step));
    return (
      <div
        key={index}
        data-deco-edit-controls=""
        data-active={active ? "" : undefined}
        data-deco-edit-item={index}
      >
        <button
          type="button"
          tabIndex={-1}
          title={t.drag}
          aria-label={`${t.drag}: ${itemName(index)}`}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            dragged.current = items.elements[index] ?? null;
            const p = local(event);
            setDrag({ from: index, to: index, ...p, dx: p.x - rect.x, dy: p.y - rect.y });
          }}
          onPointerMove={(event) => {
            if (!drag) return;
            const p = local(event);
            setDrag({ ...drag, ...p, to: dropIndex(rects, p, drag.from) });
          }}
          onPointerUp={() => {
            if (drag && drag.to !== drag.from) {
              set(field, moveItem(latestList(), drag.from, drag.to));
            }
            setDrag(null);
          }}
          onPointerCancel={() => setDrag(null)}
          style={{ ...chip, left: rect.x + 8, top: rect.y + 8, cursor: drag ? "grabbing" : "grab" }}
        >
          <GripIcon />
        </button>
        {!drag && index > 0 && (
          <button
            type="button"
            title={row ? t.moveLeft : t.moveUp}
            aria-label={`${row ? t.moveLeft : t.moveUp}: ${itemName(index)}`}
            onClick={() => moveBy(-1)}
            style={{ ...chip, left: rect.x + 42, top: rect.y + 8 }}
          >
            <Icon d={row ? ICONS.left : ICONS.up} />
          </button>
        )}
        {!drag && index < count - 1 && (
          <button
            type="button"
            title={row ? t.moveRight : t.moveDown}
            aria-label={`${row ? t.moveRight : t.moveDown}: ${itemName(index)}`}
            onClick={() => moveBy(1)}
            style={{ ...chip, left: rect.x + (index > 0 ? 76 : 42), top: rect.y + 8 }}
          >
            <Icon d={row ? ICONS.right : ICONS.down} />
          </button>
        )}
        {!drag && (
          <button
            type="button"
            title={t.remove}
            aria-label={`${t.remove}: ${itemName(index)}`}
            onClick={() => set(field, removeItem(latestList(), index))}
            onMouseEnter={(event) => (event.currentTarget.style.color = ui.danger)}
            onMouseLeave={(event) => (event.currentTarget.style.color = ui.fg)}
            style={{ ...chip, left: rect.x + rect.w - 38, top: rect.y + 8 }}
          >
            <Icon d={ICONS.trash} />
          </button>
        )}
      </div>
    );
  };

  let add: { x: number; y: number };
  const last = rects[count - 1];
  if (last) {
    // In the gap after the last item: beside it in a row, below it in a column.
    add = inRow(rects, count - 1)
      ? { x: last.x + last.w + 16, y: last.y + last.h / 2 }
      : { x: last.x + last.w / 2, y: last.y + last.h + 16 };
  } else {
    add = { x: frame.root.clientWidth / 2, y: frame.root.clientHeight - 24 };
  }
  const union = rects.reduce<Rect | null>((acc, rect) => {
    if (!rect) return acc;
    if (!acc) return rect;
    const x = Math.min(acc.x, rect.x);
    const y = Math.min(acc.y, rect.y);
    return {
      x,
      y,
      w: Math.max(acc.x + acc.w, rect.x + rect.w) - x,
      h: Math.max(acc.y + acc.h, rect.y + rect.h) - y,
    };
  }, null);
  const showAdd = !drag && (count === 0 || contains(union, pointer, 32) || focused >= 0);

  const from = drag ? rects[drag.from] : null;
  const to = drag && drag.to !== drag.from ? rects[drag.to] : null;
  const row = drag ? inRow(rects, drag.to) : false;
  const after = drag ? drag.to > drag.from : false;
  const ringed = drag ? -1 : hovered >= 0 ? hovered : focused;
  const ringRect = ringed >= 0 ? rects[ringed] : null;

  return (
    <>
      {scoped}
      {ringRect && <Ring rect={ringRect} />}
      {drag && from && (
        <div
          style={{
            position: "absolute",
            left: from.x,
            top: from.y,
            width: from.w,
            height: from.h,
            boxSizing: "border-box",
            borderRadius: 12,
            border: "1.5px dashed rgba(10,10,9,.35)",
            background: "rgba(255,255,253,.82)",
          }}
        />
      )}
      {to && (
        <div
          style={{
            position: "absolute",
            borderRadius: 4,
            background: ui.lime,
            boxShadow: "0 0 0 1px rgba(10,10,9,.4)",
            ...(row
              ? { left: (after ? to.x + to.w : to.x) - 2, top: to.y, width: 4, height: to.h }
              : { left: to.x, top: (after ? to.y + to.h : to.y) - 2, width: to.w, height: 4 }),
          }}
        />
      )}
      {drag && from && (
        <div
          ref={ghost}
          style={{
            position: "absolute",
            left: drag.x - drag.dx,
            top: drag.y - drag.dy,
            width: from.w,
            maxHeight: from.h,
            overflow: "hidden",
            borderRadius: 12,
            background: ui.card,
            boxShadow: `0 12px 32px rgba(10,10,9,.22), 0 0 0 2px ${ui.lime}`,
            opacity: 0.94,
            transform: "rotate(1.2deg)",
            pointerEvents: "none",
          }}
        />
      )}
      {rects.map((rect, index) => controls(index, rect))}
      {!drag && (
        <div data-deco-edit-controls="" data-active={showAdd ? "" : undefined}>
          <button
            type="button"
            title={t.add}
            aria-label={`${t.add} ${t.to} ${name}`}
            onClick={() => set(field, addItem(latestList()))}
            style={{
              ...chip,
              left: add.x,
              top: add.y,
              transform: "translate(-50%, -50%)",
              width: 32,
              height: 32,
              borderRadius: 999,
              border: "1px solid rgba(10,10,9,.12)",
              background: ui.lime,
            }}
          >
            <Icon d={ICONS.plus} size={16} />
          </button>
        </div>
      )}
    </>
  );
}

function Ring({ rect }: { rect: Rect }) {
  return (
    <div
      style={{
        position: "absolute",
        left: rect.x - 3,
        top: rect.y - 3,
        width: rect.w + 6,
        height: rect.h + 6,
        borderRadius: 12,
        boxShadow: `0 0 0 1.5px ${ui.lime}, 0 0 0 2.5px rgba(10,10,9,.18)`,
      }}
    />
  );
}
