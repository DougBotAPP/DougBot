import { describe, expect, test } from "bun:test";
import {
  DISARM_AT,
  PULL_DISTANCE,
  PULL_STEPS,
  pullDeadZone,
  pullStep,
  pullTravel,
  rubberBand,
} from "../../src/features/chat/end-pull";

describe("the pull past a conversation's end", () => {
  test("nothing shows inside the dead zone, the ring is full a distance past it", () => {
    for (const ios of [true, false]) {
      expect(pullTravel(0, ios)).toBe(0);
      expect(pullTravel(pullDeadZone(ios), ios)).toBe(0);
      expect(pullTravel(pullDeadZone(ios) + PULL_DISTANCE / 2, ios)).toBe(0.5);
      expect(pullTravel(pullDeadZone(ios) + PULL_DISTANCE, ios)).toBe(1);
      expect(pullTravel(pullDeadZone(ios) + PULL_DISTANCE * 3, ios)).toBe(1);
    }
  });

  test("full arms it; it lets go only well under the line, so a trembling finger taps once", () => {
    expect(pullStep(0.99, false).armed).toBe(false);
    expect(pullStep(1, false)).toEqual({ step: PULL_STEPS, armed: true });
    expect(pullStep(DISARM_AT + 0.01, true).armed).toBe(true);
    expect(pullStep(DISARM_AT - 0.01, true).armed).toBe(false);
    expect(pullStep(DISARM_AT + 0.01, false).armed).toBe(false);
  });

  test("each twelfth of the ring is a step", () => {
    expect(pullStep(0, false).step).toBe(0);
    expect(pullStep(1 / PULL_STEPS, false).step).toBe(1);
    expect(pullStep(0.5, false).step).toBe(PULL_STEPS / 2);
  });

  test("Android's band follows the finger less and less and never passes its edge", () => {
    expect(rubberBand(0)).toBe(0);
    const near = rubberBand(50);
    const far = rubberBand(500);
    expect(near).toBeGreaterThan(40);
    expect(near).toBeLessThan(50);
    expect(far - rubberBand(450)).toBeLessThan(near);
    expect(rubberBand(1e6)).toBeLessThan(320);
  });
});
