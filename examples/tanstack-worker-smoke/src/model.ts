import type { Block, Route, Seo } from "@decocms/blocks";

/** @titleBy label */
export interface PromoPerk { label: string; }
export interface PromoBannerProps {
  title: string;
  href: string;
  /** @title Perks */
  perks?: PromoPerk[];
}
export interface ProductHeroProps { name: string; price: number; currency: string; image: string; }

/** A pin on the banner's image: where it sits, in % of the image's width and height. */
export interface HotspotPin { x: number; y: number; product: string; }

// The image and its pins, edited together by the site's `hotspots` widget (src/widgets.tsx),
// which replaces the default form in the editor, so it edits every field.
/**
 * @title Banner with pins
 * @widget hotspots
 */
export interface HotspotBanner { image: string; pins: HotspotPin[]; }

// The editor shows a widget on a field, never on a section's own props: the banner is one field.
export interface HotspotBannerProps {
  /** @title Banner */
  banner: HotspotBanner;
}

// What a block returns in data mode: a component name and its props.
export type BlockDescriptor =
  | { component: "promo-banner"; props: PromoBannerProps }
  | { component: "product-hero"; props: ProductHeroProps }
  | { component: "hotspot-banner"; props: HotspotBannerProps };

// A saved page, as resolve(name, { run: false }) returns it: seo and sections are still JSON.
export interface StoredPage extends Route {
  seo?: Seo | Block;
  sections: Block[] | Block;   // a list of blocks, or one multivariate block that picks a whole list
}

// What client.resolve returns for a page: seo and every block in sections resolved.
export interface ResolvedPage<T> extends Route { seo?: Seo; sections: T[]; }
