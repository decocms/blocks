"use client";

/**
 * `defineEdit`: how a section is edited inside the editor's preview. A section module exports
 * `Edit = defineEdit<Props>(render)` beside its default component; `EditableSection` renders it,
 * only for the one section the editor's `start` named (`./EditHost.tsx`), in place of the component.
 *
 * `render` gets `Section` (the real component with the current props, plus a layer for the
 * controls), the props, `set`, the primitives `Text`, `Image` and `List`, the editor's locale and
 * whether it is read-only. A primitive finds its element with `at`, a CSS selector inside the
 * section (inside the item, within `List`), and edits the field at `field`, a dot/bracket path of
 * the props (`title`, `posts[2].title`). The controls are drawn over the real elements and follow
 * them (resize, scroll, each render); the real component re-renders after each change.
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
} from "react";
import type { EditSectionProps } from "../protocol/edit.ts";
import { addItem, dropIndex, inRow, moveItem, type Rect, removeItem } from "./list.ts";
import { getPath, setPath } from "./path.ts";
import { editStore } from "./store.ts";
import { chip, EDIT_CSS, GripIcon, ICONS, Icon, type Labels, labelsFor, ui } from "./ui.tsx";

type SectionProps = EditSectionProps;

/** What `EditableSection` passes a section's `Edit`. */
export interface EditProps<P> {
  /** The section's real component. */
  View: ComponentType<P>;
  /** The latest props: the editor's, then each local change. */
  props: P;
  locale: string;
  readOnly: boolean;
}

/** Sets one field (`set("posts[1].title", "Hi")`), or the whole props from the latest ones. */
export interface EditSet<P> {
  (field: string, value: unknown): void;
  (update: (props: P) => P): void;
}

/** What `defineEdit`'s `render` gets. */
export interface EditApi<P> {
  /** The real component with `props`; the primitives go inside it. */
  Section: (props: { children?: ReactNode }) => ReactNode;
  props: P;
  set: EditSet<P>;
  /** The element's text edits the string at `field`: Enter or leaving it saves, Esc undoes. */
  Text: (props: { field: string; at: string; placeholder?: string }) => ReactNode;
  /** A button over the element opens the editor's asset picker; the URL goes to `field`. */
  Image: (props: { field: string; at: string }) => ReactNode;
  /**
   * Each element matching `at` is item `i` of the array at `field`: drag to reorder, remove, and
   * "+" to add a copy of the last item with blank strings. `children(i)` holds the item's
   * primitives, whose `at` is searched inside the item.
   */
  List: (props: {
    field: string;
    at: string;
    children?: (index: number) => ReactNode;
  }) => ReactNode;
  locale: string;
  readOnly: boolean;
}

/** A section's `Edit`, made with {@link defineEdit}. */
export type EditComponent<P> = ComponentType<EditProps<P>>;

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
}

const FrameContext = /* @__PURE__ */ createContext<Frame | null>(null);

/** Where a primitive's `at` is searched: the item inside `List`, else the section. */
const ScopeContext = /* @__PURE__ */ createContext<Element | null>(null);

/** An item is being dragged: the items' own controls hide meanwhile. */
const DraggingContext = /* @__PURE__ */ createContext(false);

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

/** Declares how a section is edited in the preview; export it as the section module's `Edit`. */
export function defineEdit<P>(render: (api: EditApi<P>) => ReactNode): EditComponent<P> {
  function Edit({ View, props, locale, readOnly }: EditProps<P>) {
    // The session this `Edit` was mounted for (`EditableSection` keys it by session): a late `set`
    // (an asset picked after the edit moved on) changes nothing.
    const [sessionId] = useState(() => editStore.getSnapshot()?.id ?? null);
    const set = useMemo<EditSet<SectionProps>>(
      () => (fieldOrUpdate: string | ((props: SectionProps) => SectionProps), value?: unknown) => {
        const session = editStore.getSnapshot();
        if (!session || session.id !== sessionId || session.readOnly) return;
        try {
          editStore.change(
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
      () => ({
        View: View as ComponentType<any>,
        props: props as SectionProps,
        readOnly,
        t: labelsFor(locale),
        set,
      }),
      [View, props, readOnly, locale, set],
    );
    return (
      <EditContext.Provider value={context}>
        {render({
          Section,
          props,
          set: set as unknown as EditSet<P>,
          Text,
          Image,
          List,
          locale,
          readOnly,
        })}
      </EditContext.Provider>
    );
  }
  return Edit;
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

/**
 * The controls' layer, over the section. It owns the pointer and the re-measure tick, so the
 * pointer moving re-renders the controls and not the section.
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
  const [tick, setTick] = useState(0);
  const [client, setClient] = useState<{ x: number; y: number } | null>(null);
  const [origin, setOrigin] = useState({ x: 0, y: 0 });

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
    }),
    [root, content, tick, client, origin],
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

function Text({ field, at, placeholder }: { field: string; at: string; placeholder?: string }) {
  const { readOnly, set, t } = useEdit();
  const frame = useContext(FrameContext);
  const { element, rect } = useTarget(at);
  const [focused, setFocused] = useState(false);
  const dragging = useContext(DraggingContext);
  const hint = placeholder ?? t.typeHere;

  useLayoutEffect(() => {
    if (!element || readOnly) return;
    // The text is the element's only content, so React writes it as one `textContent`: setting
    // it back never breaks React's nodes. An element with markup inside isn't editable as text.
    if (element.children.length > 0 || element.childNodes.length > 1) {
      console.warn(`[deco] edit: "${at}" holds more than text; it is not editable as "${field}"`);
      return;
    }
    let before = "";
    let reverted = false;
    const saved = () => {
      const value = getPath(editStore.getSnapshot()?.props, field);
      return typeof value === "string" ? value : "";
    };
    const onFocus = () => {
      before = element.textContent ?? "";
      reverted = false;
      editStore.setTyping(true);
      setFocused(true);
    };
    const onBlur = () => {
      editStore.setTyping(false);
      setFocused(false);
      if (reverted) return;
      const next = (element.textContent ?? "").replace(/\s*[\r\n]+\s*/g, " ");
      // One text node again, as React rendered it.
      if (element.textContent !== next || element.childNodes.length > 1) {
        element.textContent = next;
      }
      if (next !== saved()) set(field, next);
      editStore.flush();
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
    element.setAttribute("data-deco-edit-text", "");
    element.setAttribute("data-deco-placeholder", hint);
    element.addEventListener("focus", onFocus);
    element.addEventListener("blur", onBlur);
    element.addEventListener("keydown", onKeyDown);
    return () => {
      if (document.activeElement === element) editStore.setTyping(false);
      element.removeEventListener("focus", onFocus);
      element.removeEventListener("blur", onBlur);
      element.removeEventListener("keydown", onKeyDown);
      element.removeAttribute("contenteditable");
      element.removeAttribute("data-deco-edit-text");
      element.removeAttribute("data-deco-placeholder");
    };
  }, [element, readOnly, field, at, hint, set]);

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
          style={{
            ...chip,
            pointerEvents: "none",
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

function Image({ field, at }: { field: string; at: string }) {
  const { readOnly, set, t, props } = useEdit();
  const frame = useContext(FrameContext);
  const { rect } = useTarget(at);
  const [picking, setPicking] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  const dragging = useContext(DraggingContext);

  // The button is enabled again before it takes the focus back.
  useEffect(() => {
    if (picking || !refocus.current) return;
    refocus.current = false;
    button.current?.focus();
  }, [picking]);

  if (readOnly || !rect || (dragging && !picking)) return null;
  const current = getPath(props, field);
  const empty = typeof current !== "string" || current === "";
  if (!empty && !picking && !contains(rect, frame?.pointer ?? null)) return null;

  const pick = async () => {
    setPicking(true);
    const url = await editStore.pickAsset("image");
    refocus.current = true;
    setPicking(false);
    if (url) set(field, url);
  };
  return (
    <button
      ref={button}
      type="button"
      disabled={picking}
      onClick={pick}
      style={{
        ...chip,
        padding: "0 12px",
        left: rect.x + rect.w / 2,
        top: rect.y + rect.h / 2,
        transform: "translate(-50%, -50%)",
        cursor: picking ? "progress" : "pointer",
      }}
    >
      <Icon d={ICONS.image} />
      {picking ? t.choosing : empty ? t.chooseImage : t.changeImage}
    </button>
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
  children,
}: {
  field: string;
  at: string;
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
  const rects = items.rects.slice(0, count);

  const scoped = (
    <DraggingContext.Provider value={drag !== null}>
      {items.elements.slice(0, count).map((element, index) => (
        <ScopeContext.Provider key={index} value={element}>
          {children?.(index)}
        </ScopeContext.Provider>
      ))}
    </DraggingContext.Provider>
  );
  if (readOnly || !frame) return scoped;

  const pointer = frame.pointer;
  const hovered = drag ? null : rects.findIndex((rect) => contains(rect, pointer, 6));
  const local = (event: ReactPointerEvent) => {
    const origin = frame.root.getBoundingClientRect();
    return { x: event.clientX - origin.left, y: event.clientY - origin.top };
  };
  const latestList = (): unknown[] => {
    const current = getPath(editStore.getSnapshot()?.props, field);
    return Array.isArray(current) ? current : [];
  };

  const handle = (index: number, rect: Rect) => (
    <button
      type="button"
      title={t.drag}
      aria-label={`${t.drag} (${index + 1})`}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        dragged.current = items.elements[index] ?? null;
        const p = local(event);
        setDrag({
          from: index,
          to: index,
          ...p,
          dx: p.x - rect.x,
          dy: p.y - rect.y,
        });
      }}
      onPointerMove={(event) => {
        if (!drag) return;
        const p = local(event);
        setDrag({ ...drag, ...p, to: dropIndex(rects, p, drag.from) });
      }}
      onPointerUp={() => {
        if (drag && drag.to !== drag.from) set(field, moveItem(latestList(), drag.from, drag.to));
        setDrag(null);
      }}
      onPointerCancel={() => setDrag(null)}
      style={{
        ...chip,
        left: rect.x + 8,
        top: rect.y + 8,
        cursor: drag ? "grabbing" : "grab",
      }}
    >
      <GripIcon />
    </button>
  );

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
  const showAdd = !drag && (count === 0 || contains(union, pointer, 32));

  const from = drag ? rects[drag.from] : null;
  const to = drag && drag.to !== drag.from ? rects[drag.to] : null;
  const row = drag ? inRow(rects, drag.to) : false;
  const after = drag ? drag.to > drag.from : false;
  // The item under the pointer, or the one being dragged: its handle stays the same element, so
  // the pointer stays captured when the drag starts.
  const active = drag ? drag.from : hovered !== null && hovered >= 0 ? hovered : null;
  const activeRect = active === null ? null : rects[active];

  return (
    <>
      {scoped}
      {!drag && activeRect && <Ring rect={activeRect} />}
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
      {active !== null && activeRect && handle(active, activeRect)}
      {!drag && active !== null && activeRect && (
        <button
          type="button"
          title={t.remove}
          aria-label={`${t.remove} (${active + 1})`}
          onClick={() => set(field, removeItem(latestList(), active))}
          onMouseEnter={(event) => (event.currentTarget.style.color = ui.danger)}
          onMouseLeave={(event) => (event.currentTarget.style.color = ui.fg)}
          style={{ ...chip, left: activeRect.x + activeRect.w - 38, top: activeRect.y + 8 }}
        >
          <Icon d={ICONS.trash} />
        </button>
      )}
      {showAdd && (
        <button
          type="button"
          title={t.add}
          aria-label={t.add}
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
