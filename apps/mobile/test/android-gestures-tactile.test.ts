import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Android's tactile gestures (docs/adr/doug-0162-android-native-speed-gestures-glass.md): the sheet's drag on the UI
 * thread, springs that run while the app otherwise keeps still (`CALM`), the swipe row's slop and the pull's tick.
 */
const src = (rel: string) => readFileSync(join(import.meta.dir, "../src", rel), "utf8");

/** `sheetDrag` lifted out of Sheet.tsx and compiled alone: the module itself pulls in React Native. */
function loadSheetDrag(): (dy: number) => number {
  const text = src("ui/Sheet.tsx");
  const start = text.indexOf("export function sheetDrag(");
  expect(start).toBeGreaterThan(-1);
  const end = text.indexOf("\n}\n", start) + 2;
  const ts = text.slice(start, end).replace(/^export /, "");
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(`${ts}\nmodule.exports = sheetDrag;`);
  const module = { exports: null as unknown };
  new Function("module", js)(module);
  return module.exports as (dy: number) => number;
}

describe("the sheet's drag", () => {
  const sheetDrag = loadSheetDrag();

  test("follows the finger down", () => {
    expect(sheetDrag(0)).toBe(0);
    expect(sheetDrag(40)).toBe(40);
    expect(sheetDrag(300)).toBe(300);
  });

  test("resists up, ever less and never past its limit", () => {
    const a = sheetDrag(-10);
    const b = sheetDrag(-40);
    const c = sheetDrag(-4000);
    expect(a).toBeLessThan(0);
    expect(Math.abs(a)).toBeLessThan(10);
    expect(b).toBeLessThan(a);
    expect(Math.abs(b)).toBeLessThan(40);
    expect(c).toBeGreaterThan(-28);
    expect(Number.isFinite(sheetDrag(-Number.MAX_VALUE))).toBe(true);
  });

  test("stays put on numbers that aren't", () => {
    expect(sheetDrag(Number.NaN)).toBe(0);
    expect(sheetDrag(Number.POSITIVE_INFINITY)).toBe(0);
    expect(sheetDrag(Number.NEGATIVE_INFINITY)).toBe(0);
  });

  test("is a worklet that guards its numbers", () => {
    const text = src("ui/Sheet.tsx");
    const body = text.slice(text.indexOf("export function sheetDrag("));
    expect(body.slice(0, 200)).toContain('"worklet"');
    expect(body.slice(0, 200)).toContain("Number.isFinite");
  });

  test("runs on the UI thread, closes on distance or a flick and springs back otherwise", () => {
    const text = src("ui/Sheet.tsx");
    expect(text).not.toContain("PanResponder");
    expect(text).not.toContain("panHandlers");
    expect(text).toContain("Gesture.Pan()");
    expect(text).toContain("<GestureDetector");
    expect(text).toContain("<GestureHandlerRootView");
    expect(text).toContain('import { scheduleOnRN } from "react-native-worklets"');
    expect(text).not.toContain("runOnJS");
    expect(text).toMatch(/dy > CLOSE_DRAG \|\| vy > CLOSE_FLICK/);
    expect(text).toContain("const CLOSE_FLICK = 850");
    expect(text).toMatch(/damping: 24, stiffness: 320, mass: 1, reduceMotion: ReduceMotion\.Never/);
  });

  test("glides in and out on Android while the app keeps still", () => {
    const text = src("ui/Sheet.tsx");
    expect(text).toContain('Platform.OS === "android" && lightMotion');
    expect(text).toContain("ReduceMotion.Never");
    expect(text).toMatch(/boxShadow: Platform\.OS === "android" \? undefined : shadows\.e3/);
  });
});

describe("springs and slop on Android", () => {
  test("a press springs on Android with mass 1, past CALM", () => {
    const text = src("ui/PressScale.tsx");
    expect(text).toContain('from "./motion/light"');
    expect(text).toContain('Platform.OS === "android" && lightMotion');
    expect(
      text.match(/withSpring\([01], \{ \.\.\.motion\.press, mass: 1, reduceMotion: ReduceMotion\.Never \}\)/g),
    ).toHaveLength(2);
    // iOS keeps its own spring.
    expect(text).toContain("withSpring(1, motion.press)");
    expect(text).toContain("withSpring(0, motion.press)");
  });

  test("the native form sheet gets a lit hairline rim on Android", () => {
    const text = src("ui/SheetSurface.tsx");
    expect(text).toContain("borderTopWidth: StyleSheet.hairlineWidth");
    expect(text).toContain("borderTopColor");
  });

  test("a row swipes only past 14 points sideways", () => {
    const text = src("ui/SwipeRow.tsx");
    expect(text).toContain("const ACTIVE_X = 14");
    expect(text).toContain("dragOffsetFromLeft={ACTIVE_X}");
    expect(text).toContain("dragOffsetFromRight={-ACTIVE_X}");
  });

  test("the pull ticks on Android as its reload ends, and the Doug stays iOS's", () => {
    const text = src("ui/motion/PullDoug.tsx");
    expect(text).toContain('export const PULL_WITH_DOUG = Platform.OS === "ios"');
    expect(text).toContain('import { haptics } from "../haptics"');
    expect(text).toMatch(/was\.current && !refreshing && Platform\.OS === "android"\) haptics\.selection\(\)/);
  });

  test("the floating menu springs on Android and keeps its glass rules", () => {
    const text = src("ui/FloatingMenu.tsx");
    expect(text).toContain("useLightMotion()");
    expect(text).toContain("reducedMotion");
    expect(text).toContain("mass: 1, damping: 22, stiffness: 360, reduceMotion");
    expect(text).toContain("ReduceMotion.Never");
    expect(text).toContain('from "react-native-worklets"');
    expect(text).not.toContain("runOnJS");
    expect(text).not.toContain("boxShadow");
  });
});
