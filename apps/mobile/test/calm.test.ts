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
    "src/agent/loop.ts": /!CALM/,
    "src/agent/live.tsx": /!CALM/,
    "src/agent/bot-clock.tsx": /!CALM/,
    "src/ui/motion/send-pop.tsx": /if \(CALM\) return;/,
    "src/providers/AppProviders.tsx": /ReducedMotionConfig mode=\{ReduceMotion\.Always\}/,
  };
  for (const [path, rule] of Object.entries(wired))
    expect({ path, wired: rule.test(read(path)) }).toEqual({ path, wired: true });
});
