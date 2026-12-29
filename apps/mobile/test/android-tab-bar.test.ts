import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ANDROID_TAB_PILL_GAP,
  ANDROID_TAB_PILL_PAD_X,
  ANDROID_TAB_PILL_RADIUS,
  androidActivePillFrame,
  androidShowSearchOrb,
} from "../src/features/shell/android-tab-bar-logic";
import {
  ANDROID_SEARCH_ORB_GAP,
  ANDROID_SEARCH_ORB_SIZE,
  ANDROID_TAB_BAR_HEIGHT,
  ANDROID_TAB_BAR_SIDE_INSET,
  androidTabBarBottom,
  androidTabBarClearance,
  TAB_ROOT_GAP,
  tabRootEnd,
  usesFloatingAndroidTabBar,
} from "../src/features/shell/places";

const mobileRoot = join(import.meta.dir, "..");
const readMobile = (path: string) => readFileSync(join(mobileRoot, path), "utf8");

describe("Android floating tab bar geometry", () => {
  test("metrics and platform choice", () => {
    expect(ANDROID_TAB_BAR_HEIGHT).toBe(64);
    expect(ANDROID_TAB_BAR_SIDE_INSET).toBe(14);
    expect(ANDROID_SEARCH_ORB_SIZE).toBe(54);
    expect(ANDROID_SEARCH_ORB_GAP).toBe(10);
    expect(ANDROID_TAB_PILL_RADIUS).toBe(ANDROID_TAB_BAR_HEIGHT / 2);
    expect(usesFloatingAndroidTabBar("android")).toBe(true);
    expect(usesFloatingAndroidTabBar("ios")).toBe(false);
    expect(usesFloatingAndroidTabBar("web")).toBe(false);
  });

  test("sits above the gesture handle or three buttons, 12 dp from the edge where there is none", () => {
    expect(androidTabBarBottom(0)).toBe(12);
    expect(androidTabBarBottom(-8)).toBe(12);
    expect(androidTabBarBottom(Number.NaN)).toBe(12);
    expect(androidTabBarBottom(Number.POSITIVE_INFINITY)).toBe(12);
    // Gesture navigation (~24 dp): clear of the handle with air to spare.
    expect(androidTabBarBottom(24)).toBe(30);
    expect(androidTabBarBottom(24)).toBeGreaterThan(24);
    // Three-button navigation (~48 dp).
    expect(androidTabBarBottom(48)).toBe(54);
    expect(androidTabBarBottom(4)).toBe(12);
  });

  test("lists reserve the bar's clearance plus the gap", () => {
    expect(androidTabBarClearance(24)).toBe(30 + ANDROID_TAB_BAR_HEIGHT);
    expect(androidTabBarClearance(0)).toBe(12 + ANDROID_TAB_BAR_HEIGHT);
    expect(tabRootEnd("android", 24)).toBe(androidTabBarClearance(24) + TAB_ROOT_GAP);
    expect(tabRootEnd("android", 0)).toBe(12 + ANDROID_TAB_BAR_HEIGHT + TAB_ROOT_GAP);
    expect(tabRootEnd("ios", 83)).toBe(83 + TAB_ROOT_GAP);
  });
});

describe("Android pill logic", () => {
  test("the round search stands apart with four places or fewer", () => {
    expect(androidShowSearchOrb(3)).toBe(true);
    expect(androidShowSearchOrb(4)).toBe(true);
    expect(androidShowSearchOrb(5)).toBe(false);
    expect(androidShowSearchOrb(Number.NaN)).toBe(false);
  });

  test("the active capsule's frame splits the inner track", () => {
    const width = 300;
    const inner = width - ANDROID_TAB_PILL_PAD_X * 2 - ANDROID_TAB_PILL_GAP * 3;
    const first = androidActivePillFrame(0, 4, width);
    expect(first.slotWidth).toBeCloseTo(inner / 4);
    expect(first.targetX).toBe(0);
    const third = androidActivePillFrame(2, 4, width);
    expect(third.targetX).toBeCloseTo(2 * (inner / 4 + ANDROID_TAB_PILL_GAP));
    // Out of range clamps to the last place.
    expect(androidActivePillFrame(9, 4, width).targetX).toBeCloseTo(3 * (inner / 4 + ANDROID_TAB_PILL_GAP));
  });

  test("adversarial numbers never give NaN", () => {
    for (const [slot, count, width] of [
      [Number.NaN, 4, 300],
      [1, Number.NaN, 300],
      [1, 4, Number.NaN],
      [-3, 4, 300],
      [1, 0, 300],
      [1, 4, 0],
      [1, 4, -50],
      [Number.POSITIVE_INFINITY, 4, Number.POSITIVE_INFINITY],
    ] as const) {
      const frame = androidActivePillFrame(slot, count, width);
      expect(Number.isFinite(frame.slotWidth)).toBe(true);
      expect(Number.isFinite(frame.targetX)).toBe(true);
      expect(frame.slotWidth).toBeGreaterThanOrEqual(0);
      expect(frame.targetX).toBeGreaterThanOrEqual(0);
    }
    expect(androidActivePillFrame(2, 4, 0)).toEqual({ slotWidth: 0, targetX: 0 });
  });
});

describe("Android layout and bar invariants", () => {
  const layout = readMobile("app/(app)/(tabs)/_layout.android.tsx");
  const shared = readMobile("src/features/shell/useFloatingTabs.tsx");
  const bar = readMobile("src/features/shell/AndroidGlassTabBar.tsx");
  const native = readMobile("app/(app)/(tabs)/_layout.tsx");

  test("the Android layout uses Tabs with the floating glass bar and every route", () => {
    expect(layout).toContain('from "expo-router/tabs"');
    expect(layout).toContain("<AndroidGlassTabBar");
    expect(layout).toContain("useTabPlaces()");
    expect(layout).toContain("PLACES.map");
    expect(layout).toContain("name={SEARCH_TAB_ROUTE} options={{ href: null }}");
    expect(layout).toContain("HIDDEN_TAB_ROUTES");
    expect(layout).toContain("headerShown: false");
    expect(layout).toContain("sceneStyle: { backgroundColor: stage }");
    expect(layout).not.toContain("<NativeTabs");
    expect(layout).not.toContain('from "expo-router/native-tabs"');
    // iOS keeps the system's bar.
    expect(native).toContain("<NativeTabs");
  });

  test("the bar is glass with a bevel, no shadow, and a UI-thread spring", () => {
    expect(bar + shared).not.toContain("boxShadow");
    expect(bar + shared).not.toContain("elevation");
    expect(bar).toContain("<Glass liquid intensity={55}");
    expect(bar).toContain("borderTopColor");
    expect(shared).toContain("mass: 1");
    expect(shared).toContain("ReduceMotion.Never");
    expect(bar).toContain("useLightMotion()");
    expect(shared).toContain("withSpring(targetX, spring)");
    expect(bar).toContain('position: "absolute"');
    expect(bar).toContain("androidTabBarBottom(insets.bottom)");
    expect(bar).toMatch(/useFloatingTabs\(\s*props,/);
    expect(shared).not.toContain('{" "}');
    expect(shared).toContain("<TabGlyphSvg");
    expect(shared).toContain("aria-selected={web ? focused : undefined}");
    expect(shared).toContain("TAB_BADGE");
    expect(bar).toContain("haptics.selection()");
    expect(bar).toContain('recordAction("Tabs", "select")');
    expect(bar).toContain('<Icon name="search"');
    expect(bar).toContain("SEARCH_TAB_ROUTE");
    expect(bar + shared).not.toContain("BlurContext");
    expect(bar).not.toMatch(/import\s*\{[^}]*\brouter\b[^}]*\}\s*from\s*"expo-router"/);
  });

  test("the bevel's top rim is brighter than its bottom", () => {
    const alpha = (block: string, key: string) =>
      Number(new RegExp(`${key}: "rgba\\([^)]*, ([0-9.]+)\\)"`).exec(block)?.[1] ?? Number.NaN);
    const dark = /dark: \{\s*borderTopColor[^}]*\}/.exec(bar)?.[0] ?? "";
    expect(alpha(dark, "borderTopColor")).toBeGreaterThan(alpha(dark, "borderBottomColor"));
    expect(alpha(dark, "borderTopColor")).toBeGreaterThan(alpha(dark, "borderLeftColor"));
  });
});
