import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ANDROID_GLASS_INTENSITY,
  ANDROID_GPU_BLUR_MIN_SDK,
  ANDROID_LIVE_BLUR,
  androidGlassIntensity,
  androidGlassOverlay,
  androidGpuBlurSupported,
  androidLiveBlurEnabled,
} from "../src/ui/android/glass-android";

/** Android 12+ glass: the GPU's blur of a sibling `BlurTargetView`, a frosted surface where there is none. */
const read = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8");

const alphaOf = (color: string) => {
  const m = /rgba\([^)]*,\s*([\d.]+)\)/.exec(color);
  return m ? Number(m[1]) : color === "#FFFFFF" ? 1 : Number.NaN;
};

describe("androidGpuBlurSupported", () => {
  test("only Android at API 31 or later", () => {
    expect(ANDROID_GPU_BLUR_MIN_SDK).toBe(31);
    expect(androidGpuBlurSupported("android", 29)).toBe(false);
    expect(androidGpuBlurSupported("android", 30)).toBe(false);
    expect(androidGpuBlurSupported("android", 31)).toBe(true);
    expect(androidGpuBlurSupported("android", 35)).toBe(true);
    expect(androidGpuBlurSupported("android", "33")).toBe(true);
    expect(androidGpuBlurSupported("android", "nope")).toBe(false);
    expect(androidGpuBlurSupported("ios", "26.0")).toBe(false);
    expect(androidGpuBlurSupported("ios", 35)).toBe(false);
    expect(androidGpuBlurSupported("web", 99)).toBe(false);
    expect(ANDROID_LIVE_BLUR).toBe(false);
    expect(androidLiveBlurEnabled("android", 35)).toBe(false);
    expect(androidLiveBlurEnabled("ios", 35)).toBe(false);
  });
});

describe("androidGlassIntensity", () => {
  test("clamped to the readable band, softer for Liquid Glass, safe on NaN", () => {
    for (const liquid of [true, false]) {
      for (const given of [-50, 0, 1, 40, 60, 65, 100, 1000, Number.POSITIVE_INFINITY]) {
        const out = androidGlassIntensity(given, liquid);
        expect(out).toBeGreaterThanOrEqual(ANDROID_GLASS_INTENSITY.min);
        expect(out).toBeLessThanOrEqual(ANDROID_GLASS_INTENSITY.max);
        expect(Number.isInteger(out)).toBe(true);
      }
    }
    expect(androidGlassIntensity(0, false)).toBe(ANDROID_GLASS_INTENSITY.min);
    expect(androidGlassIntensity(100, false)).toBe(ANDROID_GLASS_INTENSITY.max);
    expect(androidGlassIntensity(60, true)).toBeLessThan(androidGlassIntensity(60, false));
    const nan = androidGlassIntensity(Number.NaN, false);
    expect(Number.isNaN(nan)).toBe(false);
    expect(nan).toBeGreaterThanOrEqual(ANDROID_GLASS_INTENSITY.min);
  });
});

describe("androidGlassOverlay", () => {
  test("translucent fill, a top catchlight brighter than the bottom, a 1 rim, no shadow and no blue", () => {
    for (const scheme of ["dark", "light"] as const) {
      for (const liquid of [true, false]) {
        const o = androidGlassOverlay(scheme, liquid);
        expect(o.borderWidth).toBe(1);
        expect("boxShadow" in o).toBe(false);
        const fill = alphaOf(o.backgroundColor);
        expect(fill).toBeGreaterThan(0);
        expect(fill).toBeLessThan(1);
        expect(o.borderTopColor).not.toBe(o.borderBottomColor);
        expect(alphaOf(o.borderTopColor)).toBeGreaterThan(alphaOf(o.borderBottomColor));
      }
      // Liquid Glass is the clearer of the two.
      expect(alphaOf(androidGlassOverlay(scheme, true).backgroundColor)).toBeLessThan(
        alphaOf(androidGlassOverlay(scheme, false).backgroundColor),
      );
    }
    expect(androidGlassOverlay("dark", false, "rgba(1, 2, 3, 0.5)").backgroundColor).toBe("rgba(1, 2, 3, 0.5)");
    for (const rel of ["src/ui/android/glass-android.ts", "src/ui/android/BlurContext.tsx", "src/ui/Glass.tsx"]) {
      const text = read(rel);
      expect(text).not.toContain("boxShadow");
      for (const hex of text.match(/#[0-9A-F]{6}/gi) ?? []) {
        const [r = 0, g = 0, b = 0] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
        expect(b > r + 24 && b > g).toBe(false);
      }
      for (const m of text.matchAll(/rgba\((\d+),\s*(\d+),\s*(\d+)/g)) {
        const [r, g, b] = [m[1], m[2], m[3]].map(Number) as [number, number, number];
        expect(b > r + 24 && b > g).toBe(false);
      }
    }
  });
});

describe("wiring", () => {
  test("Glass gates live blur via androidLiveBlurEnabled on Android 12+ and keeps the calm switch", () => {
    const glass = read("src/ui/Glass.tsx");
    expect(glass).toContain("androidLiveBlurEnabled(Platform.OS, Platform.Version)");
    expect(glass).toContain('blurMethod="dimezisBlurViewSdk31Plus"');
    expect(glass).toContain("blurTarget={effectiveTarget}");
    expect(glass).toContain("useAndroidBlurTarget()");
    expect(glass.indexOf("if (simple)")).toBeGreaterThan(glass.indexOf("useAndroidBlurTarget()"));
    expect(glass.indexOf("if (simple)")).toBeLessThan(glass.indexOf("<BlurView"));
    expect(glass.indexOf("if (simple)")).toBeLessThan(glass.indexOf("<GlassView"));
    expect(glass).toMatch(/solid \|\| CALM/);
    // The hook is read before any return.
    expect(glass.indexOf("useAndroidBlurTarget()")).toBeLessThan(glass.indexOf("return"));
  });

  test("the plate's edge on Android is the glass rim, never a shadow", () => {
    const button = read("src/ui/IconButton.tsx");
    expect(button).not.toContain("boxShadow");
    expect(button).toContain('glassLook(scheme, "plate", simple)');
  });

  test("TabScreen puts the content in a BlurTargetView and the top bar and foot beside it", () => {
    const tab = read("src/features/shell/TabScreen.tsx");
    expect(tab).toContain("const gpuBlur = androidLiveBlurEnabled(Platform.OS, Platform.Version);");
    // Lent by a leaf, so a change of focus never draws the tab again.
    expect(tab).toContain("{gpuBlur ? <LendBlur target={blurTargetRef} /> : null}");
    expect(tab.slice(tab.indexOf("function LendBlur"))).toContain(
      "useRegisterActiveTabBlurTarget(target, useIsFocused())",
    );
    const target = tab.indexOf("<BlurTargetView ref={blurTargetRef}");
    const close = tab.indexOf("</BlurTargetView>");
    const lend = tab.indexOf("<AndroidBlurTargetProvider value={blurTargetRef}>{chrome}");
    expect(target).toBeGreaterThan(-1);
    expect(tab.slice(target, close)).toContain("<AndroidBlurTargetProvider value={null}>{scene}");
    expect(lend).toBeGreaterThan(close);
    // The scene holds the list; the chrome holds the top bar and the foot.
    const scene = tab.slice(tab.indexOf("const scene = ("), tab.indexOf("const chrome = ("));
    expect(scene).toContain("<Animated.ScrollView");
    expect(scene).not.toContain("<TabTop");
    const chrome = tab.slice(tab.indexOf("const chrome = ("), tab.indexOf("if (gpuBlur)"));
    expect(chrome).toContain("<TabTop y={y} paused={!focused} room={reconnect.room} />");
    expect(chrome).toContain("{foot?.node}");
    expect(tab).toContain('solid={Platform.OS === "ios" ? reducedTransparency : false}');
    expect(tab).toContain("export function useTabScroll()");
    expect(tab).toContain("export function SearchUnderTitle(");
  });

  test("AndroidBlurScope never nests the overlay inside its target", () => {
    const scope = read("src/ui/android/BlurContext.tsx");
    expect(scope).toContain("androidLiveBlurEnabled(Platform.OS, Platform.Version)");
    const close = scope.indexOf("</BlurTargetView>");
    expect(scope.indexOf("{overlay}")).toBeGreaterThan(close);
    expect(scope).toContain("useSyncExternalStore");
  });
});
