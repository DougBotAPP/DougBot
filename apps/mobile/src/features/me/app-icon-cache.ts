import type { MadeIcon } from "@dougbot/client/lib/app-icons";
import { ICON_HEX, iconSvg } from "@/brand/doug-icons.js";
import DougBot from "@/brand/dougbot-avatar.js";

const iconSvgCache = new Map<string, string>();
const swatchCache = new Map<MadeIcon["color"], readonly [string, string, string]>();

/** Stable primitive cache key for a custom Doug app icon combination. */
export function madeIconKey(icon: MadeIcon): string {
  return `${icon.ground}:${icon.color}:${icon.face}:${icon.pose}`;
}

/** Returns the cached SVG string for a custom icon combination (bounded to the 320 finite combinations). */
export function cachedIconSvg(icon: MadeIcon): string {
  const key = madeIconKey(icon);
  let hit = iconSvgCache.get(key);
  if (hit === undefined) {
    hit = iconSvg(icon);
    iconSvgCache.set(key, hit);
  }
  return hit;
}

/** Returns the cached 3-stop glass gradient for an icon color swatch. */
export function cachedSwatchOf(color: MadeIcon["color"]): readonly [string, string, string] {
  let hit = swatchCache.get(color);
  if (hit === undefined) {
    const hex = ICON_HEX[color];
    hit = [DougBot.mix(hex, "#ffffff", 0.35), hex, DougBot.mix(hex, "#000000", 0.18)] as const;
    swatchCache.set(color, hit);
  }
  return hit;
}
