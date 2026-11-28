import type { Expression } from "@dougbot/ui/agent/engine";
import type { DougFaceName } from "@dougbot/ui/motion/doug-face";

/**
 * The Doug's stage (docs/adr/doug-0060-animations.md, addendum 2026-11-28): one lime block with his eyes that the
 * screens before the app share. A screen never draws its own top: it asks the stage for a shape (all of the screen,
 * a header down to a point, or out of the way of the camera), a face and maybe a caption, and the block moves from
 * wherever it was to there on one curve. Pure pieces here, no React Native.
 */

/** The block's bottom corners. */
export const STAGE_RADIUS = 40;
/** Every change of shape: one length, one curve. */
export const STAGE_MOVE_MS = 560;
/** The curve of a change of shape (ease in and out: it starts and lands softly). */
export const STAGE_EASE_IN_OUT = [0.77, 0, 0.175, 1] as const;
/** The curve of what comes in (the captions, the veil). */
export const STAGE_EASE_OUT = [0.23, 1, 0.32, 1] as const;
/** The eyes' box at full size (cover): two pills as tall as a third of the block's middle. */
export const EYES_WIDTH = 220;
export const EYES_HEIGHT = 170;
/** The block grows no taller than this share of the screen as a header: the answer keeps its room. */
export const HEADER_MAX_SHARE = 0.56;
/** Its smallest header: the status bar and this much under it (a form with the keyboard up). */
export const HEADER_MIN = 116;

const FULL_EYES_SHARE = 0.65;
const MIN_EYES_SCALE = 0.3;
const EYES_FADE_SPAN = 80;

/** All of the screen; a header whose bottom edge is at `bottom`; out of the camera's way (gone, the eyes too). */
export type StageShape = { kind: "cover" } | { kind: "header"; bottom: number } | { kind: "clear" };

/** The faces the stage makes, a little more than the eyes' own: `frame` opens them wide over the camera. */
export type StageMood = DougFaceName | "frame" | "down";

export interface StageCaption {
  /** A cover's title, under the eyes. Without one the text is a status line at the bottom. */
  title?: string;
  text: string;
}

export interface StageRequest {
  shape: StageShape;
  mood: StageMood;
  caption?: StageCaption;
}

/** Who wins when several screens ask at once: the launch over a loader over a screen, the latest among equals. */
export const STAGE_PRIORITY = { screen: 1, loader: 2, splash: 3 } as const;

/** Where the block's bottom edge goes for a shape (a cover goes past the screen so its corners never show). */
export function stageEdge(shape: StageShape | null, height: number): number {
  if (!shape) return 0;
  if (shape.kind === "header") return shape.bottom;
  return height + STAGE_RADIUS;
}

/**
 * A header's bottom edge: the block takes the room the answer leaves (the answer at the screen's bottom, as the lab's
 * sign-in), never taller than `HEADER_MAX_SHARE` of the screen, never shorter than the status bar and `HEADER_MIN`.
 */
export function headerBottom({
  viewport,
  content,
  top,
  min = HEADER_MIN,
}: {
  viewport: number;
  content: number;
  top: number;
  min?: number;
}): number {
  const least = top + min;
  const most = Math.max(least, Math.round(viewport * HEADER_MAX_SHARE));
  return Math.round(Math.min(most, Math.max(least, viewport - content)));
}

/**
 * The eyes for a block whose edge is at `edge`: centered in what shows of it (a little low under the status bar),
 * full size from two thirds of the screen down to a third of that, faded out while the block is only the status bar.
 */
export function eyesFrame(edge: number, height: number, top: number) {
  "worklet";
  const visible = Math.min(Math.max(edge, 0), height);
  return {
    opacity: Math.min(Math.max((visible - top) / EYES_FADE_SPAN, 0), 1),
    center: Math.max(visible / 2, top + (visible - top) * 0.45),
    scale: Math.min(Math.max(visible / (FULL_EYES_SHARE * height), MIN_EYES_SCALE), 1),
  };
}

/** The screens' agent faces (`AuthScaffold`'s `expression` and `agentMode`) as the stage's. */
export function stageMood(expression: Expression | undefined, mode: string | undefined): StageMood {
  if (expression === "closed") return "sleeping";
  if (expression === "happy" || expression === "heart" || expression === "star") return "happy";
  if (expression === "wink") return "wink";
  if (expression === "cross" || expression === "dizzy" || expression === "angry" || expression === "surprised")
    return "surprised";
  if (mode === "run" || mode === "think") return "thinking";
  if (mode === "sleep" || mode === "rest") return "sleeping";
  return "idle";
}

/** The eyes' own face for a stage mood (`frame` and `down` are the resting pill, opened wide or looking down). */
export function moodFace(mood: StageMood): DougFaceName {
  return mood === "frame" || mood === "down" ? "idle" : mood;
}

function sameShape(a: StageShape, b: StageShape): boolean {
  return a.kind === b.kind && (a.kind !== "header" || b.kind !== "header" || a.bottom === b.bottom);
}

export function sameRequest(a: StageRequest, b: StageRequest): boolean {
  return (
    sameShape(a.shape, b.shape) &&
    a.mood === b.mood &&
    a.caption?.title === b.caption?.title &&
    a.caption?.text === b.caption?.text &&
    Boolean(a.caption) === Boolean(b.caption)
  );
}

export interface ActiveStageRequest {
  id: string;
  request: StageRequest;
}

export interface StageStore {
  set: (id: string, priority: number, request: StageRequest) => void;
  remove: (id: string) => void;
  subscribe: (listener: () => void) => () => void;
  active: () => ActiveStageRequest | null;
}

/** A moment with nobody asking (one screen leaving as the next arrives) keeps the last shape instead of a flash. */
const LINGER_MS = 220;

/**
 * Who the stage listens to: the highest priority, the latest among equals (the screen pushed last). With nobody left
 * it keeps the last request for a moment, then lets go.
 */
export function createStageStore(): StageStore {
  const entries = new Map<string, { priority: number; order: number; value: ActiveStageRequest }>();
  const listeners = new Set<() => void>();
  let order = 0;
  let active: ActiveStageRequest | null = null;
  let linger: ReturnType<typeof setTimeout> | null = null;

  const publish = (next: ActiveStageRequest | null) => {
    if (next === active) return;
    active = next;
    for (const listener of listeners) listener();
  };
  const update = () => {
    let best: { priority: number; order: number; value: ActiveStageRequest } | null = null;
    for (const entry of entries.values()) {
      if (!best || entry.priority > best.priority || (entry.priority === best.priority && entry.order > best.order))
        best = entry;
    }
    if (best) {
      if (linger) clearTimeout(linger);
      linger = null;
      publish(best.value);
      return;
    }
    if (!active || linger) return;
    linger = setTimeout(() => {
      linger = null;
      if (entries.size === 0) publish(null);
    }, LINGER_MS);
  };

  return {
    set(id, priority, request) {
      const current = entries.get(id);
      if (current && current.priority === priority && sameRequest(current.value.request, request)) return;
      entries.set(id, { priority, order: current?.order ?? ++order, value: { id, request } });
      update();
    },
    remove(id) {
      if (entries.delete(id)) update();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    active: () => active,
  };
}
