import { describe, expect, test } from "bun:test";
import {
  distanceToBounds,
  ENTRY_MARGIN_PX,
  type GateBounds,
  POLL_INTERVAL_FAR_MS,
  POLL_INTERVAL_MID_MS,
  POLL_INTERVAL_NEAR_MS,
  POLLS_TO_STOP,
  PointerForwardingGate,
  pollIntervalForDistance,
} from "../electron/main/pointer-forwarding-gate";

describe("PointerForwardingGate", () => {
  test("computes distance to panel bounds with entry margin and maps distance to adaptive intervals", () => {
    const bounds: GateBounds = { x: 400, y: 0, width: 614, height: 50 };
    expect(distanceToBounds(bounds, { x: 500, y: 20 })).toBe(0);
    expect(distanceToBounds(bounds, { x: 400 - ENTRY_MARGIN_PX, y: 50 + ENTRY_MARGIN_PX })).toBe(0);
    expect(distanceToBounds(bounds, { x: 350, y: 20 })).toBe(50 - ENTRY_MARGIN_PX);
    expect(distanceToBounds(bounds, { x: 700, y: 300 })).toBe(250 - ENTRY_MARGIN_PX);

    expect(pollIntervalForDistance(0)).toBe(POLL_INTERVAL_NEAR_MS);
    expect(pollIntervalForDistance(60)).toBe(POLL_INTERVAL_NEAR_MS);
    expect(pollIntervalForDistance(61)).toBe(POLL_INTERVAL_MID_MS);
    expect(pollIntervalForDistance(180)).toBe(POLL_INTERVAL_MID_MS);
    expect(pollIntervalForDistance(181)).toBe(POLL_INTERVAL_FAR_MS);
  });

  test("enables forwarding and injects synthetic entry mouseMove only when cursor enters visible panel bounds", () => {
    let cursor = { x: 100, y: 600 };
    let visible = true;
    const forwardingCalls: boolean[] = [];
    const moveEvents: Array<{ x: number; y: number }> = [];
    let leaveCalls = 0;
    const scheduled: Array<{ cb: () => void; ms: number }> = [];
    const cleared: number[] = [];

    const gate = new PointerForwardingGate({
      getCursorScreenPoint: () => cursor,
      isWindowVisible: () => visible,
      getBounds: () => ({ x: 400, y: 0, width: 614, height: 50 }),
      setForwarding: (forward) => forwardingCalls.push(forward),
      sendMouseMove: (x, y) => moveEvents.push({ x, y }),
      sendMouseLeave: () => {
        leaveCalls += 1;
      },
      setTimeout: (cb, ms) => {
        scheduled.push({ cb, ms });
        return scheduled.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (handle) => cleared.push(handle as unknown as number),
    });

    gate.sync();
    expect(gate.forwarding).toBe(false);
    expect(forwardingCalls).toEqual([]);
    expect(moveEvents).toEqual([]);
    expect(scheduled.at(-1)?.ms).toBe(POLL_INTERVAL_FAR_MS);

    // Move cursor near panel (< 180 px): still outside, mid polling, forwarding stays off.
    cursor = { x: 500, y: 150 };
    scheduled.at(-1)?.cb();
    expect(gate.forwarding).toBe(false);
    expect(forwardingCalls).toEqual([]);
    expect(scheduled.at(-1)?.ms).toBe(POLL_INTERVAL_MID_MS);

    // Move cursor into panel: flips forward on once and injects relative entry coordinates.
    cursor = { x: 425, y: 18 };
    scheduled.at(-1)?.cb();
    expect(gate.forwarding).toBe(true);
    expect(forwardingCalls).toEqual([true]);
    expect(moveEvents).toEqual([{ x: 25, y: 18 }]);
    expect(scheduled.at(-1)?.ms).toBe(POLL_INTERVAL_NEAR_MS);

    // Staying inside keeps forwarding on without duplicate synthetic moves.
    cursor = { x: 430, y: 20 };
    scheduled.at(-1)?.cb();
    expect(gate.forwarding).toBe(true);
    expect(forwardingCalls).toEqual([true]);
    expect(moveEvents).toHaveLength(1);

    // Moving outside keeps forwarding through POLLS_TO_STOP - 1 grace poll so macOS delivers pointerleave, then resets + emits mouseLeave.
    expect(POLLS_TO_STOP).toBe(2);
    cursor = { x: 10, y: 600 };
    scheduled.at(-1)?.cb();
    expect(gate.forwarding).toBe(true);
    expect(leaveCalls).toBe(0);
    expect(scheduled.at(-1)?.ms).toBe(POLL_INTERVAL_NEAR_MS);

    scheduled.at(-1)?.cb();
    expect(gate.forwarding).toBe(false);
    expect(leaveCalls).toBe(1);
    expect(forwardingCalls).toEqual([true, false]);

    // Hiding window stops polling cleanly.
    visible = false;
    const beforeHideCount = scheduled.length;
    scheduled.at(-1)?.cb();
    expect(scheduled.length).toBe(beforeHideCount);

    // Restoring visibility schedules polling again, and dispose cancels the pending timer cleanly.
    visible = true;
    gate.sync();
    expect(scheduled.length).toBe(beforeHideCount + 1);
    gate.dispose();
    expect(cleared.length).toBeGreaterThan(0);
  });

  test("pauses polling while interactive and forces resync + mouseLeave when interactive exits", () => {
    let cursor = { x: 10, y: 600 };
    const forwardingCalls: boolean[] = [];
    let leaveCalls = 0;
    const scheduled: Array<{ cb: () => void; ms: number }> = [];

    const gate = new PointerForwardingGate({
      getCursorScreenPoint: () => cursor,
      isWindowVisible: () => true,
      getBounds: () => ({ x: 400, y: 0, width: 614, height: 50 }),
      setForwarding: (forward) => forwardingCalls.push(forward),
      sendMouseMove: () => {},
      sendMouseLeave: () => {
        leaveCalls += 1;
      },
      setTimeout: (cb, ms) => {
        scheduled.push({ cb, ms });
        return scheduled.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: () => {},
    });

    gate.sync();
    const afterFirstSync = scheduled.length;
    gate.setInteractive(true);
    expect(gate.interactive).toBe(true);
    expect(gate.forwarding).toBe(false);
    expect(scheduled.length).toBe(afterFirstSync);

    // Exiting interactive forces an explicit forwarding sync + mouseLeave even though internal state was false.
    cursor = { x: 10, y: 600 };
    gate.setInteractive(false);
    expect(gate.interactive).toBe(false);
    expect(leaveCalls).toBe(1);
    expect(forwardingCalls).toEqual([false]);
    expect(scheduled.length).toBe(afterFirstSync + 1);

    // Dispose while forwarding is active always turns forwarding back off and emits mouseLeave.
    cursor = { x: 450, y: 10 };
    scheduled.at(-1)?.cb();
    expect(gate.forwarding).toBe(true);
    gate.dispose();
    expect(gate.forwarding).toBe(false);
    expect(leaveCalls).toBe(2);
    expect(forwardingCalls).toEqual([false, true, false]);
  });
});
