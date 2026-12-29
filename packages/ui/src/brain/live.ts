/**
 * Living engines: one shared loop draws every engine portrait on screen from
 * the portrait engine (portrait.js), about 11 times a second. Only visible
 * portraits are drawn; with reduced motion each one is drawn once, still (and
 * again when what it shows changes).
 */

import { canvasLoop } from "../canvas-loop";
import { type BrainAgentLook, type BrainPortraitKind, type BrainPortraitState, drawBrain } from "./portrait.js";

export interface LiveBrain {
  canvas: HTMLCanvasElement;
  /** Read each frame: what to draw. */
  look: () => { kind: BrainPortraitKind; state: BrainPortraitState; agentLook?: BrainAgentLook };
}

/** The still frame shown with reduced motion (the line half written, the code half typed). */
export const STILL_T = 1.2;

export const {
  add: addLiveBrain,
  draw: drawLiveBrain,
  count: liveBrainCount,
} = canvasLoop<LiveBrain>("portrait", (item, ctx, t, still) => {
  const dark = item.canvas.closest("[data-theme]")?.getAttribute("data-theme") === "dark";
  const { kind, state, agentLook } = item.look();
  drawBrain(ctx, kind, state, { dark, t: still ? STILL_T : t, agentLook });
});
