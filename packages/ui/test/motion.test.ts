import { describe, expect, test } from "bun:test";
import {
  artTransform,
  DOUG_FACES,
  EYES_AT_REST,
  eyePathD,
  eyeShape,
  eyeStroke,
  faceSwap,
  idleBlink,
  SHUT,
} from "../src/motion/doug-face";
import { introHead, LAUNCH_MOTION, launchFrame, launchLength, type TileBox } from "../src/motion/launch";
import {
  CHECK_DRAW_MS,
  CONFETTI_COLORS,
  CONFETTI_MS,
  checkDrawn,
  confettiPiece,
  importantApproval,
  messageEnters,
  sendArrow,
  tabPillX,
  toastNod,
} from "../src/motion/micro";
import { holdsOpen, hop, PULL_ARM, PULL_DONE_MS, pullPhase, pullPose, pullRise } from "../src/motion/pull";

describe("the Doug's eyes", () => {
  test("at rest they are the drawer's pills: 11 wide, 20.8 tall, leaning 5°", () => {
    for (const i of [0, 1]) {
      const s = eyeStroke(eyeShape("idle", i), EYES_AT_REST);
      const length = Math.hypot(s.x1 - s.x0, s.y1 - s.y0);
      expect(s.width).toBe(11);
      expect(length + s.width).toBeCloseTo(20.8, 5);
      // Leaning left at the top (rotate(-5)): the top end sits left of the bottom one.
      expect(s.x0).toBeLessThan(s.x1);
      expect(s.squash).toBe(1);
    }
    expect(eyeShape("idle", 0).x).toBe(46.6);
    expect(eyeShape("idle", 1).x).toBe(73.2);
  });

  test("every face draws two eyes as one stroked curve each", () => {
    for (const face of DOUG_FACES) {
      for (const i of [0, 1]) {
        const d = eyePathD(eyeStroke(eyeShape(face, i), EYES_AT_REST));
        expect(d).toMatch(/^M[-\d.]+ [-\d.]+Q[-\d.]+ [-\d.]+ [-\d.]+ [-\d.]+$/);
      }
    }
  });

  test("happy smiles (a bent thin stroke), sleeping is flat, surprised is wider", () => {
    const happy = eyeShape("happy", 0);
    expect(happy.by).toBeLessThan(0);
    expect(happy.width).toBeLessThan(6);
    const sleeping = eyeShape("sleeping", 0);
    expect(sleeping.hy).toBe(0);
    expect(eyeShape("surprised", 0).width).toBeGreaterThan(eyeShape("idle", 0).width);
    // The wink: one pill, one smile.
    expect(eyeShape("wink", 0).by).toBe(0);
    expect(eyeShape("wink", 1).by).toBeLessThan(0);
  });

  test("a look moves open eyes, never closed ones", () => {
    const open = eyeStroke(eyeShape("idle", 0), { ...EYES_AT_REST, lookX: 1 });
    expect(open.mx).toBeCloseTo(46.6 + 4.4, 5);
    const closed = eyeStroke(eyeShape("sleeping", 0), { ...EYES_AT_REST, lookX: 1 });
    expect(closed.mx).toBeCloseTo(46.6, 5);
  });

  test("a blink squashes to a line, never to nothing", () => {
    expect(eyeStroke(eyeShape("idle", 0), { ...EYES_AT_REST, blink: 1 }).squash).toBeCloseTo(SHUT, 5);
    expect(eyeStroke(eyeShape("idle", 0), { ...EYES_AT_REST, blink: 4 }).squash).toBeCloseTo(SHUT, 5);
  });

  test("a face changes behind a squash: closing, then the new shape opening", () => {
    expect(faceSwap(0)).toEqual({ blink: 0, swapped: false });
    expect(faceSwap(0.25).swapped).toBe(false);
    expect(faceSwap(0.5)).toEqual({ blink: 1, swapped: true });
    expect(faceSwap(1)).toEqual({ blink: 0, swapped: true });
  });

  test("he blinks on his own every few seconds, and two faces don't blink together", () => {
    const blinks = (seed: number) => {
      const at: number[] = [];
      for (let ms = 0; ms < 30_000; ms += 10) if (idleBlink(ms, seed) > 0.9) at.push(ms);
      return at;
    };
    const a = blinks(1);
    const b = blinks(2);
    expect(a.length).toBeGreaterThan(4);
    expect(a.length).toBeLessThan(40);
    expect(a.filter((ms) => b.includes(ms)).length).toBeLessThan(a.length / 2);
  });

  test("the logo's eyes sit in the peeking head (the icon's PEEK)", () => {
    expect(artTransform("logo")).toBe(
      "translate(655.36 696.32) rotate(-18) scale(11.093333333333334) translate(-60 -60) translate(-10.8 -12.57) scale(1.18)",
    );
    expect(artTransform("head")).toContain("rotate(0)");
  });
});

describe("pull to refresh", () => {
  test("phases: rest, pulling, armed past the threshold, refreshing, done for a moment", () => {
    expect(pullPhase(0, false, null)).toBe("rest");
    expect(pullPhase(20, false, null)).toBe("pulling");
    expect(pullPhase(PULL_ARM - 1, false, null)).toBe("pulling");
    expect(pullPhase(PULL_ARM, false, null)).toBe("armed");
    expect(pullPhase(PULL_ARM + 40, true, null)).toBe("refreshing");
    expect(pullPhase(0, true, null)).toBe("refreshing");
    expect(pullPhase(60, false, 10)).toBe("done");
    expect(pullPhase(0, false, PULL_DONE_MS + 1)).toBe("rest");
  });

  test("he rises with the pull, all the way up at the threshold, never past it", () => {
    expect(pullRise(0)).toBe(0);
    expect(pullRise(PULL_ARM / 2)).toBeGreaterThan(0.5);
    expect(pullRise(PULL_ARM)).toBe(1);
    expect(pullRise(PULL_ARM * 3)).toBe(1);
    let last = -1;
    for (let d = 0; d <= PULL_ARM; d += 2) {
      expect(pullRise(d)).toBeGreaterThanOrEqual(last);
      last = pullRise(d);
    }
  });

  test("his eyes open wider near the threshold and he is surprised past it", () => {
    expect(pullPose("pulling", 10, 0, false).open).toBe(1);
    expect(pullPose("pulling", PULL_ARM - 2, 0, false).open).toBeGreaterThan(1.1);
    expect(pullPose("armed", PULL_ARM, 0, false).face).toBe("surprised");
  });

  test("reloading he looks left and right; done he smiles and slides away", () => {
    const looks = [0, 275, 550, 825].map((ms) => pullPose("refreshing", 60, ms, false).lookX);
    expect(Math.max(...looks)).toBeGreaterThan(0.9);
    expect(Math.min(...looks)).toBeLessThan(-0.9);
    expect(pullPose("done", 60, 0, false)).toMatchObject({ face: "happy", rise: 1 });
    expect(pullPose("done", 60, PULL_DONE_MS, false).rise).toBeCloseTo(0, 5);
  });

  test("reduced motion: no rise, no loop, only a fade in and out", () => {
    const pulling = pullPose("pulling", PULL_ARM / 2, 0, true);
    expect(pulling.rise).toBe(1);
    expect(pulling.opacity).toBeGreaterThan(0);
    expect(pulling.opacity).toBeLessThan(1);
    const loop = [0, 300, 600].map((ms) => pullPose("refreshing", 60, ms, true));
    for (const p of loop) expect(p).toMatchObject({ lookX: 0, bob: 0, opacity: 1 });
    expect(pullPose("done", 60, PULL_DONE_MS, true).opacity).toBeCloseTo(0, 5);
    expect(pullPose("rest", 0, 0, true).opacity).toBe(0);
  });

  test("the list stays open for his smile only where he is drawn", () => {
    expect(holdsOpen(true, null, false)).toBe(true);
    expect(holdsOpen(false, 100, true)).toBe(true);
    expect(holdsOpen(false, 100, false)).toBe(false);
    expect(holdsOpen(false, PULL_DONE_MS + 1, true)).toBe(false);
    expect(holdsOpen(false, null, true)).toBe(false);
  });

  test("the hop goes up and back once", () => {
    expect(hop(-1)).toBe(0);
    expect(hop(130)).toBeCloseTo(1, 5);
    expect(hop(400)).toBe(0);
  });
});

describe("the launch", () => {
  const from: TileBox = { x: 148, y: 380, size: 93.75 };
  const to: TileBox = { x: 16, y: 69, size: 28 };

  test("the first frame is the native image: the tile centered, his head in place, eyes open", () => {
    const f = launchFrame(0, null, from, to, false);
    expect(f).toMatchObject({ x: from.x, y: from.y, scale: 1, tileOpacity: 1, stage: 1, head: 0, blink: 0, open: 1 });
    expect(f.face).toBe("idle");
    expect(f.done).toBe(false);
  });

  test("he ducks, pops up past his place and settles by the intro's end", () => {
    expect(introHead(LAUNCH_MOTION.duck - 1)).toBeGreaterThan(0.05);
    const pop = Math.min(...Array.from({ length: 40 }, (_, i) => introHead(LAUNCH_MOTION.duck + i * 10)));
    expect(pop).toBeLessThan(0);
    expect(introHead(LAUNCH_MOTION.intro)).toBe(0);
    expect(launchFrame(LAUNCH_MOTION.blinkAt + LAUNCH_MOTION.blinkMs / 2, null, from, to, false).blink).toBeCloseTo(
      1,
      1,
    );
  });

  test("ready by the intro's end, the whole thing plays in 0.9 s and lands on the header's logo", () => {
    const exitAt = LAUNCH_MOTION.intro;
    expect(launchLength(exitAt, false)).toBe(LAUNCH_MOTION.longest);
    const end = launchFrame(exitAt + LAUNCH_MOTION.exit, exitAt, from, to, false);
    expect(end.done).toBe(true);
    expect(end.x).toBeCloseTo(to.x, 5);
    expect(end.y).toBeCloseTo(to.y, 5);
    expect(end.scale * from.size).toBeCloseTo(to.size, 5);
    expect(end.stage).toBeCloseTo(0, 5);
    expect(end.face).toBe("happy");
  });

  test("never waits for the intro: ready at once, only the flight plays", () => {
    expect(launchLength(0, false)).toBe(LAUNCH_MOTION.exit);
    const mid = launchFrame(LAUNCH_MOTION.exit / 2, 0, from, to, false);
    expect(mid.x).toBeLessThan(from.x);
    expect(mid.done).toBe(false);
    expect(launchFrame(LAUNCH_MOTION.exit, 0, from, to, false).done).toBe(true);
  });

  test("not ready, he waits in place, the stage up", () => {
    const f = launchFrame(5000, null, from, to, false);
    expect(f).toMatchObject({ x: from.x, y: from.y, scale: 1, stage: 1, done: false });
  });

  test("with no header to land in, the tile lifts and fades", () => {
    const end = launchFrame(LAUNCH_MOTION.exit, 0, from, null, false);
    expect(end.y).toBeLessThan(from.y);
    expect(end.tileOpacity).toBeCloseTo(0, 5);
  });

  test("reduced motion: nothing moves, a short fade once ready", () => {
    for (const ms of [0, 100, 300, 600]) {
      const f = launchFrame(ms, null, from, to, true);
      expect(f).toMatchObject({ x: from.x, y: from.y, scale: 1, head: 0, blink: 0, stage: 1 });
    }
    const half = launchFrame(LAUNCH_MOTION.reducedExit / 2, 0, from, to, true);
    expect(half.stage).toBeCloseTo(0.5, 5);
    expect(half.x).toBe(from.x);
    expect(launchFrame(LAUNCH_MOTION.reducedExit, 0, from, to, true).done).toBe(true);
    expect(launchLength(0, true)).toBe(LAUNCH_MOTION.reducedExit);
  });
});

describe("small motions", () => {
  test("the tab pill stands on the chosen tab, clamped to the bar", () => {
    expect(tabPillX(0, 5, 340)).toBe(0);
    expect(tabPillX(2, 5, 340)).toBe(136);
    expect(tabPillX(9, 5, 340)).toBe(272);
    expect(tabPillX(-1, 5, 340)).toBe(0);
    expect(tabPillX(0, 0, 340)).toBe(0);
  });

  test("only messages that arrive rise in, and none with reduced motion", () => {
    expect(messageEnters(2000, 1000, false)).toBe(true);
    expect(messageEnters(500, 1000, false)).toBe(false);
    expect(messageEnters(2000, 1000, true)).toBe(false);
  });

  test("the send arrow flies up and out, then comes back", () => {
    expect(sendArrow(0)).toEqual({ y: 0, opacity: 1 });
    const out = sendArrow(0.4);
    expect(out.y).toBeLessThan(0);
    expect(out.opacity).toBeLessThan(1);
    expect(sendArrow(1)).toEqual({ y: 0, opacity: 1 });
  });

  test("the approve check draws itself; the confetti is lime, falls and fades", () => {
    expect(checkDrawn(0)).toBe(0);
    expect(checkDrawn(CHECK_DRAW_MS / 2)).toBeGreaterThan(0.5);
    expect(checkDrawn(CHECK_DRAW_MS)).toBe(1);
    for (const c of CONFETTI_COLORS) expect(c).toMatch(/^#(9CFA05|C5FF52|E2FF98)$/);
    const start = confettiPiece(3, 0);
    expect(Math.abs(start.x) + Math.abs(start.y)).toBe(0);
    expect(start.opacity).toBe(1);
    expect(confettiPiece(3, CONFETTI_MS).opacity).toBe(0);
  });

  test("only the sensitive approvals earn the confetti", () => {
    expect(importantApproval("github_merge_pull_request")).toBe(true);
    expect(importantApproval("deploy_production")).toBe(true);
    expect(importantApproval("slack_post_message")).toBe(false);
    expect(importantApproval(null)).toBe(false);
  });

  test("the toast's nod dips once and rests", () => {
    expect(toastNod(0)).toBe(0);
    expect(Math.abs(toastNod(105))).toBeGreaterThan(1);
    expect(toastNod(500)).toBe(0);
  });
});

describe("the web face's art", () => {
  test("is the drawers' drawing as scripts/doug-face-art.ts writes it", async () => {
    const { dougFaceArt } = await import("../scripts/doug-face-art-source");
    const file = await Bun.file(new URL("../src/motion/doug-face-art.gen.ts", import.meta.url).pathname).text();
    expect(file).toBe(dougFaceArt());
  });
});
