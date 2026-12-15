import { expect, test } from "bun:test";
import {
  CLOSE_AFTER_MS,
  CLOSE_BUMP_MS,
  edgePath,
  middleIndex,
  OPEN_H,
  OPEN_W,
  PICK_AFTER_MS,
  PILL_AT,
  PULL_OPEN,
  PUSH_CLOSE,
  pillCenter,
  pillHome,
  pulledSize,
  pullOpens,
  pushedSize,
  pushStarts,
  revealOf,
  SCREEN_OPEN,
  SLIDE_OPEN,
  SPRING_H,
  SPRING_W,
  STEP,
  SWITCH_IN_MS,
  screenSwipeFails,
  screenSwipeOpens,
  settleAt,
  TAP_HOLD_MS,
  TOUCH_BUMP,
  wheelAgents,
  wheelDistance,
  wheelItem,
} from "../src/features/chat/edge-picker";

test("the pill has no outline until it has a size, then grows out of the edge", () => {
  expect(edgePath(0, 100, 300, 100)).toBe("");
  expect(edgePath(10, 0.2, 300, 100)).toBe("");
  const d = edgePath(OPEN_W, OPEN_H, 300, 100);
  expect(d.startsWith("M100 ")).toBe(true);
  expect(d.endsWith("Z")).toBe(true);
  // Its leftmost line is the open width in from the edge, between the top and bottom corners.
  expect(d).toContain(`V${300 + OPEN_H / 2 - 24}`);
  expect(d).toContain(`C${100 - OPEN_W} `);
});

test("the wheel loops: every agent sits the shortest way round from the middle", () => {
  expect(wheelDistance(0, 0, 5)).toBe(0);
  expect(wheelDistance(1, 0, 5)).toBe(1);
  expect(wheelDistance(4, 0, 5)).toBe(-1);
  expect(wheelDistance(0, 4.6, 5)).toBeCloseTo(0.4);
  expect(wheelDistance(2, 0, 4)).toBe(-2);
  for (const pos of [-7.3, 0, 2.5, 13.9]) {
    const d = wheelDistance(3, pos, 6);
    expect(d).toBeGreaterThanOrEqual(-3);
    expect(d).toBeLessThan(3);
  }
});

test("the middle agent is the nearest one, whichever way the wheel turned", () => {
  expect(middleIndex(0, 5)).toBe(0);
  expect(middleIndex(1.4, 5)).toBe(1);
  expect(middleIndex(-1, 5)).toBe(4);
  expect(middleIndex(12, 5)).toBe(2);
  expect(middleIndex(3, 0)).toBe(0);
});

test("the middle agent is largest and fully seen; the rest shrink and fade, hidden while the pill is closed", () => {
  const mid = wheelItem(0, 1);
  expect(mid).toEqual({ y: 0, scale: 1.12, opacity: 1 });
  const next = wheelItem(1, 1);
  expect(next.scale).toBeCloseTo(0.76);
  expect(next.opacity).toBeCloseTo(0.55);
  expect(wheelItem(-2, 1).opacity).toBe(0);
  expect(wheelItem(0, 0).opacity).toBe(0);
  expect(revealOf(0)).toBe(0);
  expect(revealOf(OPEN_H)).toBe(1);
});

test("a release settles on the nearest agent, a fling at most one and a half further", () => {
  expect(settleAt(2.3, 0)).toBe(2);
  expect(settleAt(2.3, 4)).toBe(3);
  expect(settleAt(2.3, 100)).toBe(4);
  expect(settleAt(2.3, -100)).toBe(1);
});

test("the pill opens where the finger is, kept clear of the bar and the composer", () => {
  expect(pillCenter(400, 100, 800)).toBe(400);
  expect(pillCenter(50, 100, 800)).toBe(100 + OPEN_H / 2);
  expect(pillCenter(790, 100, 800)).toBe(800 - OPEN_H / 2);
  // No room for the whole pill: its middle between the two.
  expect(pillCenter(300, 100, 250)).toBe(175);
});

test("one finger: pull out to open, turn early, push back to close", () => {
  expect(pulledSize(0)).toEqual(TOUCH_BUMP);
  expect(pulledSize(PULL_OPEN * 3).w).toBe(OPEN_W);
  expect(pullOpens(PULL_OPEN, 0)).toBe(true);
  expect(pullOpens(10, 40)).toBe(false);
  expect(pullOpens(20, 30)).toBe(true);
  expect(pullOpens(20, 5)).toBe(false);
  expect(pushStarts(20, 3)).toBe(true);
  expect(pushStarts(20, 15)).toBe(false);
  expect(pushStarts(8, 0)).toBe(false);
  expect(pushedSize(0)).toEqual({ w: OPEN_W, h: OPEN_H });
  expect(pushedSize(PUSH_CLOSE)).toEqual({ w: 14, h: 40 });
});

const team = ["a", "b", "doug", "c", "d", "e"].map((id) => ({ id, right: id === "doug" }));
const wheel = (
  currentId: string,
  by: { recent?: string[]; talked?: string[]; latest?: string[] } = {},
  hidden: string[] = [],
) =>
  wheelAgents(team, new Set(hidden), (a) => a.right, { currentId, recent: [], talked: [], latest: [], ...by }).map(
    (a) => a.id,
  );
/** Who the pill shows `d` agents from its middle (under it, or over it when negative) as it opens. */
const at = (ids: string[], d: number) => ids.find((_, i) => wheelDistance(i, 0, ids.length) === d);

test("beside the open conversation: the last two written to, then the most talked to, never talked to the furthest", () => {
  const ids = wheel("c", { recent: ["c", "a", "d", "b", "e"], talked: ["e", "c", "b", "d", "a"] });
  expect(at(ids, 0)).toBe("c");
  expect(at(ids, 1)).toBe("a");
  expect(at(ids, -1)).toBe("d");
  expect(at(ids, 2)).toBe("e");
  expect(at(ids, -2)).toBe("b");
  // Never written to: the furthest, and nobody is lost.
  expect(at(ids, -3)).toBe("doug");
  expect([...ids].sort()).toEqual(team.map((a) => a.id).sort());
});

test("with nothing from the server, the latest conversations lead, then the right hand; hidden agents are left out", () => {
  const latest = wheel("a", { latest: ["d", "a"] });
  expect(at(latest, 1)).toBe("d");
  expect(at(latest, -1)).toBe("doug");
  expect(at(wheel("a"), 1)).toBe("doug");
  // A hidden agent takes no place beside the middle: the next one written to does.
  const hidden = wheel("a", { recent: ["b", "e", "d"], talked: ["b", "d", "e"] }, ["b"]);
  expect(hidden).not.toContain("b");
  expect([at(hidden, 1), at(hidden, -1)]).toEqual(["e", "d"]);
  const none = { currentId: "", recent: ["a"], talked: ["a"], latest: [] };
  expect(wheelAgents([], new Set(), () => false, none)).toEqual([]);
});

test("the pill opens and closes at a pace the eye follows, and the pick lands before it is back in the edge", () => {
  // The owner's test of 10 December 2026: the prototype's pace read as a flash, and it closed before the name was read.
  expect(SPRING_W.stiffness).toBeLessThanOrEqual(260);
  expect(SPRING_H.stiffness).toBeLessThanOrEqual(160);
  expect(CLOSE_BUMP_MS).toBeGreaterThanOrEqual(220);
  expect(CLOSE_AFTER_MS).toBeGreaterThanOrEqual(1400);
  expect(PICK_AFTER_MS).toBeLessThan(CLOSE_BUMP_MS);
  expect(SWITCH_IN_MS).toBeGreaterThanOrEqual(200);
  expect(SWITCH_IN_MS).toBeLessThanOrEqual(400);
});

test("the pill opens a little above the middle, wherever the finger is, and whole between the bar and the composer", () => {
  expect(pillHome(100, 800)).toBeCloseTo(100 + 700 * PILL_AT);
  expect(PILL_AT).toBeLessThan(0.5);
  expect(pillHome(100, 250)).toBe(175);
});

test("a swipe to the left anywhere over the conversation opens the pill; a scroll or a swipe right is someone else's", () => {
  expect(screenSwipeOpens(-SCREEN_OPEN, 0)).toBe(true);
  expect(screenSwipeOpens(-SCREEN_OPEN, SCREEN_OPEN)).toBe(false);
  expect(screenSwipeOpens(-(SCREEN_OPEN - 1), 0)).toBe(false);
  expect(screenSwipeOpens(SCREEN_OPEN, 0)).toBe(false);
  expect(screenSwipeFails(0, 15)).toBe(true);
  expect(screenSwipeFails(11, 0)).toBe(true);
  expect(screenSwipeFails(-10, 4)).toBe(false);
  // Past the touch slop a scroller inside a message (8 to 10 points) takes the touch first.
  expect(SCREEN_OPEN).toBeGreaterThan(10);
});

test("a tap on the edge's handle opens the pill and holds it longer than a let-go does, for the next touch to turn it", () => {
  expect(TAP_HOLD_MS).toBeGreaterThanOrEqual(3 * CLOSE_AFTER_MS);
});

test("a slide along the edge opens the pill before a scroll would start, and before the wheel's first step", () => {
  expect(SLIDE_OPEN).toBeGreaterThan(6);
  expect(SLIDE_OPEN).toBeLessThan(STEP / 2);
});
