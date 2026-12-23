/**
 * Doug's brand, in one place: the product's name, its mark and whether the pixel art draws. A fork with its own name
 * and logo (TRADEMARKS.md, "Forks") changes these, not every screen. The name itself is written once, in
 * `@dougbot/i18n/brand`, which the server and the emails read too.
 */
export { BRAND_NAME, brandName, setClientProductName, subscribeBrand } from "@dougbot/i18n/brand";

/** The pixel skies, pixel agents and their dithered horizons: off in Doug, which draws glass instead. */
export const PIXEL_ART = false;
