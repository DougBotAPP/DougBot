import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  COMMIT_DISTANCE_RATIO,
  COMMIT_VELOCITY_X,
  clamp01,
  EDGE_ZONE_PX,
  SCRIM_MAX_OPACITY,
  shouldCommitSwipeBack,
  swipeBackProgress,
  swipeBackScrimOpacity,
} from "../src/ui/android/swipe-back-logic";

/** Android's edge swipe back: its numbers, and where it is wired. */

const mobile = resolve(import.meta.dir, "..");
const host = readFileSync(resolve(mobile, "src/ui/android/SwipeBackHost.tsx"), "utf8");
const layout = readFileSync(resolve(mobile, "app/(app)/_layout.tsx"), "utf8");
const ODD = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];

describe("swipe back's numbers", () => {
  test("the constants", () => {
    expect(EDGE_ZONE_PX).toBe(36);
    expect(COMMIT_DISTANCE_RATIO).toBe(0.3);
    expect(COMMIT_VELOCITY_X).toBe(650);
  });

  test("clamp01 keeps 0…1 and reads anything that isn't a number as 0", () => {
    expect(clamp01(0.4)).toBe(0.4);
    expect(clamp01(-3)).toBe(0);
    expect(clamp01(7)).toBe(1);
    for (const odd of ODD) expect(clamp01(odd)).toBe(0);
  });

  test("progress is the share of the width travelled, clamped, and 0 for a zero or odd width", () => {
    expect(swipeBackProgress(0, 400)).toBe(0);
    expect(swipeBackProgress(100, 400)).toBe(0.25);
    expect(swipeBackProgress(800, 400)).toBe(1);
    expect(swipeBackProgress(-50, 400)).toBe(0);
    expect(swipeBackProgress(100, 0)).toBe(0);
    expect(swipeBackProgress(100, -10)).toBe(0);
    for (const odd of ODD) {
      expect(swipeBackProgress(odd, 400)).toBe(0);
      expect(swipeBackProgress(100, odd)).toBe(0);
    }
  });

  test("letting go commits past the threshold or on a flick right, never on a flick left", () => {
    expect(shouldCommitSwipeBack(119, 0, 400)).toBe(false);
    expect(shouldCommitSwipeBack(120, 0, 400)).toBe(true);
    expect(shouldCommitSwipeBack(20, COMMIT_VELOCITY_X, 400)).toBe(true);
    expect(shouldCommitSwipeBack(300, -COMMIT_VELOCITY_X, 400)).toBe(false);
    expect(shouldCommitSwipeBack(0, 2000, 400)).toBe(false);
    expect(shouldCommitSwipeBack(200, 0, 0)).toBe(false);
    for (const odd of ODD) {
      expect(shouldCommitSwipeBack(odd, 0, 400)).toBe(false);
      expect(shouldCommitSwipeBack(200, 0, odd)).toBe(false);
    }
    // An odd velocity is no flick: the distance decides.
    expect(shouldCommitSwipeBack(200, Number.NaN, 400)).toBe(true);
    expect(shouldCommitSwipeBack(50, Number.NaN, 400)).toBe(false);
  });

  test("the scrim is darkest at rest and gone once the page has left", () => {
    expect(swipeBackScrimOpacity(0)).toBeCloseTo(SCRIM_MAX_OPACITY);
    expect(swipeBackScrimOpacity(0.5)).toBeCloseTo(SCRIM_MAX_OPACITY / 2);
    expect(swipeBackScrimOpacity(1)).toBe(0);
    expect(swipeBackScrimOpacity(3)).toBe(0);
    for (const odd of ODD) {
      const value = swipeBackScrimOpacity(odd);
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(SCRIM_MAX_OPACITY);
    }
  });
});

describe("the host", () => {
  test("is Android's alone and only when enabled", () => {
    expect(host).toContain('Platform.OS !== "android" || !enabled');
  });

  test("takes only drags that start at the edge, failing every other touch", () => {
    expect(host).toContain("manualActivation: true");
    expect(host).toContain("touch.x <= EDGE_ZONE_PX");
    expect(host).toContain("GestureStateManager.fail(event.handlerTag)");
    expect(host).toContain("GestureStateManager.activate(event.handlerTag)");
  });

  test("does not fail an already-active swipe back when later touches drift or add a finger", () => {
    expect(host).toContain("const active = useSharedValue(false);");
    expect(host).toContain("if (active.value) return;");
    expect(host).toContain("if (active.value || fired.value) return;");
    expect(host).toContain('onActivate: () => {\n        "worklet";\n        active.value = true;\n      },');
    expect(host.match(/active\.value = false;/g)?.length).toBe(2);
  });

  test("goes back through the app's router and calls the JS thread with scheduleOnRN", () => {
    expect(host).toMatch(/import \{ goBack \} from "@\/ui\/navigation"/);
    expect(host).not.toMatch(/from "expo-router"/);
    expect(host).toMatch(/import \{ scheduleOnRN \} from "react-native-worklets"/);
    expect(host).not.toContain("runOnJS");
    expect(host).toContain("scheduleOnRN(handleBack)");
    expect(host).toContain("scheduleOnRN(haptics.selection)");
  });

  test("its motion has mass 1, never follows Reduce Motion's skip, and slides only with light motion on", () => {
    expect(host).toContain("mass: 1");
    expect(host).toContain("reduceMotion: ReduceMotion.Never");
    expect(host).toContain("useLightMotion()");
    expect(host).not.toContain("boxShadow");
  });
});

describe("where it is wired", () => {
  test("every pushed card gets it, a conversation and an agent's profile included", () => {
    expect(layout).toContain('import { SwipeBackHost } from "@/ui/android/SwipeBackHost"');
    expect(layout).toContain("<SwipeBackHost enabled={canSwipeBack}>");
    expect(layout).toContain('const OWN_STAGE = new Set(["(tabs)", "chat/[channelId]", "agent/[id]"]);');
    // The stage still skips the screens that draw their own, but the swipe doesn't read OWN_STAGE.
    const rule = /const canSwipeBack = ([^;]+);/.exec(layout)?.[1] ?? "";
    expect(rule).toContain('route.name !== "(tabs)"');
    expect(rule).toContain("options.gestureEnabled !== false");
    expect(rule).toContain("card");
    expect(rule).not.toContain("OWN_STAGE");
  });

  test("the screens that turned the gesture off keep it off", () => {
    expect(layout).toMatch(/name="review\/edit\/\[id\]" options=\{\{ \.\.\.pushed, gestureEnabled: false \}\}/);
  });
});
