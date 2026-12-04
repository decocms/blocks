/**
 * Moved to `@decocms/blocks/hooks/OneDollarStats`, and re-exported here so nothing that already
 * imports `@decocms/apps-website/components/OneDollarStats` breaks — it resolves to the very same
 * module, so the component, its module-level init guard and its double-mount guard are shared.
 *
 * It moved because `DecoRootLayout` can mount it now (`<DecoRootLayout oneDollarStats />`):
 * `@decocms/tanstack` importing from an apps package would add an edge to a dependency graph this
 * repo keeps one-way on purpose. Same move, same reason, as `Stats`.
 */
export {
  __resetForTests,
  DEFAULT_ANALYTICS_SCRIPT_URL,
  DEFAULT_COLLECTOR_ADDRESS,
  default,
  initOneDollarStats,
  type Props,
  readFlagsFromCookie,
  truncate,
} from "@decocms/blocks/hooks/OneDollarStats";
