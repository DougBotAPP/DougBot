import { describe, expect, test } from "bun:test";
import {
  APPROVE,
  approveFrame,
  BYE,
  byeFrame,
  CARRY,
  CHEER,
  carryFrame,
  cheerFrame,
  LOST,
  lookAt,
  lostFrame,
  NAP,
  napFrame,
  PEEK_BOX,
  PLUG,
  peekPose,
  plugFrame,
  READY,
  readyFrame,
  SIDE,
  searchFrame,
  sideFrame,
  THEME_TURN,
  themeFrame,
  WALKER,
  walkerFrame,
} from "../src/motion/doug-scenes";
import { exitLength, LAND_MS, OPENING, openingFrame, PEEK, WALK } from "../src/motion/doug-walk";

const every = (to: number, step = 8) => Array.from({ length: Math.floor(to / step) + 1 }, (_, i) => i * step);

describe("the Doug's scenes (docs/adr/doug-0060-animations.md, addendum 2026-11-30)", () => {
  test("no connection: asleep he breathes in place; woken he hops, but never past the bleed of his tile", () => {
    for (const ms of every(NAP.breathMs * 2)) {
      const f = napFrame(ms, null);
      expect(f.eyes.face).toBe("sleeping");
      expect(Math.abs(f.doug.y - PEEK.y)).toBeLessThanOrEqual(0.0121);
      expect(f.tileOpacity).toBeLessThan(1);
    }
    for (const ms of every(3000)) {
      const f = napFrame(1000 + ms, 1000);
      expect(f.doug.y).toBeGreaterThanOrEqual(PEEK.y - 0.03);
      expect(f.zz).toEqual([]);
    }
    expect(napFrame(1000 + 100, 1000).eyes.face).toBe("surprised");
    expect(napFrame(1000 + 1000, 1000).eyes.face).toBe("happy");
    expect(napFrame(1000 + 900, 1000).tileOpacity).toBe(1);
    expect(napFrame(500, null, true).zz).toEqual([]);
  });

  test("an empty place: his head over the box's bottom edge, a little higher awake, his eyes on the pointer", () => {
    const asleep = peekPose(0);
    const awake = peekPose(1);
    expect(awake.y).toBeLessThan(asleep.y);
    // His top stays inside the box: nothing of him above it.
    expect(awake.y - awake.size * 0.42).toBeGreaterThanOrEqual(0);
    expect(asleep.y).toBeLessThan(PEEK_BOX.height);
    expect(lookAt(1000, -1000)).toEqual({ lookX: 1, lookY: -1 });
    expect(lookAt(0, 0)).toEqual({ lookX: 0, lookY: 0 });
  });

  test("at work in a conversation: the little Doug walks inside his box, there and back", () => {
    let xs = new Set<number>();
    for (const ms of every(WALKER.lapMs)) {
      const f = walkerFrame(ms);
      expect(f.doug.x).toBeGreaterThanOrEqual(WALKER.from);
      expect(f.doug.x).toBeLessThanOrEqual(WALKER.to);
      expect(f.doug.y + f.doug.size * WALK.base).toBeLessThanOrEqual(WALKER.height);
      xs.add(Math.round(f.doug.x));
    }
    expect(xs.size).toBeGreaterThan(20);
    xs = new Set();
    expect(walkerFrame(300).eyes.lookX).toBe(1);
    expect(walkerFrame(WALKER.lapMs * 0.75).eyes.lookX).toBe(-1);
  });

  test("a page not found: he walks in, wonders, walks off, and is gone a while before he comes again", () => {
    expect(lostFrame(2000).doug?.x).toBe(LOST.width / 2);
    expect(lostFrame(3000).ask).toBeGreaterThan(0);
    expect(lostFrame(5000).doug).toBeNull();
    expect(lostFrame(LOST.loop + 2000).doug?.x).toBe(LOST.width / 2);
    expect(lostFrame(9999, true).doug?.x).toBe(LOST.width / 2);
  });

  test("a workspace made: he rises and smiles, the tile turns into the workspace's icon, then it ends", () => {
    expect(readyFrame(READY.rise + 100).eyes.face).toBe("happy");
    expect(readyFrame(READY.turnFrom - 10).theirs).toBe(false);
    expect(readyFrame(READY.turnTo).theirs).toBe(true);
    expect(readyFrame(READY.turnTo).doug).toBeNull();
    expect(readyFrame(READY.confettiFrom + 500).confetti.length).toBe(26);
    expect(readyFrame(READY.length).confetti).toEqual([]);
    expect(readyFrame(0, true).theirs).toBe(true);
  });

  test("a task done: he comes from below the card's edge, smiles, and goes back under it", () => {
    const hidden = (y: number) => y - CHEER.size * 0.42 >= CHEER.height - 1;
    expect(hidden(cheerFrame(0).doug.y)).toBe(true);
    expect(cheerFrame(CHEER.up + 100).eyes.face).toBe("happy");
    expect(hidden(cheerFrame(CHEER.up + 100).doug.y)).toBe(false);
    expect(hidden(cheerFrame(CHEER.length).doug.y)).toBe(true);
    expect(cheerFrame(CHEER.length).done).toBe(true);
  });

  test("signing out: a wink, a hop out green, a walk off, and the tile gone", () => {
    expect(byeFrame(BYE.winkFrom + 100).eyes.face).toBe("wink");
    expect(byeFrame(BYE.jumpFrom + 200).outside).toBe(1);
    const end = byeFrame(BYE.length);
    expect(end.done).toBe(true);
    expect(end.tileOpacity).toBe(0);
    expect(byeFrame(1000, true).done).toBe(true);
  });

  test("a new version: he rises over the card's edge and ends looking down at its button", () => {
    expect(sideFrame(0).doug.y - SIDE.size * 0.42).toBeGreaterThanOrEqual(SIDE.height);
    const looking = sideFrame(2000);
    expect(looking.eyes.lookX).toBe(-1);
    expect(looking.doug.y).toBeLessThan(SIDE.height);
    expect(sideFrame(SIDE.rise + 200).eyes.face).toBe("surprised");
  });
});

describe("the Doug's scenes, second batch (docs/adr/doug-0060-animations.md, addendum 2026-11-30)", () => {
  test("the theme turning: the tile reaches the night (or the day) with his eyes shut halfway, then it ends", () => {
    expect(themeFrame(0, true).night).toBe(0);
    expect(themeFrame(THEME_TURN.length, true).night).toBe(1);
    expect(themeFrame(THEME_TURN.length, false).night).toBe(0);
    const middle = (THEME_TURN.closeFrom + THEME_TURN.closeTo) / 2;
    expect(themeFrame(middle, true).eyes.blink).toBeCloseTo(1, 1);
    expect(themeFrame(THEME_TURN.length, true).done).toBe(true);
    expect(themeFrame(0, true, true).night).toBe(1);
  });

  test("an approval: he peeks over the edge while it waits, smiles when approved, then goes back under it", () => {
    const under = (y: number) => y - APPROVE.size * 0.42 >= APPROVE.height - 1;
    expect(under(approveFrame(0, null, false).doug.y)).toBe(true);
    expect(under(approveFrame(APPROVE.rise + 100, null, false).doug.y)).toBe(false);
    expect(approveFrame(1000 + 200, 1000, true).eyes.face).toBe("happy");
    const gone = approveFrame(1000 + APPROVE.stay + APPROVE.sink, 1000, true);
    expect(under(gone.doug.y)).toBe(true);
    expect(gone.done).toBe(true);
    // Refused: no smile, straight back under.
    expect(approveFrame(1000 + 100, 1000, false).eyes.face).toBe("idle");
    expect(approveFrame(1000 + APPROVE.sink, 1000, false).done).toBe(true);
    // Confetti only for a sensitive action.
    expect(approveFrame(1000 + 300, 1000, true, false).confetti).toEqual([]);
    expect(approveFrame(1000 + 300, 1000, true, true).confetti.length).toBe(16);
  });

  test("an app connected: the cable draws to the tile, then it's plugged and he smiles", () => {
    expect(plugFrame(0).cable).toBe(0);
    expect(plugFrame(PLUG.drawTo).cable).toBe(1);
    expect(plugFrame(PLUG.drawTo + 200).plugged).toBe(true);
    expect(plugFrame(PLUG.drawTo + 200).eyes.face).toBe("happy");
    expect(plugFrame(PLUG.happyTo + 10).eyes.face).toBe("idle");
  });

  test("an agent made: carried in over his head, set in its place, then he walks off and it ends", () => {
    const carried = carryFrame(CARRY.walkTo - 100);
    expect(carried.avatar.set).toBe(0);
    expect(carried.avatar.y).toBeLessThan(carried.doug.y);
    expect(carryFrame(CARRY.setTo).avatar.set).toBe(1);
    expect(carryFrame(CARRY.setTo + 100).eyes.face).toBe("happy");
    expect(carryFrame(CARRY.length).done).toBe(true);
  });

  test("a search with no result: his lens is on the side he looks at, and he shrugs", () => {
    const left = searchFrame(800);
    expect(left.eyes.lookX).toBe(-1);
    expect(left.lens.x).toBeLessThan(left.doug.x);
    const right = searchFrame(1400);
    expect(right.lens.x).toBeGreaterThan(right.doug.x);
    expect(searchFrame(2300).eyes.face).toBe("surprised");
  });
});

describe("the opening lands on the sidebar's logo", () => {
  test("ready with a logo to land on: the whole moves onto it and shrinks to its size, whole, while the stage thins", () => {
    const land = { x: -6, y: -4, scale: 0.27 };
    const ready = OPENING.waitFrom + 100;
    const end = openingFrame(ready + LAND_MS, ready, false, false, land);
    expect(end.done).toBe(true);
    expect(end.landX).toBeCloseTo(land.x, 5);
    expect(end.landY).toBeCloseTo(land.y, 5);
    expect(end.shrink).toBeCloseTo(land.scale, 5);
    expect(end.tileOpacity).toBe(1);
    expect(end.stage).toBeCloseTo(0, 5);
    expect(exitLength(openingFrame(ready, null, false), true)).toBe(LAND_MS);
  });
});
