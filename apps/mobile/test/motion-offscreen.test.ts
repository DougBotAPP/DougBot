import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/**
 * Nothing animates where nobody sees it (docs/adr/doug-0082-iphone-leve.md): the native stack keeps the screens under
 * a pushed one mounted, and a loop on the UI thread there would keep drawing. Every file with a looping animation
 * (`withRepeat`) reads the screen's focus, through `useStillMotion` (Reduce Motion or off screen) or the living
 * things' own `useLivePaused`. The few listed here are on screen whenever they exist.
 */
const src = resolve(import.meta.dir, "../src");

/** Shown whenever they exist: the call's bar over every screen, the Home's widgets swaying only while a finger edits them. */
const ALWAYS_SHOWN = new Set(["features/call/CallProvider.tsx", "features/home/HomeWidgets.tsx"]);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

describe("loops stop off screen", () => {
  const loops = files(src).filter((f) => readFileSync(f, "utf8").includes("withRepeat("));

  test("there are loops to check (the scan finds them)", () => {
    expect(loops.length).toBeGreaterThan(5);
  });

  test("every loop reads the screen's focus, or is listed as always shown", () => {
    const blind = loops
      .map((f) => relative(src, f))
      .filter((name) => !ALWAYS_SHOWN.has(name))
      .filter((name) => !/useStillMotion|useLivePaused/.test(readFileSync(join(src, name), "utf8")));
    expect(blind).toEqual([]);
  });

  test("the skeleton's pulse is still off screen and with Reduce Motion", () => {
    const skeleton = readFileSync(join(src, "ui/Skeleton.tsx"), "utf8");
    expect(skeleton).toContain("useStillMotion()");
    expect(skeleton).toContain("cancelAnimation(k)");
  });
});
