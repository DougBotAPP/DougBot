import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { exhaust, product } from "@dougbot/ui/testing/property";
import { botClockRuns, CALM } from "../src/ui/calm";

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
    "src/agent/bot-clock.tsx": /running = botClockRuns\(hasActive, appActive\)[\s\S]*frame\.setActive\(running\)/,
    "src/ui/motion/send-pop.tsx": /if \(CALM\) return;/,
    "src/providers/AppProviders.tsx": /ReducedMotionConfig mode=\{ReduceMotion\.Always\}/,
  };
  for (const [path, rule] of Object.entries(wired))
    expect({ path, wired: rule.test(read(path)) }).toEqual({ path, wired: true });
});

test("db736cb6d8 only the foreground clock can advance and calm mode always stops it", () => {
  const pause = read("src/agent/live.tsx");
  expect(pause).not.toMatch(/frameClock|useFrameTime|requestAnimationFrame|useFrameCallback|setInterval/);
  expect(pause).toContain("value={parent || paused}");
  const flags = [false, true];
  exhaust(product(flags, flags, flags), ([visible, active, calm]) => {
    const allowed = Number(visible) + Number(active) + Number(!calm) === 3;
    expect(botClockRuns(visible, active, calm)).toBe(allowed);
    expect(botClockRuns(visible, active)).toBe(false);
  });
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

/**
 * Opening and closing (doug-0147's addendum 2026-12-09): what a tap opens or closes moves on one shared motion
 * (`useOpenMotion`), a fade and a spring that lands without a bounce to watch, and the press gives under the finger
 * again. Each says `ReduceMotion.Never` and reads the system's Reduce Motion itself.
 */
test("light motion: open and close share one spring, and the press gives under the finger", async () => {
  const { dampingRatio, LIGHT } = await import("../src/ui/motion/light-logic");
  const ratio = dampingRatio(LIGHT.openSpring);
  // Fast and soft: under 1 so it never crawls in, over 0.8 so it never bounces.
  expect(ratio).toBeGreaterThan(0.8);
  expect(ratio).toBeLessThan(1);
  // What leaves goes faster than what comes, and both stay under an entrance's length.
  expect(LIGHT.openOutMs).toBeLessThan(LIGHT.openInMs);
  expect(LIGHT.openInMs).toBeLessThanOrEqual(LIGHT.enterMs);
  const light = read("src/ui/motion/light.ts");
  const open = light.slice(light.indexOf("const OPEN = {"), light.indexOf("export function useOpenMotion"));
  // Every preset says Never, and none of it is a blur, a shader or a frame clock.
  expect(open.match(/\.reduceMotion\(NEVER\)/g)?.length).toBe(6);
  expect(open).not.toMatch(/Blur|Shader|useFrameCallback|withRepeat/);
  expect(light).toContain("return useLightMotion() ? OPEN : STILL;");
  // The kit's press and the send button read light motion, never the theme's still switch.
  const press = read("src/ui/PressScale.tsx");
  expect(press).toContain("const light = useLightMotion();");
  expect(press).not.toContain("reducedMotion");
  const composer = read("src/ui/Composer.tsx");
  expect(composer).toContain("pressed.value = light ? withSpring(1, press) : 1;");
  for (const path of [
    "src/ui/Grouped.tsx",
    "src/ui/SearchField.tsx",
    "src/features/chats/TodayStrip.tsx",
    "src/features/chat/ClippedMessage.tsx",
    "src/features/chat/FoldedBody.tsx",
    "src/features/chat/MentionPicker.tsx",
    "src/features/chat/ChannelPicker.tsx",
  ])
    expect({ path, open: read(path).includes("useOpenMotion()") }).toEqual({ path, open: true });
});

/**
 * Under `CALM` the theme's `reducedMotion` is always on, so `entering={reducedMotion ? undefined : …}` never moves:
 * dead motion. What opens or closes takes `useOpenMotion` instead. The count only goes down.
 */
test("no new motion gated by the theme's still switch", () => {
  const files = (dir: string): string[] =>
    readdirSync(join(import.meta.dir, "..", dir), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? files(`${dir}/${e.name}`) : /\.tsx?$/.test(e.name) ? [`${dir}/${e.name}`] : [],
    );
  const dead = /(entering|exiting|layout)=\{\s*(reduced|reducedMotion)\s*\?\s*undefined\s*:/g;
  const count = [...files("src"), ...files("app")].reduce((n, path) => n + (read(path).match(dead)?.length ?? 0), 0);
  expect(count).toBeLessThanOrEqual(74);
});
