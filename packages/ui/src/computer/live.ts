/**
 * Living computers: one shared loop draws every computer portrait on screen
 * from the portrait engine (portrait.js), about 11 times a second. Only
 * visible portraits are drawn; with reduced motion each one is drawn once,
 * still (and again when its kind or state changes).
 */

import { canvasLoop } from "../canvas-loop";
import { COMPUTER_ART, type ComputerState, drawComputer, type PortraitKind } from "./portrait.js";

export interface LiveComputer {
  canvas: HTMLCanvasElement;
  /** Read each frame: what to draw. */
  look: () => { kind: PortraitKind; state: ComputerState };
}

export const {
  add: addLiveComputer,
  draw: drawLiveComputer,
  count: liveComputerCount,
} = canvasLoop<LiveComputer>("portrait", (item, ctx, t, still) => {
  const dark = item.canvas.closest("[data-theme]")?.getAttribute("data-theme") === "dark";
  const { kind, state } = item.look();
  // Align the first drawn column with the left edge.
  ctx.setTransform(1, 0, 0, 1, -COMPUTER_ART[kind][0], 0);
  drawComputer(ctx, kind, state, { dark, t: still ? 0 : t });
});
