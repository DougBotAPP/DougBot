/** Stable preference IDs. Defaults leave each platform's original materials untouched. */
export const ACCENTS = ["default", "lime", "violet", "teal", "rose", "blue", "amber", "coral", "mint"] as const;
export const PALETTES = ["default", "graphite", "sand", "ocean", "forest", "plum"] as const;
export type Accent = (typeof ACCENTS)[number];
export type Palette = (typeof PALETTES)[number];
type Scheme = "light" | "dark";

const swatches = {
  blue: { dark: "#99CAFF", light: "#14589F" },
  amber: { dark: "#FFD073", light: "#805100" },
  coral: { dark: "#FFAA91", light: "#9C3B25" },
  mint: { dark: "#87E4AE", light: "#126340" },
  lime: { dark: "#C0F553", light: "#425F00" },
  violet: { dark: "#D0B9FF", light: "#6638A0" },
  teal: { dark: "#7DDFD4", light: "#06645D" },
  rose: { dark: "#FFB6D9", light: "#963364" },
};
const surfaces = {
  ocean: {
    dark: { pane: "#0C1823", card: "#152A3A", own: "#203F55" },
    light: { pane: "#F5FBFF", card: "#E8F3FB", own: "#D3E9F8" },
  },
  forest: {
    dark: { pane: "#111B16", card: "#1C2B23", own: "#294335" },
    light: { pane: "#F7FCF8", card: "#EAF4ED", own: "#D8EBDE" },
  },
  plum: {
    dark: { pane: "#1B1420", card: "#2B2033", own: "#412E4D" },
    light: { pane: "#FDF9FF", card: "#F3ECF8", own: "#E9DCF1" },
  },
  graphite: {
    dark: { pane: "#14171C", card: "#222831", own: "#303D4E" },
    light: { pane: "#F8FAFD", card: "#EDF1F6", own: "#DBE6F4" },
  },
  sand: {
    dark: { pane: "#191713", card: "#27241E", own: "#3C352A" },
    light: { pane: "#FFFCF6", card: "#F4EFE5", own: "#EEE1CC" },
  },
};
export function accentColors(accent: Accent | undefined, scheme: Scheme) {
  if (!accent || accent === "default" || !Object.hasOwn(swatches, accent)) return null;
  return { fill: swatches[accent][scheme], ink: scheme === "dark" ? "#17191C" : "#FFFFFF" };
}
export function paletteColors(palette: Palette | undefined, scheme: Scheme) {
  if (!palette || palette === "default" || !Object.hasOwn(surfaces, palette)) return null;
  return surfaces[palette][scheme];
}
