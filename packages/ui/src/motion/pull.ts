/**
 * Pull to refresh with the Doug (docs/adr/doug-0060-animations.md): where he is and what face he makes for how far the
 * list is pulled and whether it is reloading. Pure, worklet-marked: the phone runs it on the UI thread from the
 * scroll's offset, the tests and the preview scripts call it directly.
 *
 * As the list is pulled he rises from behind its top edge in step with the finger, eyes opening wider; past the
 * threshold he is all the way up, surprised. Reloading, he looks left and right and bobs. Done, he smiles for a moment
 * and slides back down behind the edge. With reduced motion he only fades: in with the pull, out when done.
 */
import { type DougFaceName, thinkingLook } from "./doug-face";

/** How far a pull goes before he is all the way up (points); iOS's own threshold is about here. */
export const PULL_ARM = 72;
/** The gap a reload holds open (the refresh control's height). */
export const PULL_HOLD = 60;
/** His head's side in the gap. */
export const PULL_HEAD = 40;
/** How long he smiles once it reloaded, before the list closes over him. */
export const PULL_DONE_MS = 480;
/** The loop while it reloads: one look left and right. */
export const PULL_LOOP_MS = 1100;

export type PullPhase = "rest" | "pulling" | "armed" | "refreshing" | "done";

/**
 * The phase from what the screen knows: the pull's depth (points past the top, 0 at rest), whether it reloads, and
 * how long ago it finished (null when it hasn't just finished).
 */
export function pullPhase(depth: number, refreshing: boolean, doneAgo: number | null): PullPhase {
  "worklet";
  if (refreshing) return "refreshing";
  if (doneAgo !== null && doneAgo < PULL_DONE_MS) return "done";
  if (depth <= 0.5) return "rest";
  return depth >= PULL_ARM ? "armed" : "pulling";
}

/** How far up he is for a pull (0 hidden, 1 all the way): eased so the first points of pull already show him. */
export function pullRise(depth: number): number {
  "worklet";
  const p = depth <= 0 ? 0 : depth >= PULL_ARM ? 1 : depth / PULL_ARM;
  return 1 - (1 - p) * (1 - p);
}

export interface PullPose {
  /** 0 behind the edge, 1 all the way up. */
  rise: number;
  opacity: number;
  face: DougFaceName;
  lookX: number;
  lookY: number;
  /** How wide his eyes are (1 at rest). */
  open: number;
  /** Points up or down on top of the rise (the reload's bob). */
  bob: number;
}

/**
 * His pose at a moment: `ms` is the time in the phase (the reload's loop, the smile's moment). Reduced motion keeps
 * him still and only fades.
 */
export function pullPose(phase: PullPhase, depth: number, ms: number, reduced: boolean): PullPose {
  "worklet";
  if (phase === "rest") return { rise: 0, opacity: 0, face: "idle", lookX: 0, lookY: 0, open: 1, bob: 0 };
  if (reduced) {
    const shown = phase === "pulling" ? pullRise(depth) : phase === "done" ? 1 - ms / PULL_DONE_MS : 1;
    return {
      rise: 1,
      opacity: shown < 0 ? 0 : shown,
      face: phase === "done" ? "happy" : "idle",
      lookX: 0,
      lookY: 0,
      open: 1,
      bob: 0,
    };
  }
  if (phase === "pulling" || phase === "armed") {
    const rise = pullRise(depth);
    // The eyes open wider over the last third of the pull, and look up to where he is going.
    const near = rise < 0.66 ? 0 : (rise - 0.66) / 0.34;
    return {
      rise,
      opacity: 1,
      face: phase === "armed" ? "surprised" : "idle",
      lookX: 0,
      lookY: -0.6 * rise,
      open: 1 + 0.18 * near,
      bob: 0,
    };
  }
  if (phase === "refreshing") {
    const a = (ms / PULL_LOOP_MS) * 2 * Math.PI;
    const look = thinkingLook(ms);
    return {
      rise: 1,
      opacity: 1,
      face: "idle",
      lookX: Math.sin(a),
      lookY: look.lookY * 0.4,
      open: 1,
      bob: 1.6 * Math.sin(a * 2),
    };
  }
  // Done: a smile, then down behind the edge over the last 40% of the moment.
  const k = ms / PULL_DONE_MS;
  const down = k < 0.6 ? 0 : (k - 0.6) / 0.4;
  return { rise: 1 - down * down, opacity: 1, face: "happy", lookX: 0, lookY: 0, open: 1, bob: 0 };
}

/**
 * Whether the screen keeps the list open after its reload ended (so the smile is seen): the reload itself, or the
 * smile's moment after it. Off where he isn't drawn (Android keeps the system's wheel).
 */
export function holdsOpen(refreshing: boolean, doneAgo: number | null, withDoug: boolean): boolean {
  if (refreshing) return true;
  return withDoug && doneAgo !== null && doneAgo < PULL_DONE_MS;
}

/** The hop when the pull catches (the reload starts): up and back over 260 ms, as a share of a few points. */
export const HOP_MS = 260;
export function hop(ms: number): number {
  "worklet";
  if (ms < 0 || ms > HOP_MS) return 0;
  return Math.sin((ms / HOP_MS) * Math.PI);
}
