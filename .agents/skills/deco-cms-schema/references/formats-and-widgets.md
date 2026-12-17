# Formats and widgets

A field's `format` picks its widget in Studio. There are three ways to set it:

1. `@format` on the **field** itself. This always wins.
2. A **widget alias** as the field's type (`image: ImageWidget`).
3. `@format` on a **type alias** the field uses. It applies only when no
   widget alias already set a format.

All three end up as the same `format` string in `.deco/schema.gen.json`.

## Widget aliases

`deco schema` matches these by **name, as written on the prop**
(`WIDGET_TYPE_FORMATS` in `typeToSchema.ts`). Each is a `string`.

| Alias | `format` |
|---|---|
| `ImageWidget` | `image-uri` |
| `VideoWidget` | `video-uri` |
| `HTMLWidget` | `html` |
| `RichText` | `rich-text` |
| `Color` | `color` |
| `TextArea` | `textarea` |
| `Code` | `code` |
| `DateTimeWidget` | `date-time` |
| `Secret` | `password` |

Where to get them:

- `@decocms/compat-v7/types/widgets` (also re-exported from
  `@decocms/compat-v7/types` and `@decocms/compat-v7`) exports `ImageWidget`,
  `VideoWidget`, `HTMLWidget`, `RichText`, `TextArea`, `Color`, `Secret`, plus
  `TextWidget` and `ButtonWidget`.
- `Code` and `DateTimeWidget` are not exported there. Because the match is by
  name, a site can declare `type Code = string` itself and get the widget.
- `TextWidget` and `ButtonWidget` have no format. They are plain text fields.

The alias also works inside the annotation: `ImageWidget[]` sets the format on
the items, and `ImageWidget | null` or an optional field works too. The match is a whole
word, so `BrandColor` does not count as `Color`.

Other names are not guessed from. For a `BrandColor` alias, put
`@format color` on the alias or on the field.

`Secret` is a masked text box, nothing more. The value is a plain string saved
in content. Real credentials belong in the deploy platform's secrets, read by
the site's code.

## `@format` on a type alias

`@format` on a type alias reaches every field typed with it, including a
literal select and arrays of it. A field's own `@format` still wins.

```ts
/** @format color */
type TextTone = "black" | "white";

interface Props {
  /** @title Text color */
  tone: TextTone;          // select with format "color"
  /** @title Palette */
  palette: TextTone[];     // items get format "color"
}
```

## `@format` values

The generator passes any `@format` value through unchanged, except `datetime`,
which it rewrites to `date-time` (`FORMAT_ALIASES`).

`deco check` validates only three formats on saved content:

| `@format` | `deco check` accepts |
|---|---|
| `date` | A real calendar date, `YYYY-MM-DD` |
| `date-time` | A date, `T` or a space, and a time; seconds and zone optional |
| `uri` | A parseable URL with a scheme |

Every other format (`image-uri`, `color`, `rich-text`, `textarea`, `html`…)
names a widget, not a rule. `deco check` accepts any string there.

Whether Studio draws a special widget for a format outside the alias table is
Studio's decision, not the generator's. Open the form and look before you rely
on one.

`@format dynamic-options` is kept in the schema, but in v8 it gives a text
field: the site editor never runs site code, so there are no suggestions. See
the `@options` section of [annotations.md](./annotations.md).

## Picking a text widget

- **`RichText`** when the editor needs bold or an inline link. One rich-text
  field beats a text field plus a separate URL field.
- **`TextArea`** for plain running text.
- A bare `string` for one line.
- **`HTMLWidget`** only for markup pasted from elsewhere. It gives the least
  protection against an editor breaking the page.

## Never a bare string where a widget exists

A `videoSrc: string` renders as a text box that asks an editor for a URL. Use
`VideoWidget`. The same goes for images (`ImageWidget`) and colors (`Color`):
no free-text field holding an image URL, no raw hex string without a color
picker.

Name the field for what it holds. Once a field is titled "Video (MP4 URL)",
editors keep pasting URLs even after a picker arrives. Title it "Video
(desktop)" and say in `@description` what an empty value does.

For what an image field's `@description` should say about sizes, see the
`deco-images-media` skill.

## Site widgets

When no built-in widget fits a field (pins on an image, a focal point, a
seat map), the site can write its own: a React component, served by the site
on its own origin, that the deco Editor shows in an iframe **in place of** the
field's default form. The editor runs no site code. The widget page and the
editor exchange only the field's JSON value (`@decocms/blocks/widget`; the
messages are `WIDGET_MESSAGE` in `@decocms/blocks/protocol`).

Reach for one only when clicking through the default form is the real
problem. A widget is code to keep working; a `@title` and a `@titleBy` are not.

### The widget replaces the form

While the widget loads and works, the editor shows only the widget: the
field's form is not rendered. So the widget must edit **every** field the
content needs (the image, each pin's product, removing a pin), not only the
part that needs a custom UI. A field the widget doesn't show can't be edited
in the editor, except in JSON mode.

This changed after 8.31.0, which showed the form under the widget. A widget
written then that edits only part of its value must now edit all of it.

The default form is the fallback: the editor shows it instead when it has no
preview origin, when the widget page doesn't say it is ready within 8 seconds
of the iframe's `load` or reports an error, and in JSON mode. Agents and the
`deco` CLI edit the same value without the widget. So keep the type ordinary
data (`{ x: number; y: number }[]`), every field with a `@title`, and nothing
in it that only makes sense to the widget.

### Mark the type

`@widget <name>` on an interface or type alias applies to every field of that
type; on a field, to that field. `deco schema` writes `"widget": "<name>"`.
The editor shows a widget on a **field** only: `@widget` on a section's own
`Props` is ignored, so make the widget's data one field of the section.
A name is lower-case letters, digits and `-`, 1 to 64 characters, not starting
with `-`; the editor ignores any other value and shows the default form.

The widget gets the value of the field the tag is on, nothing else. Put the tag
on the type that holds everything the widget needs: here the image and its pins
together, not `pins` alone.

```ts
import type { ImageWidget } from "@decocms/compat-v7/types/widgets";

/** @titleBy product */
export interface Pin {
  /** @title Left (%) */
  x: number;
  /** @title Top (%) */
  y: number;
  /** @title Product slug */
  product: string;
}

/**
 * @title Banner with pins
 * @widget hotspots
 */
export interface HotspotBanner {
  /** @title Image */
  image: ImageWidget;
  /** @title Pins */
  pins: Pin[];
}

export interface Props {
  /** @title Banner */
  banner: HotspotBanner;
}
```

Run `deco schema`, then `deco schema push` so the editor gets the new schema.

### Write the widget

`defineWidget` takes a component that gets `value` (`undefined` while the field
is empty), `onChange`, `pickAsset`, `schema`, `locale` and `readOnly`. List each
widget under its name.

```tsx
// src/widgets.tsx
import { defineWidget } from "@decocms/blocks/widget";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { HotspotBanner } from "./sections/HotspotBanner";

const hotspots = defineWidget<HotspotBanner>(({ value, onChange, readOnly, pickAsset }) => {
  // Read after an await: an `init` may replace `value` while the picker is open.
  const latest = useRef(value);
  latest.current = value;
  const [picking, setPicking] = useState(false);
  const chooser = useRef<HTMLButtonElement>(null);
  const image = value?.image ?? "";
  const pins = value?.pins ?? [];
  const save = (next: Partial<HotspotBanner>) => {
    const current = latest.current;
    onChange({ ...current, image: current?.image ?? "", pins: current?.pins ?? [], ...next });
  };
  const percent = (offset: number, size: number) => Math.round((offset / size) * 1000) / 10;
  return (
    <div>
      <button
        ref={chooser}
        type="button"
        disabled={readOnly || picking}
        onClick={async () => {
          setPicking(true);
          const url = await pickAsset({ accept: "image" });
          flushSync(() => setPicking(false)); // enabled before it takes focus back
          chooser.current?.focus();
          if (url) save({ image: url });
        }}
      >
        {image ? "Change image" : "Choose image"}
      </button>
      {image && (
        <button
          type="button"
          disabled={readOnly}
          aria-label="Add a pin where you click"
          style={{ position: "relative", display: "block", width: "100%", padding: 0, border: 0 }}
          onClick={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            const x = percent(event.clientX - box.left, box.width);
            const y = percent(event.clientY - box.top, box.height);
            save({ pins: [...pins, { x, y, product: "" }] });
          }}
        >
          <img src={image} alt="" style={{ display: "block", width: "100%" }} />
          {pins.map((pin, index) => (
            <span key={index} style={{ position: "absolute", left: `${pin.x}%`, top: `${pin.y}%` }}>
              {index + 1}
            </span>
          ))}
        </button>
      )}
      <ol>
        {pins.map((pin, index) => (
          <li key={index}>
            <input
              aria-label={`Product of pin ${index + 1}`}
              value={pin.product}
              readOnly={readOnly}
              onChange={(event) => {
                const product = event.target.value;
                save({ pins: pins.map((p, i) => (i === index ? { ...p, product } : p)) });
              }}
            />
            <button
              type="button"
              disabled={readOnly}
              onClick={() => save({ pins: pins.filter((_, i) => i !== index) })}
            >
              Remove
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
});

export const widgets = { hotspots };
```

- `onChange` takes the field's **whole** value: spread the parts the widget
  doesn't edit, or they are lost.
- Send JSON only: no `Date`, function or class instance. The editor checks
  every value against the field's schema and drops one that doesn't fit.
- A value the editor sends later (an edit in JSON mode, an undo) replaces the
  widget's. Keep no state that disagrees with `value`.
- With `readOnly`, show the value and don't edit it (`onChange` sends nothing).
- `schema` is the editor's resolved schema, which may hold the editor's own
  types (`block-ref`, `inline-union`), not the JSON Schema `deco schema`
  wrote. Don't depend on its exact shape; the widget knows its type.
- The iframe's height follows the widget's content; there is nothing to size.

### Pick an image, video or file

`pickAsset({ accept: "image" | "video" | "file", signal? })` opens the
editor's own asset picker, the one its image and file fields use, with the
library, upload and drop. It resolves to the chosen asset's URL as those
fields store it (an absolute http(s) URL or a root-relative `/assets/...`
path), or `null`. The widget never uploads or sees a credential; it keeps
the URL with `onChange`.

- `null` means cancelled, refused or failed: leave the value as it was.
- It is `null` at once while the field is read-only or the editor predates
  the feature, and when `signal` aborts or the widget unmounts. Otherwise it
  waits for the editor, as long as an upload takes: there is no timeout.
- Call it from a click: the editor refuses one without a user gesture, and
  opens one picker at a time.
- After the `await`, build the value from the latest `value` (the `latest`
  ref), not the click's: the editor may have sent a newer one meanwhile.

### Mount the route

The editor frames `<preview origin>/deco/widgets/<name>`. The page renders
`WidgetHost` with the widgets and the binding's `studioOrigins()`, the exact
editor origins it talks to.

**TanStack Start**: `src/routes/deco/widgets/$name.tsx`. `createDecoWorker`
lets `GET /deco/widgets/<name>` reach the app (no redirect, `routes` or
`pageCache`) with `Cache-Control: private, no-store`, `X-Robots-Tag: noindex`
and the `frame-ancestors` every page gets; any other `/deco/` path stays a 404.

```tsx
import { WidgetHost } from "@decocms/blocks/widget";
import { studioOrigins } from "@decocms/tanstack";
import { createFileRoute } from "@tanstack/react-router";
import { widgets } from "../../../widgets";

export const Route = createFileRoute("/deco/widgets/$name")({
  // Read on the server, so DECO_STUDIO_ORIGIN reaches the browser with the page.
  loader: () => ({ trustedOrigins: studioOrigins() }),
  component: WidgetPage,
});

function WidgetPage() {
  const { name } = Route.useParams();
  const { trustedOrigins } = Route.useLoaderData();
  return <WidgetHost name={name} widgets={widgets} trustedOrigins={trustedOrigins} />;
}
```

**Next.js**: `app/deco/widgets/[name]/page.tsx`, plus a client module: the
widgets are functions, which a Server Component can't pass to a client one.

```tsx
// app/deco/widgets/[name]/SiteWidget.tsx
"use client";
import { WidgetHost } from "@decocms/blocks/widget";
import { widgets } from "../../../../src/widgets";

export function SiteWidget(props: { name: string; trustedOrigins: readonly string[] }) {
  return <WidgetHost {...props} widgets={widgets} />;
}

// app/deco/widgets/[name]/page.tsx
import { studioOrigins } from "@decocms/nextjs";
import { SiteWidget } from "./SiteWidget";

export const dynamic = "force-dynamic"; // never cached, origins read per request

export default async function Page({ params }: { params: Promise<{ name: string }> }) {
  const { name } = await params;
  return <SiteWidget name={name} trustedOrigins={studioOrigins()} />;
}
```

`draftProxy` passes the path on with no draft, visitor or assignments, and
`noindex`; `force-dynamic` makes Next answer `private, no-store`. A proxy of
your own: `rewriteToDraftRoute` and `rewriteToAssignmentsRoute` leave the path
alone; send `X-Robots-Tag: noindex` yourself (a `next.config` `headers()` rule
for `/deco/widgets/:name`). The page needs the others' `frame-ancestors`
(`withStudioCsp` on every path).

### When it doesn't show

| Symptom | Cause |
|---|---|
| The page says to open it in the deco Editor | Opened outside the editor's frame, or framed by an origin not in `studioOrigins()` (a local Studio: `DECO_STUDIO_ORIGIN`) |
| The editor shows the form and a notice, no widget | No route, a name that isn't in `widgets` (the page says so), the page blocked by `frame-ancestors`, or the schema not pushed |
| No widget and no notice | `@widget` on a section's own `Props` (ignored: put the data in a field), or a name that breaks the name rule |
| An edit in the widget isn't saved | The value doesn't fit the schema (the editor drops it), the field is read-only, or `onChange` got only part of the value |
| A field can't be edited | The widget doesn't edit it: it replaces the form |
| `pickAsset` always gives `null` | Not called from a click, read-only, another picker open, or an older editor |
