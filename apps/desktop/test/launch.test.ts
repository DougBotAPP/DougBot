import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bezier, LAUNCH, LIFT, LIFT_SCALE, launchFrame, out, tilePop } from "../src/cover/launch";

/**
 * The main window's opening (docs/adr/doug-0055-redesign-vidro.md) and its way out into the page: short, on the kit's
 * strong ease-out (docs/adr/doug-0078-motion-tokens.md), still once it is done, and only a fade with reduced motion.
 */

describe("the kit's curves in script", () => {
  test("`out` is cubic-bezier(0.23, 1, 0.32, 1): most of the way in its first third", () => {
    expect(out(0)).toBe(0);
    expect(out(1)).toBe(1);
    expect(out(1 / 3)).toBeGreaterThan(0.85);
    // The keyword ease-out the kit moved away from is at about 48% there.
    expect(bezier(0, 0, 0.58, 1)(1 / 3)).toBeLessThan(0.6);
  });

  test("it only goes forward", () => {
    let last = -1;
    for (let t = 0; t <= 1.0001; t += 0.01) {
      const v = out(t);
      expect(v).toBeGreaterThanOrEqual(last - 1e-9);
      last = v;
    }
  });
});

describe("the intro", () => {
  test("the tile's spring settles by its pop and holds", () => {
    expect(tilePop(LAUNCH.pop)).toBe(1);
    expect(tilePop(LAUNCH.pop + 100)).toBe(1);
  });

  test("nothing moves once it is over while the page loads (no loop while it waits)", () => {
    expect(launchFrame(LAUNCH.intro - 1, null, false).still).toBe(false);
    expect(launchFrame(LAUNCH.intro, null, false).still).toBe(true);
    const a = launchFrame(LAUNCH.intro, null, false);
    const b = launchFrame(LAUNCH.intro + 5000, null, false);
    expect(b).toEqual(a);
  });
});

describe("the way out into the page", () => {
  const at = 2000;

  test("between 150 and 250 ms, as long as cover.rs's fade", () => {
    expect(LAUNCH.exit).toBeGreaterThanOrEqual(150);
    expect(LAUNCH.exit).toBeLessThanOrEqual(250);
    const rust = readFileSync(join(import.meta.dir, "../src-tauri/src/cover.rs"), "utf8");
    expect(rust).toContain(`const FADE: Duration = Duration::from_millis(${LAUNCH.exit});`);
  });

  test("the cover never holds the page past its intro and a beat", () => {
    const rust = readFileSync(join(import.meta.dir, "../src-tauri/src/cover.rs"), "utf8");
    const opening = Number(rust.match(/pub const OPENING: Duration = Duration::from_millis\((\d+)\);/)?.[1]);
    expect(opening).toBeGreaterThanOrEqual(LAUNCH.intro);
    expect(opening).toBeLessThanOrEqual(LAUNCH.intro + 100);
  });

  test("ends with nothing left over the page, and stops asking for frames", () => {
    const end = launchFrame(at + LAUNCH.exit, at, false);
    expect(end.stage).toBe(0);
    expect(end.tile).toBe(0);
    expect(end.name).toBe(0);
    expect(end.still).toBe(true);
    expect(end.lift).toBeCloseTo(-LIFT);
    expect(end.scale).toBeCloseTo(LIFT_SCALE);
  });

  test("a quick start: the tile is mostly gone by the middle, the stage thins without a pause", () => {
    const mid = launchFrame(at + LAUNCH.exit / 2, at, false);
    expect(mid.tile).toBeLessThan(0.15);
    expect(mid.stage).toBeLessThan(0.3);
    // The stage only goes one way: no dip and back.
    let last = 1;
    for (let ms = 0; ms <= LAUNCH.exit; ms += 10) {
      const f = launchFrame(at + ms, at, false);
      expect(f.stage).toBeLessThanOrEqual(last + 1e-9);
      last = f.stage;
    }
  });

  test("a short step back, never a flight across the window", () => {
    expect(LIFT).toBeLessThanOrEqual(48);
    expect(LIFT_SCALE).toBeGreaterThanOrEqual(0.85);
  });

  test("reduced motion: nothing moves, the cover only fades", () => {
    for (let ms = 0; ms <= LAUNCH.exit; ms += 20) {
      const f = launchFrame(at + ms, at, true);
      expect(f.scale).toBe(1);
      expect(f.lift).toBe(0);
      expect(f.head).toBe(0);
    }
    expect(launchFrame(at + LAUNCH.exit, at, true).stage).toBe(0);
  });
});
