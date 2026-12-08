import { glassLook } from "../glass-look";
import type { Scheme } from "../palette";

/**
 * Android's glass, pure so it is unit-tested. From Android 12 (API 31) the system blurs with the GPU's `RenderEffect`,
 * which `expo-blur` reaches through its `dimezisBlurViewSdk31Plus` method: a `BlurView` reads a sibling
 * `BlurTargetView` and blurs it in the same frame, cheap enough for fixed chrome (the top bar, floating plates). Below
 * 31 the same method draws nothing, so the glass stays a frosted surface with its rim, never a box shadow.
 */
export const ANDROID_GPU_BLUR_MIN_SDK = 31;

/** Whether this system blurs on the GPU: Android at API 31 or later (`Platform.Version` is the API level there). */
export function androidGpuBlurSupported(os: string, version: string | number): boolean {
  if (os !== "android") return false;
  const level = typeof version === "number" ? version : Number.parseInt(String(version), 10);
  return Number.isFinite(level) && level >= ANDROID_GPU_BLUR_MIN_SDK;
}

/**
 * Whether Android mounts live `BlurView` (`dimezisBlurViewSdk31Plus`) reading a scrolling `BlurTargetView`.
 * Measured on-device telemetry (Build 42): 5–6 live BlurViews re-drawing a scrolling `LegendList` `BlurTargetView`
 * every frame pushed scroll frame times from 77 ms to ~100 ms (100% janky). Off by default so scrolling chrome
 * renders translucent frosted fills with directional specular bevels at 0 ms/frame.
 */
export const ANDROID_LIVE_BLUR = false;

/** Whether live GPU blur is active on this Android runtime (`ANDROID_LIVE_BLUR` and API 31+). */
export function androidLiveBlurEnabled(os: string, version: string | number): boolean {
  return ANDROID_LIVE_BLUR && androidGpuBlurSupported(os, version);
}

/** The blur's floor and ceiling on Android: under 18 the glass reads as a smudge, over 65 as a grey slab. */
export const ANDROID_GLASS_INTENSITY = { min: 18, max: 65, fallback: 40 } as const;

/**
 * The iPhone's intensity (1–100) as Android's blur: RenderEffect's radius grows faster than UIKit's material, so the
 * same number is softened, a little more for Liquid Glass (the system's own is clearer than its blur).
 */
export function androidGlassIntensity(intensity: number, liquid: boolean): number {
  const given = Number.isFinite(intensity) ? intensity : ANDROID_GLASS_INTENSITY.fallback;
  const scaled = given * (liquid ? 0.7 : 0.85);
  return Math.round(Math.min(ANDROID_GLASS_INTENSITY.max, Math.max(ANDROID_GLASS_INTENSITY.min, scaled)));
}

export interface AndroidGlassOverlay {
  backgroundColor: string;
  borderTopColor: string;
  borderLeftColor: string;
  borderRightColor: string;
  borderBottomColor: string;
  borderWidth: number;
}

/**
 * The layer over the blur (or the frosted surface where there is none): a translucent fill in the theme's neutrals and
 * the glass's directional rim from `glassLook`, the top catchlight brighter than the sides and the bottom. Liquid
 * Glass is the clearer of the two, as on iOS 26.
 */
export function androidGlassOverlay(scheme: Scheme, liquid: boolean, tint?: string): AndroidGlassOverlay {
  const look = glassLook(scheme, liquid ? "clear" : "plate");
  const fill =
    scheme === "dark"
      ? liquid
        ? "rgba(22, 24, 23, 0.88)"
        : "rgba(18, 20, 19, 0.92)"
      : liquid
        ? "rgba(246, 248, 245, 0.88)"
        : "rgba(240, 243, 239, 0.93)";
  return { backgroundColor: tint ?? fill, ...look.rim, borderWidth: look.rimWidth };
}
