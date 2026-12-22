// The view registry: the component each block type renders, and its `Edit` where the section can be
// edited in place in the deco Editor's preview. routes/$.tsx renders each section through it, and
// the root route hands it to DecoDocument, which then answers the editor.
import type { EditableView } from "@decocms/blocks/edit/react";
import HotspotBanner from "./HotspotBanner";
import type { BlockDescriptor } from "./model";
import ProductHero from "./ProductHero";
import * as PromoBanner from "./PromoBanner";

export const views: Record<BlockDescriptor["component"], EditableView> = {
  "promo-banner": PromoBanner,
  "product-hero": { default: ProductHero },
  "hotspot-banner": { default: HotspotBanner },
};
