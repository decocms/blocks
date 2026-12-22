# Edit a section in the preview

A [site widget](./formats-and-widgets.md#site-widgets) replaces one field's
form. A section `Edit` lets the person edit the section **where they see it**,
in the deco Editor's preview: click the title and type, drag the cards of a
list into another order, change an image. The editor can't do that alone: it
doesn't know which part of your markup shows which field. The section tells
it, with `defineEdit` from `@decocms/blocks/edit/react`.

Two subpaths: `@decocms/blocks/edit/react` holds the React components used
below (`defineEdit`, `EditableSection`, `EditHost`); `@decocms/blocks/edit`
is the framework-free core they are built on (the editor channel
`connectEditor`, the edit store, the path and list helpers), for a host on
another stack. A site on React only imports the first.

`Edit` renders only inside the editor's preview, only for the one section the
person selected. Production pages never render it. A section without `Edit`
keeps today's behavior: selecting it opens its form.

## Export `Edit` beside the component

```tsx
import { defineEdit } from "@decocms/blocks/edit/react";

export default function JournalCards(props: Props) { /* unchanged */ }

export const Edit = defineEdit<Props>(({ Section, Text, Image, List }) => (
  <Section>
    <Text field="title" at=".sec-head .h2" label="Title" />
    <Text field="link.label" at='[data-field="link-label"]' label="Link label" />
    <List field="posts" at=".jgrid > .jcard" label="Posts">
      {(i) => (
        <>
          <Image field={`posts[${i}].image.src`} at=".ph" label={`Post ${i + 1} image`} />
          <Text field={`posts[${i}].title`} at=".h3" label={`Post ${i + 1} title`} />
        </>
      )}
    </List>
  </Section>
));
```

`at` is a CSS selector inside the section (inside item `i`, for a `List`'s
children), so the component itself doesn't change. `field` is the prop's
path: dots and brackets, `title`, `link.label`, `posts[2].image.src` (a list
index is at most 10 000). `label` names the field for screen readers (default:
the path).

| Name | What it does |
|---|---|
| `Section` | Renders the real component with the latest props, and the controls over it. Put the other pieces inside. |
| `Text` `{ field, at, placeholder?, label? }` | The element at `at` becomes editable in place (a `textbox` named `label`); its text goes to `field`. Enter or leaving it saves, Esc undoes. The element must hold only that text. |
| `Image` `{ field, at, label? }` | A "Change image" button over the element opens the editor's asset picker (with uploads) and writes the chosen URL to `field`. While picking, "Cancel" stops waiting; with no answer in 60 s it gives up. |
| `List` `{ field, at, label?, children? }` | Each element matching `at` is item `i` of the array at `field`. Hover, or the focus inside an item, shows its drag handle (a grid or a column), move up/down buttons and remove; "+" adds a copy of the last item with blank strings. `children(i)` holds the item's pieces; their `field` is the full path. |
| `set` | `set(field, value)` or `set((props) => next)`, for a control of your own. Always starts from the latest props. |
| `props` | The latest props, with the local edits. |
| `locale`, `readOnly` | The editor's language (the controls speak `pt` and `en`), and whether the person can only look (the pieces then edit nothing). |

A change re-renders the section at once, in the browser, and reaches the
editor 400 ms after the last edit, or at once when a text loses focus or the
edit stops. An edit from the side form shows in the preview, except while
the person is typing or a change is still on its way (that one wins). When
the editor refuses a change (it doesn't fit the schema, say), the section
shows the saved props again and the reason appears over it for a few
seconds.

Every control is a button you can reach with Tab, named after its field;
a group of controls shows on hover and while the focus is in its item.

The `Edit` gets `{ View, props, locale, readOnly }` (`EditProps`); type a
registry entry with `EditableView`, the `Edit` with `EditComponent<Props>`.

## Render sections through `EditableSection`

Where your renderer outputs a section, render `EditableSection` with the
block type, the registry entry and the props:

```tsx
import { EditableSection } from "@decocms/blocks/edit/react";
import { views } from "~/views"; // block type -> { default, Edit? }

function SectionView({ block }: { block: BlockDescriptor }) {
  const view = views[block.component];
  if (!view) return null;
  return <EditableSection manifestKey={block.component} view={view} props={block.props} />;
}
```

It renders `<section data-manifest-key="<type>">` (other attributes, such as
`id`, pass through) with the view inside, or `children` when you give them.
`as` picks another tag for that wrapper: `as="div"` when the view's root is
already a `<section>` (no section inside a section), or the tag your CSS
expects (a grid's direct child, `header`, `li`).
The editor marks that element with the section's index; while it edits the
section, the view's `Edit` renders there instead, inside an error boundary: a
crash goes back to the editor as an error and the view shows again.
`data-manifest-key` must be the block type, on the outermost element of the
section. Don't nest them: no `EditableSection` (or any `[data-manifest-key]`)
inside another one or around it, or the editor marks the wrong element.

## Mount the host

`EditHost` answers the editor: it lists the sections that have `Edit`, and
runs the editor's start, update and stop. Mount it once; it does nothing
unless one of the binding's `studioOrigins()` frames the page.

What a visitor downloads: `EditHost`, `EditableSection` and `defineEdit`'s
wrapper, about 3 kB minified (under 2 kB gzipped). The editor channel and the
editing UI are separate chunks, imported only inside a frame (the UI only
once the frame's parent is a trusted editor). Keep that by importing only
`@decocms/blocks/edit/react` in page code.

**TanStack Start**: pass the registry to the document. It mounts `EditHost`
with the same origins as the Studio channel and the router's location.

```tsx
export const Route = createRootRoute({
  component: () => <DecoDocument site="my-store" views={views} />,
});
```

`DecoPreview` takes `views` too, for a site with its own document.

**Next.js**: a section with `Edit` is a client module (`"use client"`: `Edit`
and its view re-render in the browser). The root layout, a Server Component,
reads the origins and passes the editable keys as strings:

```tsx
// app/EditInPreview.tsx
"use client";
import { EditHost } from "@decocms/blocks/edit/react";
import { usePathname } from "next/navigation";

export function EditInPreview(props: { keys: string[]; trustedOrigins: readonly string[] }) {
  return <EditHost {...props} location={usePathname()} />;
}

// app/layout.tsx (in <body>, next to <StudioBridge />)
<EditInPreview keys={["journal-cards"]} trustedOrigins={studioOrigins()} />
```

`studioOrigins` comes from `@decocms/nextjs`. Each section is rendered through
`EditableSection` from a Server Component with `view={{ default: Cards, Edit }}`,
where both come from the section's client module.

## What the editor checks

- **Who talks**: the page answers only its parent frame at one of the exact
  trusted origins, and after the first start that origin alone (the site
  widgets' rule).
- **Which section**: the editor asks only for the block types the page
  listed, and the page edits only the node the editor marked.
- **The value**: each change is the section's whole props, JSON, at most
  1 MiB, without `__resolveType`. The editor saves it as the side form does,
  only if it fits the section's schema: no key the schema doesn't list (unless
  it was already there), no `__resolveType`, the right types. A new editor
  answers each change (`saved` or `rejected`, with the section's saved props);
  the page puts a refused one back. The page refuses props over 1 MiB from the
  editor too.

## What it can't do

- Change data that isn't the section's props (a product's name or price).
- Show server data at once: what a loader fetches from a prop shows after
  the preview reloads.
- Edit mixed markup: `Text` needs an element holding only its text. Wrap a
  label next to an icon in its own element. Key list items by position
  (`key={index}`), not by a field a new item leaves blank.

## When it doesn't show

| Symptom | Cause |
|---|---|
| Selecting the section opens only the form | No `Edit` on its registry entry, `views` not passed to `DecoDocument` (or no `EditHost`), or the page not framed by a trusted origin (a local Studio: `DECO_STUDIO_ORIGIN`) |
| The editor reports the section "is not in the page" | The section isn't rendered through `EditableSection`, or its `data-manifest-key` isn't the block type |
| A piece shows no control | `at` matches nothing inside the section (or the item), or the element is hidden or clipped |
| A text isn't editable | The element holds more than text (the console says so) |
| An edit isn't saved | It added a key the schema doesn't list, or the editor is read-only: the reason shows over the section ("Not saved: …"), and the editor's console logs it |
