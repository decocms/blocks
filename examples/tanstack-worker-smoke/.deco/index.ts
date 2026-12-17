import type { Blocks, Seo } from "@decocms/blocks";
import type { BlockDescriptor, HotspotBannerProps, ProductHeroProps, PromoBannerProps } from "../src/model";

export default {
  seo: (input: Seo) => input,
  "promo-banner": (input: PromoBannerProps): BlockDescriptor => ({ component: "promo-banner", props: input }),
  "product-hero": (input: ProductHeroProps): BlockDescriptor => ({ component: "product-hero", props: input }),
  "hotspot-banner": (input: HotspotBannerProps): BlockDescriptor => ({ component: "hotspot-banner", props: input }),
} satisfies Blocks;
