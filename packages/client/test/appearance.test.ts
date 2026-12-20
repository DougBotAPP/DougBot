import { expect, test } from "bun:test";
import { ACCENTS, accentColors, PALETTES, paletteColors } from "../src/lib/appearance";

function luminance(hex: string) {
  const [r = 0, g = 0, b = 0] = [1, 3, 5]
    .map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string) {
  const x = luminance(a) + 0.05,
    y = luminance(b) + 0.05;
  return Math.max(x / y, y / x);
}
for (const scheme of ["light", "dark"] as const) {
  test(`keep the original ${scheme} theme unless selected`, () => {
    expect(accentColors(undefined, scheme)).toBeNull();
    expect(paletteColors("default", scheme)).toBeNull();
    expect(accentColors("default", scheme)).toBeNull();
    expect(paletteColors(undefined, scheme)).toBeNull();
  });
  test(`legible accents and action text in ${scheme}`, () => {
    for (const accent of ACCENTS.slice(1)) {
      const pair = accentColors(accent, scheme);
      if (!pair) throw Error(accent);
      expect(contrast(pair.fill, pair.ink)).toBeGreaterThanOrEqual(4.5);
      for (const palette of PALETTES) {
        const surfaces = paletteColors(palette, scheme);
        for (const background of surfaces
          ? Object.values(surfaces)
          : scheme === "dark"
            ? ["#151618", "#343b44"]
            : ["#ffffff", "#e1e7ef"]) {
          expect(contrast(pair.fill, background)).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });
}
