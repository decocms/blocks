/**
 * `@decocms/blocks/edit/react`: the React components for editing a section inside the deco
 * Editor's preview, built only on the framework-free core, `@decocms/blocks/edit`. (They move to
 * a shared React package next; their logic stays the core's.)
 *
 * - `defineEdit`: declares a section's `Edit` (`Section`, `Text`, `Image`, `List`, `set`,
 *   `props`, `locale`, `readOnly`). The editing UI is a separate chunk, loaded only inside the
 *   editor's frame.
 * - `EditableSection`: what the site's renderer puts around each section (`<section
 *   data-manifest-key>`, or the tag `as` names); it swaps the view for its `Edit` while the editor
 *   edits that section.
 * - `EditHost`: mounted once, with the site's views (or their keys), the binding's
 *   `studioOrigins()` and the page's location; it loads the editor channel only when a trusted
 *   editor frames the page. `@decocms/tanstack`'s `DecoDocument` mounts it when it gets `views`.
 *
 * All three are client code (`"use client"`): in Next.js, a section with an `Edit` is a client
 * module, and the root layout renders `EditHost` from a small client component.
 */
export {
  defineEdit,
  type EditApi,
  type EditComponent,
  type EditProps,
  type EditSet,
} from "./define.tsx";
export {
  EditableSection,
  type EditableSectionProps,
  type EditableSectionTag,
  type EditableView,
} from "./EditableSection.tsx";
export { EditHost, type EditHostProps } from "./EditHost.tsx";
