/**
 * Living stickers (ADR 0091): one shared loop draws every sticker on screen, about 25 times a second, and only the
 * ones in view (a picker full of them, or a long conversation, costs what is visible). With reduced motion the loop
 * stands still: each sticker is drawn once, at its still frame, and again when what it shows changes.
 */
import { canvasLoop, canvasNow } from "../canvas-loop";
import { drawSticker, STICKER_STILL_T, type StickerLook, type StickerMood } from "./stickers";

export interface LiveSticker {
  canvas: HTMLCanvasElement;
  /**
   * Read at each frame: what to draw, and the canvas's side in CSS pixels. With `end`, it plays once: `seed` is minus
   * the moment it started, and from `end` seconds in it holds that frame.
   */
  spec: () => { look: StickerLook; mood: StickerMood; size: number; seed: number; end?: number };
}

export const stickerNow = canvasNow;
const stickers = canvasLoop<LiveSticker>("sticker", (sticker, ctx, t, still) => {
  const { canvas } = sticker;
  const { look, mood, size, seed, end } = sticker.spec();
  const dpr = Math.min(2, typeof devicePixelRatio === "number" && devicePixelRatio > 0 ? devicePixelRatio : 1);
  const side = Math.max(1, Math.round(size * dpr));
  if (canvas.width !== side || canvas.height !== side) {
    canvas.width = side;
    canvas.height = side;
  }
  ctx.clearRect(0, 0, side, side);
  const at = end === undefined ? t + seed : Math.min(Math.max(0, t + seed), end);
  drawSticker(ctx, look, mood, still ? STICKER_STILL_T : at, side);
});
export const { add: addLiveSticker, count: liveStickerCount } = stickers;
export const drawLiveSticker: (sticker: LiveSticker, t: number) => void = stickers.draw;
