import { describe, expect, test } from "bun:test";
import {
  exitLength,
  FRONT,
  OPENING,
  openingFrame,
  PEEK,
  SWITCH,
  switchFrame,
  WALK,
  type WalkFrame,
  waitingFrame,
} from "../src/motion/doug-walk";

const sample = (to: number, frame: (ms: number) => WalkFrame, step = 8) => {
  const out: { ms: number; f: WalkFrame }[] = [];
  for (let ms = 0; ms <= to; ms += step) out.push({ ms, f: frame(ms) });
  return out;
};

/**
 * In the logo he is `BLEED` bigger than the still icon so the tile always crops him: the room below the tile's base is
 * about 0.04 of the tile, so nothing may lift him in the logo's size by more than 0.03 (the owner's note of 2026-11-29:
 * a lime strip showed under him when an easing overshot).
 */
const MAX_RISE = 0.03;

describe("the Doug walking into his tile", () => {
  test("in the logo's size he never rises above his place by more than the bleed allows", () => {
    const frames = [
      ...sample(OPENING.waitFrom + OPENING.waitLoop * 2, (ms) => openingFrame(ms, null, false)),
      ...sample(SWITCH.loop * 2, (ms) => switchFrame(ms, null, false)),
    ];
    for (const { f } of frames) {
      if (!f.doug || f.doug.size < PEEK.size - 1e-6) continue;
      expect(f.doug.y).toBeGreaterThanOrEqual(PEEK.y - MAX_RISE);
    }
  });

  test("the waiting loop's hop stays inside the bleed", () => {
    for (let ms = 0; ms < OPENING.waitLoop; ms += 4) {
      const y = waitingFrame(ms).doug?.y ?? PEEK.y;
      expect(y).toBeGreaterThanOrEqual(PEEK.y - MAX_RISE);
    }
  });

  test("no easing overshoots between the old logo and the new one", () => {
    for (let ms = OPENING.closerFrom; ms <= OPENING.closerTo; ms += 4) {
      const d = openingFrame(ms, null, false).doug;
      expect(d?.size ?? 0).toBeLessThanOrEqual(PEEK.size + 1e-9);
      expect(d?.size ?? 0).toBeGreaterThanOrEqual(FRONT.size - 1e-9);
    }
  });

  test("outside the tile he is green; landed in it, only the black shows", () => {
    expect(openingFrame(OPENING.walkFrom + 400, null, false).outside).toBe(1);
    expect(openingFrame(OPENING.land + 60, null, false).outside).toBe(0);
    expect(switchFrame(SWITCH.jumpOutTo + 200, null, false).outside).toBe(1);
    expect(switchFrame(SWITCH.closerTo + 50, null, false).outside).toBe(0);
  });

  test("he moves smoothly: no jump between two frames 8 ms apart (but the loop's turn, when he is away)", () => {
    for (const run of [
      sample(OPENING.waitFrom + 1000, (ms) => openingFrame(ms, null, false)),
      sample(SWITCH.loop - 8, (ms) => switchFrame(ms, null, false)),
    ]) {
      for (let i = 1; i < run.length; i++) {
        const a = run[i - 1]?.f.doug;
        const b = run[i]?.f.doug;
        if (!a || !b) continue;
        expect(Math.abs(a.x - b.x)).toBeLessThan(0.05);
        expect(Math.abs(a.y - b.y)).toBeLessThan(0.05);
        expect(Math.abs(a.size - b.size)).toBeLessThan(0.05);
      }
    }
  });

  test("ready at any moment, the way out ends: into his place when he wasn't, then lifted and gone", () => {
    for (let ready = 0; ready < OPENING.waitFrom + 500; ready += 97) {
      const at = openingFrame(ready, null, false);
      const end = openingFrame(ready + exitLength(at), ready, false);
      expect(end.done).toBe(true);
      expect(end.stage).toBeCloseTo(0, 5);
      expect(end.tileOpacity).toBeCloseTo(0, 5);
    }
    for (let ready = 0; ready < SWITCH.loop; ready += 131) {
      const at = switchFrame(ready, null, false);
      expect(switchFrame(ready + exitLength(at), ready, false).done).toBe(true);
      // Halfway through the flight he is on his way to his place, seen.
      if (exitLength(at) > WALK.exit) expect(switchFrame(ready + WALK.fly, ready, false).doug).not.toBeNull();
    }
  });

  test("already in his place, the way out is only the lift", () => {
    const ready = OPENING.waitFrom + 10;
    expect(exitLength(openingFrame(ready, null, false))).toBe(WALK.exit);
  });

  test("reduced motion: nothing moves, the logo fades in and out", () => {
    const a = openingFrame(50, null, true);
    const b = openingFrame(1500, null, true);
    expect(a.doug).toEqual(b.doug);
    expect(b.done).toBe(true);
    expect(openingFrame(1500 + WALK.exit, 1500, true).done).toBe(true);
    expect(switchFrame(900, null, true).doug).toEqual(PEEK);
  });

  test("a page that loaded again starts the switch walking in", () => {
    const f = switchFrame(0, null, false, SWITCH.afterLoad);
    expect(f.doug).toBeNull();
    const walking = switchFrame(SWITCH.turnTo - SWITCH.afterLoad + 300, null, false, SWITCH.afterLoad);
    expect(walking.doug?.x ?? 0).toBeLessThan(0);
  });
});
