/** The look of the editing controls over a section: the deco Editor's light theme. */
import type { CSSProperties } from "react";

export const ui = {
  fg: "#0a0a09",
  muted: "#676664",
  border: "#e4e3e1",
  card: "#fffffd",
  lime: "#d0ec1a",
  danger: "#df2225",
  shadow: "0 1px 2px rgba(10,10,9,.08), 0 4px 14px rgba(10,10,9,.14)",
  font: 'Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif',
};

const LABELS = {
  en: {
    changeImage: "Change image",
    chooseImage: "Choose image",
    choosing: "Choosing…",
    cancel: "Cancel",
    drag: "Drag to reorder",
    moveUp: "Move up",
    moveDown: "Move down",
    moveLeft: "Move left",
    moveRight: "Move right",
    remove: "Remove item",
    add: "Add item",
    item: "item",
    of: "of",
    to: "to",
    typeHere: "Type here…",
    textHint: "Enter saves · Esc undoes",
    notSaved: "Not saved",
  },
  pt: {
    changeImage: "Trocar imagem",
    chooseImage: "Escolher imagem",
    choosing: "Escolhendo…",
    cancel: "Cancelar",
    drag: "Arraste para reordenar",
    moveUp: "Mover para cima",
    moveDown: "Mover para baixo",
    moveLeft: "Mover para a esquerda",
    moveRight: "Mover para a direita",
    remove: "Remover item",
    add: "Adicionar item",
    item: "item",
    of: "de",
    to: "em",
    typeHere: "Digite aqui…",
    textHint: "Enter salva · Esc desfaz",
    notSaved: "Não salvo",
  },
};

export type Labels = (typeof LABELS)["en"];

export const labelsFor = (locale: string): Labels =>
  locale.toLowerCase().startsWith("pt") ? LABELS.pt : LABELS.en;

/** A small control over the page: white, rounded, with the editor's shadow. */
export const chip: CSSProperties = {
  position: "absolute",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 6,
  height: 30,
  minWidth: 30,
  padding: 0,
  boxSizing: "border-box",
  border: `1px solid ${ui.border}`,
  borderRadius: 10,
  background: ui.card,
  color: ui.fg,
  boxShadow: ui.shadow,
  font: `500 12.5px/1 ${ui.font}`,
  cursor: "pointer",
  touchAction: "none",
};

export function Icon({ d, size = 15 }: { d: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}

/** The drag handle's six dots. */
export function GripIcon() {
  return (
    <svg width={16} height={16} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      {[4, 8, 12].flatMap((y) =>
        [6, 10].map((x) => <circle key={`${x}-${y}`} cx={x} cy={y} r={1.3} />),
      )}
    </svg>
  );
}

export const ICONS = {
  image:
    "M4 16l4.6-4.6a2 2 0 0 1 2.8 0L16 16m-2-2 1.6-1.6a2 2 0 0 1 2.8 0L20 14M6 20h12a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2z",
  trash: "M4 7h16M10 11v6M14 11v6M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-12M9 7V4h6v3",
  plus: "M12 5v14M5 12h14",
  up: "M12 19V5M5 12l7-7 7 7",
  down: "M12 5v14M19 12l-7 7-7-7",
  left: "M19 12H5M12 19l-7-7 7-7",
  right: "M5 12h14M12 5l7 7-7 7",
  close: "M6 6l12 12M18 6L6 18",
};

/**
 * Page CSS while a section is in edit, scoped to its root: an empty text shows its placeholder,
 * links and images don't start a native drag (it would steal a text selection or a reorder), and
 * a group of controls shows while it is active (hover, focus in its item) or holds the focus; a
 * hidden group takes no pointer, but its buttons stay in the tab order.
 */
export const EDIT_CSS = `
[data-deco-edit-root] [data-deco-edit-text]{cursor:text;outline:none;-webkit-user-select:text;user-select:text}
[data-deco-edit-root] [data-deco-edit-text]:empty::before{content:attr(data-deco-placeholder);opacity:.4}
[data-deco-edit-root] a,[data-deco-edit-root] img{-webkit-user-drag:none}
[data-deco-edit-controls]{opacity:0;transition:opacity .12s}
[data-deco-edit-controls]>*{pointer-events:none}
[data-deco-edit-controls][data-active],[data-deco-edit-controls]:focus-within{opacity:1}
[data-deco-edit-controls][data-active]>*,[data-deco-edit-controls]:focus-within>*{pointer-events:auto}
[data-deco-edit-overlay] button:focus-visible{outline:2px solid #0a0a09;outline-offset:2px}
`;
