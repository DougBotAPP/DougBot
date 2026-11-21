/**
 * Opening the app with the logo (docs/adr/doug-0060-animations.md): one timeline, a pure function of the time, that the
 * phone runs on the UI thread every frame, the web plays once, and the tests and preview scripts sample.
 *
 * It starts exactly on the native launch image (the official logo, the Doug peeking from the green tile's corner). He
 * ducks a little, pops back up to peek with his eyes wide, blinks, and settles. As soon as the app is ready — at any
 * moment, the intro is never waited for — the tile flies into the header's small logo while the stage under it fades
 * into the home, his eyes smiling on the way: one shared element from the launch to the screen. A launch that is ready
 * at once is only the flight (≈380 ms); a slow one keeps him idling, blinking, until it is.
 */
import { clamp01, type DougFaceName, idleBlink } from "./doug-face";

export const LAUNCH_MOTION = {
  /** The duck before the pop (ms). */
  duck: 110,
  /** The pop up to peek, overshooting a little and settling by `intro`. */
  intro: 520,
  /** The blink after the pop. */
  blinkAt: 300,
  blinkMs: 130,
  /** The flight into the header and the stage fading under it. */
  exit: 380,
  /** The stage starts thinning this far into the flight. */
  fadeFrom: 110,
  /** The longest the whole animation plays when the app is ready by the end of the intro. */
  longest: 900,
  /** Reduced motion: no movement, the splash fades out this fast once ready. */
  reducedExit: 220,
} as const;

/** Where the tile is at the start (the native image's tile, centered) and where it lands (the header's logo). */
export interface TileBox {
  x: number;
  y: number;
  size: number;
}

export interface LaunchFrame {
  /** The tile's box on screen, as translate and scale from `from` (scale about the tile's top left). */
  x: number;
  y: number;
  scale: number;
  tileOpacity: number;
  /** The stage behind it (1 opaque, 0 the app showing). */
  stage: number;
  /** His head inside the tile: down (+) or up (−), as a share of the tile. */
  head: number;
  face: DougFaceName;
  blink: number;
  open: number;
  lookY: number;
  /** The name under the tile. */
  name: number;
  /** The whole thing is over: the splash can go. */
  done: boolean;
}

const easeIn = (t: number) => {
  "worklet";
  return t * t * t;
};
const easeOutBack = (t: number) => {
  "worklet";
  const c1 = 1.9;
  const c3 = c1 + 1;
  return 1 + c3 * (t - 1) ** 3 + c1 * (t - 1) ** 2;
};
/** The strong in-out of on-screen moves (the motion tokens' `ios`-like curve). */
const easeInOut = (t: number) => {
  "worklet";
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
};
const easeOut = (t: number) => {
  "worklet";
  return 1 - (1 - t) ** 3;
};

/** His head in the tile during the intro (share of the tile; + is down). */
export function introHead(ms: number): number {
  "worklet";
  const { duck, intro } = LAUNCH_MOTION;
  if (ms <= 0) return 0;
  if (ms < duck) return 0.09 * easeIn(ms / duck);
  if (ms < intro) return 0.09 * (1 - easeOutBack((ms - duck) / (intro - duck)));
  return 0;
}

/**
 * The frame at `ms` after the splash's first frame. `exitAt` is when the app was ready (null while it isn't);
 * `to` the header's logo, or null where the app opens without it (the sign-in): then the tile lifts and fades.
 */
export function launchFrame(
  ms: number,
  exitAt: number | null,
  from: TileBox,
  to: TileBox | null,
  reduced: boolean,
  seed = 1,
): LaunchFrame {
  "worklet";
  const M = LAUNCH_MOTION;
  if (reduced) {
    const out = exitAt === null ? 0 : clamp01((ms - exitAt) / M.reducedExit);
    return {
      x: from.x,
      y: from.y,
      scale: 1,
      tileOpacity: 1 - out,
      stage: 1 - out,
      head: 0,
      face: "idle",
      blink: 0,
      open: 1,
      lookY: 0,
      name: 1 - out,
      done: exitAt !== null && ms >= exitAt + M.reducedExit,
    };
  }
  const head = introHead(ms);
  // Eyes: wide as he pops up, one blink, then his own blinks while he waits.
  const pop = ms > M.duck && ms < M.intro ? Math.sin(((ms - M.duck) / (M.intro - M.duck)) * Math.PI) : 0;
  const blinkIn = ms - M.blinkAt;
  let blink = blinkIn > 0 && blinkIn < M.blinkMs ? Math.sin((blinkIn / M.blinkMs) * Math.PI) : 0;
  if (ms > M.intro) blink = idleBlink(ms - M.intro + 1800, seed);
  const name = clamp01((ms - 260) / 300);
  if (exitAt === null || ms < exitAt) {
    return {
      x: from.x,
      y: from.y,
      scale: 1,
      tileOpacity: 1,
      stage: 1,
      head,
      face: "idle",
      blink,
      open: 1 + 0.14 * pop,
      lookY: -0.4 * pop,
      name,
      done: false,
    };
  }
  const k = clamp01((ms - exitAt) / M.exit);
  const e = easeInOut(k);
  const fade = clamp01((ms - exitAt - M.fadeFrom) / (M.exit - M.fadeFrom));
  const target = to ?? { x: from.x + from.size * 0.15, y: from.y - 96, size: from.size * 0.7 };
  // He smiles on the way (the face changes behind a squash over the first 160 ms, `faceSwap`).
  const swapK = clamp01((ms - exitAt) / 160);
  const swapBlink = swapK < 0.5 ? swapK * 2 : 2 - swapK * 2;
  return {
    x: from.x + (target.x - from.x) * e,
    y: from.y + (target.y - from.y) * e,
    scale: 1 + (target.size / from.size - 1) * e,
    // Into the header the tile stays (it lands on the logo there); without one it fades as it lifts.
    tileOpacity: to ? 1 - (k > 0.96 ? (k - 0.96) / 0.04 : 0) : 1 - easeOut(k),
    stage: 1 - easeOut(fade),
    head: head * (1 - k),
    face: swapK < 0.5 ? "idle" : "happy",
    blink: Math.max(blink * (1 - k), swapBlink),
    open: 1,
    lookY: 0,
    name: name * (1 - clamp01(k * 3)),
    done: k >= 1,
  };
}

/** How long the splash plays for an app ready at `readyAt` (ms after its first frame). */
export function launchLength(readyAt: number, reduced: boolean): number {
  return readyAt + (reduced ? LAUNCH_MOTION.reducedExit : LAUNCH_MOTION.exit);
}
