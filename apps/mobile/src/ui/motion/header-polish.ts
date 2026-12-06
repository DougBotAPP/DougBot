import { needsHeaderBlur } from "@/lib/nav";
import { headerCarbonLook } from "../glass-look";
import type { Scheme } from "../palette";

/**
 * Pure geometry, constants and shader uniforms for the tab header visual polish (top breathing room, static
 * carbon-fiber + green-glow header backdrop, and the travelling bottom-edge green gradient line on the daily card
 * and bottom tab bar). No React Native runtime imports so every formula is unit-tested directly.
 */

/** Extra breathing room between the safe area (status bar) and the header row on every tab screen. */
export const TOP_GAP = 12;

/** The fixed top bar's row height (workspace switcher + avatar). */
export const TOP_ROW = 40;

/** Breathing room below the header row on every tab screen so circular controls sit clear of the bottom hairline. */
export const TOP_BOTTOM = 12;

/** Extra carbon area extending above y=0 inside the scroll view so pull-to-refresh overscroll never shows a seam. */
export const HEADER_OVERSCROLL = 120;

/** Total height of the tab header from the top of the screen: safe area + top gap + row + bottom breathing room. */
export function tabHeaderHeight(safeTop: number): number {
  const safe = Number.isFinite(safeTop) && safeTop > 0 ? safeTop : 0;
  return safe + TOP_GAP + TOP_ROW + TOP_BOTTOM;
}

/**
 * Visible height of the carbon-fiber + green-glow backdrop from screen top (`y = 0`) down to where it fades into
 * the normal stage background before the list starts.
 * - With `above` (Conversas daily card): reaches past the ~54–66 pt daily card and fades cleanly before the list.
 * - Without `above` (Portal, Notificações, Revisão, Ferramentas): reaches past the title row and fades before content.
 */
export function headerBackdropHeight(safeTop: number, hasAbove: boolean): number {
  return tabHeaderHeight(safeTop) + (hasAbove ? 124 : 86);
}

/**
 * Static SkSL shader drawing the carbon-fiber diagonal weave + top-left elliptical green glow + bottom fade to
 * stage in one single GPU pass (zero animations, zero per-frame redraws).
 */
export const CARBON_HEADER_SHADER = `
uniform float2 uSize;
uniform float uOverscroll;
uniform float uVisibleH;
uniform float3 uBase;
uniform float4 uWeaveLight;
uniform float4 uWeaveDark;
uniform float4 uGlow;
uniform float3 uStage;

half4 main(float2 p) {
  float3 col = uBase;

  // Repeating +45 deg and -45 deg carbon weave bands (6 pt period, 3 pt stripe) with soft AA edge.
  float k = 0.70710678;
  float d1 = mod(p.x * k + p.y * k, 6.0);
  float s1 = smoothstep(0.0, 0.5, d1) * (1.0 - smoothstep(2.5, 3.0, d1));
  col = mix(col, uWeaveLight.rgb, uWeaveLight.a * s1);

  float d2 = mod(p.x * k - p.y * k, 6.0);
  float s2 = smoothstep(0.0, 0.5, d2) * (1.0 - smoothstep(2.5, 3.0, d2));
  col = mix(col, uWeaveDark.rgb, uWeaveDark.a * s2);

  // Dual-layer top-left green glow: crisp focal core behind the Doug logo + softer wash reaching the card below.
  float visY = p.y - uOverscroll;
  float gx = p.x / max(uSize.x * 1.2, 1.0);
  float gy = max(visY, 0.0) / max(uVisibleH * 0.9, 1.0);
  float coreT = clamp(1.0 - length(float2(gx, gy)) / 0.60, 0.0, 1.0);
  float coreSoft = coreT * coreT * (3.0 - 2.0 * coreT);

  float ax = p.x / max(uSize.x * 1.05, 1.0);
  float ay = max(visY, 0.0) / max(uVisibleH * 1.15, 1.0);
  float haloT = clamp(1.0 - length(float2(ax, ay)) / 0.92, 0.0, 1.0);
  float haloSoft = haloT * haloT * (3.0 - 2.0 * haloT);

  float glowSoft = min(1.0, coreSoft * 0.65 + haloSoft * 0.35);
  col = mix(col, uGlow.rgb, uGlow.a * glowSoft);

  // Fade smoothly into the stage below over the lower half using premultiplied alpha so there is no hard seam.
  float fadeT = clamp((visY / max(uVisibleH, 1.0) - 0.46) / 0.54, 0.0, 1.0);
  float fadeSoft = fadeT * fadeT * (3.0 - 2.0 * fadeT);
  col = mix(col, uStage, fadeSoft * 0.5);
  float alpha = 1.0 - fadeSoft;

  // 1-LSB interleaved gradient noise dithering prevents 8-bit OLED banding on dark cards.
  float dither = (fract(52.9829189 * fract(dot(p, float2(0.06711056, 0.00583715)))) - 0.5) / 255.0;
  col = clamp(col + dither * step(0.01, alpha), 0.0, 1.0);

  return half4(half3(col) * alpha, alpha);
}
`;

const safePositive = (n: number, fallback: number) => (Number.isFinite(n) && n > 0 ? n : fallback);
const safeNonNegative = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);

/** Finite, non-NaN uniform bundle for `CARBON_HEADER_SHADER`. */
export function carbonHeaderUniforms(scheme: Scheme, width: number, visibleHeight: number, overscroll: number) {
  const look = headerCarbonLook(scheme);
  const w = safePositive(width, 390);
  const vh = safePositive(visibleHeight, 180);
  const ov = safeNonNegative(overscroll);
  return {
    uSize: [w, vh + ov],
    uOverscroll: ov,
    uVisibleH: vh,
    uBase: [...look.baseRgb],
    uWeaveLight: [...look.weaveLight],
    uWeaveDark: [...look.weaveDark],
    uGlow: [...look.glow],
    uStage: [...look.stageRgb],
  };
}

/** Full left → right → left cycle duration (ms) for the bottom-edge green gradient line. */
export const BOTTOM_GLOW_CYCLE_MS = 5000;
/** Single sweep duration (left → right); Reanimated reverses it for the 5 s round-trip. */
export const BOTTOM_GLOW_HALF_MS = BOTTOM_GLOW_CYCLE_MS / 2;
/** Line thickness (pt) and faint halo spread (pt) directly underneath the bottom edge. */
export const BOTTOM_GLOW_LINE_H = 1.5;
export const BOTTOM_GLOW_HALO_H = 10;
/** Gradient stops for a smooth bell-shaped line (transparent at ends, bright lime in the middle). */
export const BOTTOM_GLOW_LOCATIONS = [0, 0.22, 0.5, 0.78, 1] as const;

export interface BeamGeometry {
  insetX: number;
  trackWidth: number;
  beamWidth: number;
  startX: number;
  travel: number;
  restX: number;
}

/**
 * Pure layout geometry for the travelling bottom-edge beam inside a container of width `width`.
 * At `progress = 0` the bright center sits near the left end of the track; at `1` near the right end;
 * at `0.5` (Reduce Motion / rest) dead center. Every returned number is finite and non-NaN.
 */
export function bottomEdgeBeamGeometry(width: number, insetFraction = 0.1): BeamGeometry {
  const w = Number.isFinite(width) && width > 0 ? width : 0;
  const insetRatio = Number.isFinite(insetFraction) ? Math.min(0.4, Math.max(0, insetFraction)) : 0.1;
  const insetX = w * insetRatio;
  const trackWidth = Math.max(0, w - insetX * 2);
  // Keep the entire beam inside `[0, trackWidth]` at all `progress ∈ [0, 1]` so both ends always feather to 0 alpha
  // and never clip against the track edge.
  const beamWidth = trackWidth * 0.58;
  const startX = 0;
  const travel = Math.max(0, trackWidth - beamWidth);
  const restX = startX + travel * 0.5;
  return { insetX, trackWidth, beamWidth, startX, travel, restX };
}

/** Horizontal inset of iOS 26's floating Liquid Glass tab bar pill from the screen edge (pt). */
export const IOS_TAB_PILL_SIDE_INSET = 16;
/** Right-side inset reserved for iOS 26's detached circular Search tab + gap (~62 pt circle + ~10 pt gap + margin). */
export const IOS_TAB_PILL_SEARCH_RIGHT_INSET = 96;

export interface TabBarUnderGlowLayout {
  /** Distance from the bottom of the screen to place the subtle under-bar glow (pt). */
  bottom: number;
  /** Left margin from the screen edge matching the floating native pill bar (pt). */
  leftInset: number;
  /** Right margin from the screen edge matching the floating pill bar (widened when the detached Search tab is shown) (pt). */
  rightInset: number;
  /** Fraction of width kept clear on each end of the travelling gradient line. */
  insetFraction: number;
}

/**
 * Placement for the subtle green gradient line + halo drawn on the screen background (`TabScreen`) strictly
 * BEHIND/beneath the native tab bar, without touching `NativeTabs`:
 * - iOS 26+: the native Liquid Glass pill floats over `TabScreen`'s bottom, so an under-bar glow at `bottom: 12`
 *   sits cleanly beneath the floating glass bar. When the detached circular Search tab sits on the right
 *   (`hasSearchTab`), `rightInset` reserves space for that circle and its gap so the beam stays strictly under the
 *   main pill.
 * - Android and iOS < 26: the native bar is docked/opaque (Android lays it outside `TabScreen`), so skip the bottom
 *   accent (`null`) rather than placing a line above the bar or altering the native component.
 * - Web (harness): matches the floating pill frame above the home indicator (no detached search circle).
 */
export function tabBarUnderGlowLayout(
  os: string,
  version: string | number,
  hasSearchTab = true,
): TabBarUnderGlowLayout | null {
  if (os === "ios") {
    const liquidGlass = !needsHeaderBlur(os, version);
    if (!liquidGlass) return null;
    return {
      bottom: 12,
      leftInset: IOS_TAB_PILL_SIDE_INSET,
      rightInset: hasSearchTab ? IOS_TAB_PILL_SEARCH_RIGHT_INSET : IOS_TAB_PILL_SIDE_INSET,
      insetFraction: 0.12,
    };
  }
  if (os === "web") {
    return { bottom: 14, leftInset: 12, rightInset: 12, insetFraction: 0.12 };
  }
  return null;
}

/**
 * Where the header's carbon backdrop sits for a scroll offset: up with the list as it scrolls, never down with a pull
 * (a negative offset), so a pull to refresh moves only the Doug.
 */
export function backdropShift(offset: number): number {
  "worklet";
  return Number.isFinite(offset) && offset > 0 ? -offset : 0;
}
