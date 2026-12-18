/**
 * `@decocms/blocks/edit`: editing a section inside the deco Editor's preview.
 * A section module exports, beside its component, `Edit = defineEdit(...)`,
 * which declares over the component's own markup what the person can edit in
 * place (text, images, the items of a list). The page renders it only inside
 * the editor's frame, only for the section the person selected; production
 * pages never do (protocol: `@decocms/blocks/protocol`, `EDIT_MESSAGE`).
 *
 * - `defineEdit`: declares a section's `Edit` (`Section`, `Text`, `Image`,
 *   `List`, `set`, `props`, `locale`, `readOnly`).
 * - `EditableSection`: what the site's renderer puts around each section,
 *   `<section data-manifest-key>`; it swaps the view for its `Edit` while the
 *   editor edits that section.
 * - `EditHost`: mounted once, with the site's views (or their keys), the
 *   binding's `studioOrigins()` and the page's location. `@decocms/tanstack`'s
 *   `DecoDocument` mounts it when it gets `views`.
 *
 * All three are client code (`"use client"`): in Next.js, a section with an
 * `Edit` is a client module, and the root layout renders `EditHost` from a
 * small client component.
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
  type EditableView,
} from "./EditableSection.tsx";
export { EditHost, type EditHostProps } from "./EditHost.tsx";
