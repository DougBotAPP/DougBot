import { describe, expect, test } from "bun:test";
import {
  ANDROID_CANCEL,
  ANDROID_HOLD_MS,
  ANDROID_MOVE,
  ANDROID_START,
  DISARM_AT,
  endPullMoveDecision,
  PULL_DISTANCE,
  PULL_STEPS,
  pullDeadZone,
  pullStep,
  pullTravel,
  rubberBand,
  shouldStartEndPull,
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

  test("Android's end pull fails on touch-down unless enabled, at the end, single-touch, and finite", () => {
    expect(shouldStartEndPull(true, true, 1, 100, 400)).toBe(true);
    expect(shouldStartEndPull(true, false, 1, 100, 400)).toBe(false);
    expect(shouldStartEndPull(false, true, 1, 100, 400)).toBe(false);
    expect(shouldStartEndPull(true, true, 2, 100, 400)).toBe(false);
    expect(shouldStartEndPull(true, true, 0, 100, 400)).toBe(false);
    expect(shouldStartEndPull(true, true, 1, Number.NaN, 400)).toBe(false);
    expect(shouldStartEndPull(true, true, 1, 100, Number.POSITIVE_INFINITY)).toBe(false);
  });

  test("Android's end pull cannot hijack a mid-scroll gesture if atEnd drops or a second finger lands", () => {
    expect(endPullMoveDecision(true, true, 1, ANDROID_START + 1, 0, true, 10)).toBe("activate");
    expect(endPullMoveDecision(true, false, 1, ANDROID_START + 20, 0, true, 10)).toBe("fail");
    expect(endPullMoveDecision(false, true, 1, ANDROID_START + 20, 0, true, 10)).toBe("fail");
    expect(endPullMoveDecision(true, true, 2, ANDROID_START + 20, 0, true, 10)).toBe("fail");
    expect(endPullMoveDecision(true, true, 1, ANDROID_MOVE + 1, 0, false, ANDROID_HOLD_MS + 1)).toBe("fail");
    expect(endPullMoveDecision(true, true, 1, ANDROID_MOVE + 1, 0, false, 10)).toBe("move");
    expect(endPullMoveDecision(true, true, 1, 0, ANDROID_CANCEL + 1, true, 10)).toBe("fail");
    expect(endPullMoveDecision(true, true, 1, -(ANDROID_CANCEL + 1), 0, true, 10)).toBe("fail");
    expect(endPullMoveDecision(true, true, 1, 1, 0, false, 10)).toBe("wait");
  });
});
