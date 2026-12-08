import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CALM } from "../src/ui/calm";

/** The phone app keeps still and solid (docs/adr/doug-0147-mobile-stability-first.md); each switch stays wired. */
const read = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8");

test("the app keeps still and solid", () => {
  expect(CALM).toBe(true);
});

test("every moving or translucent part reads the switch", () => {
  const wired: Record<string, RegExp> = {
    "src/ui/theme.tsx": /reducedMotion = CALM[\s\S]*useState\(CALM\)/,
    "src/ui/transparency.ts": /useState\(CALM\)/,
    "src/features/island/IslandGlass.tsx": /useState\(CALM\)/,
    "src/ui/Glass.tsx": /solid \|\| CALM/,
    "src/agent/live.tsx": /!CALM/,
    "src/agent/bot-clock.tsx": /!CALM/,
    "src/ui/motion/send-pop.tsx": /if \(CALM\) return;/,
    "src/providers/AppProviders.tsx": /ReducedMotionConfig mode=\{ReduceMotion\.Always\}/,
  };
  for (const [path, rule] of Object.entries(wired))
    expect({ path, wired: rule.test(read(path)) }).toEqual({ path, wired: true });
});

/**
 * Light motion (doug-0147's addendum 2026-12-07): a short list of animations runs while the app keeps still. Each
 * says `ReduceMotion.Never` (the global `Always` would end it at once) and reads the system's Reduce Motion itself;
 * every loop stops while the app isn't active; nothing in it is a shader, a blur or a frame clock.
 */
test("light motion: entrances and loops that leave with the app", async () => {
  const { entranceDelay, entranceIsNew, LIGHT, loopRuns } = await import("../src/ui/motion/light-logic");
  const on = { moving: true, light: true, paused: false, appActive: true };
  expect(loopRuns(on)).toBe(true);
  // Inactive (a call, Control Center, about to suspend) stops it as the background does.
  expect(loopRuns({ ...on, appActive: false })).toBe(false);
  expect(loopRuns({ ...on, paused: true })).toBe(false);
  expect(loopRuns({ ...on, light: false })).toBe(false);
  expect(loopRuns({ ...on, moving: false })).toBe(false);
  // A page's blocks come in a beat apart, and no page keeps arriving.
  expect(entranceDelay(0)).toBe(0);
  expect(entranceDelay(1)).toBe(LIGHT.staggerMs);
  expect(entranceDelay(50)).toBe(LIGHT.staggered * LIGHT.staggerMs);
  expect(LIGHT.enterMs).toBeLessThanOrEqual(400);
  expect(LIGHT.rise).toBeLessThanOrEqual(12);
  // The splash leaving and `markLaunched` asking at once is one entrance.
  expect(entranceIsNew(0, 1000)).toBe(true);
  expect(entranceIsNew(1000, 1000 + LIGHT.replayGapMs - 1)).toBe(false);
  expect(entranceIsNew(1000, 1000 + LIGHT.replayGapMs)).toBe(true);
});

test("light motion is wired where it runs, and nowhere draws a frame clock for it", () => {
  const light = read("src/ui/motion/light.ts");
  expect(light).toContain("reduceMotion: ReduceMotion.Never");
  expect(light).toContain('AccessibilityInfo.addEventListener("reduceMotionChanged"');
  expect(light).not.toMatch(/useFrameCallback|@shopify\/react-native-skia|BlurView|GlassView/);
  expect(read("src/agent/loop.ts")).toMatch(/loopRuns\(\{ moving, light, paused, appActive \}\)/);
  expect(read("src/agent/loop.ts")).toContain("ReduceMotion.Never");
  for (const path of ["src/features/chat/LiveRows.tsx", "src/features/chat/ToolCalls.tsx", "src/agent/PixelMarks.tsx"])
    expect({ path, light: read(path).includes("const reduced = !useLightMotion();") }).toEqual({ path, light: true });
  const tabs = read("src/features/shell/TabScreen.tsx");
  expect(tabs).toContain("useEntranceStyle(0, focused)");
  expect(tabs).toContain("useWakeStyle()");
  expect(read("src/features/launch/LaunchSplash.tsx")).toContain("if (leaving) playEntrance();");
  const sw = read("src/features/launch/WorkspaceSwitch.tsx");
  expect(sw).toMatch(/CALM \? \(\s*<SwitchLight/);
  // The light switch is opacity and a rise: no shader, no walk, no frame clock.
  const lightSwitch = sw.slice(sw.indexOf("function SwitchLight("), sw.indexOf("function SwitchCurtain("));
  expect(lightSwitch).not.toMatch(/Canvas|Shader|useFrameCallback|DougWalkStage/);
  expect(lightSwitch).toContain("playEntrance()");
  const face = read("src/ui/motion/DougFace.tsx");
  expect(face).toContain("const blinking = alive && light && inFront;");
  // His thinking drift and sleeping breath redraw every frame: they stay with the theme's still motion.
  expect(face).toContain("const moving = alive && !reduced;");
  expect(read("src/features/chat/ChatScreen.tsx")).toContain("const stillRows = !useLightMotion();");
});
