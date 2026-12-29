/**
 * People's colors in a live file (ADR 0196 §5): each person gets a stable color for their face's ring, their cursor,
 * their selection and the words "editing B4:C10". Ten hues, each with a `light` variant that reads on white (text
 * contrast at least 4.5:1) and a `dark` one that reads on the dark theme's surfaces, chosen to stand apart from each
 * other and from the agents' own colors (an agent is drawn in its own look, never in one of these).
 */
export const PEER_COLORS: readonly { light: string; dark: string }[] = [
  { light: "#cf222e", dark: "#ff8a80" }, // red
  { light: "#007a5e", dark: "#3fdcae" }, // emerald
  { light: "#b0289a", dark: "#f59ae6" }, // magenta
  { light: "#b8500a", dark: "#ffa45c" }, // orange
  { light: "#00708f", dark: "#62d3f0" }, // cyan
  { light: "#6f6a00", dark: "#d6cf52" }, // olive
  { light: "#7d3c5c", dark: "#e8a3bf" }, // plum
  { light: "#3f7d1a", dark: "#9ad66b" }, // lime
  { light: "#4a5d72", dark: "#aab8c8" }, // slate
  { light: "#8a5a35", dark: "#d9a77c" }, // brown
];

/** FNV-1a over the UTF-16 code units: the same number on every platform. */
export function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** The color of a person (or anyone with an id), the same in every app and every session. */
export function peerColor(id: string, dark = false): string {
  const pair = PEER_COLORS[fnv1a(id) % PEER_COLORS.length] ?? PEER_COLORS[0];
  return pair ? (dark ? pair.dark : pair.light) : "#4a5d72";
}

const LUM_LUT = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  const s = i / 255;
  LUM_LUT[i] = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

const WS_CHAR = /^\s$/;

function isTrimWs(c: number): boolean {
  if (c <= 0x20) return c === 0x20 || (c >= 0x09 && c <= 0x0d);
  if (c < 0xa0) return false;
  return WS_CHAR.test(String.fromCharCode(c));
}

function hexDigit(c: number): number {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 65 && c <= 70) return c - 55;
  if (c >= 97 && c <= 102) return c - 87;
  return -1;
}

function hexRgbPacked(color: string): number {
  let i = 0;
  let end = color.length;
  if (end === 0) return -1;
  const first = color.charCodeAt(0);
  if (first <= 0x20 || first >= 0xa0) {
    while (i < end && isTrimWs(color.charCodeAt(i))) i++;
  }
  if (i < end) {
    const last = color.charCodeAt(end - 1);
    if (last <= 0x20 || last >= 0xa0) {
      while (end > i && isTrimWs(color.charCodeAt(end - 1))) end--;
    }
  }
  const len = end - i;
  if ((len !== 7 && len !== 4 && len !== 9) || color.charCodeAt(i) !== 35) return -1;
  if (len === 4) {
    const r = hexDigit(color.charCodeAt(i + 1));
    const g = hexDigit(color.charCodeAt(i + 2));
    const b = hexDigit(color.charCodeAt(i + 3));
    if ((r | g | b) < 0) return -1;
    return (((r << 4) | r) << 16) | (((g << 4) | g) << 8) | ((b << 4) | b);
  }
  const r1 = hexDigit(color.charCodeAt(i + 1));
  const r2 = hexDigit(color.charCodeAt(i + 2));
  const g1 = hexDigit(color.charCodeAt(i + 3));
  const g2 = hexDigit(color.charCodeAt(i + 4));
  const b1 = hexDigit(color.charCodeAt(i + 5));
  const b2 = hexDigit(color.charCodeAt(i + 6));
  if ((r1 | r2 | g1 | g2 | b1 | b2) < 0) return -1;
  if (len === 9 && (hexDigit(color.charCodeAt(i + 7)) | hexDigit(color.charCodeAt(i + 8))) < 0) return -1;
  return (r1 << 20) | (r2 << 16) | (g1 << 12) | (g2 << 8) | (b1 << 4) | b2;
}

/** "#rgb", "#rrggbb" or "#rrggbbaa" (alpha ignored) as [r, g, b] in 0..255, or null. */
export function hexRgb(color: string): [number, number, number] | null {
  const packed = hexRgbPacked(color);
  if (packed < 0) return null;
  return [(packed >> 16) & 255, (packed >> 8) & 255, packed & 255];
}

/** WCAG relative luminance of a hex color (0 black .. 1 white); null when it isn't a hex color. */
export function relativeLuminance(color: string): number | null {
  const packed = hexRgbPacked(color);
  if (packed < 0) return null;
  return (
    0.2126 * (LUM_LUT[(packed >> 16) & 255] as number) +
    0.7152 * (LUM_LUT[(packed >> 8) & 255] as number) +
    0.0722 * (LUM_LUT[packed & 255] as number)
  );
}

/** WCAG contrast ratio between two hex colors (1..21); 1 when either isn't a hex color. */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  if (la === null || lb === null) return 1;
  return la > lb ? (la + 0.05) / (lb + 0.05) : (lb + 0.05) / (la + 0.05);
}

/** Of `inks`, the one that reads best on `fill` (text on a colored shape or a name tag). */
export function readableOn(fill: string, inks: readonly string[]): string {
  let best = inks[0] ?? "#000000";
  const lFill = relativeLuminance(fill);
  if (lFill === null) return best;
  let bestRatio = 0;
  for (let i = 0; i < inks.length; i++) {
    const ink = inks[i] as string;
    const lInk = relativeLuminance(ink);
    const ratio = lInk === null ? 1 : lInk > lFill ? (lInk + 0.05) / (lFill + 0.05) : (lFill + 0.05) / (lInk + 0.05);
    if (ratio > bestRatio) {
      best = ink;
      bestRatio = ratio;
    }
  }
  return best;
}
