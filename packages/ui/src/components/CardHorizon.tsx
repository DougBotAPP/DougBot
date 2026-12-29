import { type RefObject, useEffect, useRef } from "react";
import { PIXEL_ART } from "../brand/doug";
import { HORIZON_CELL as CELL, horizonCrest, horizonHeight, horizonTones, HORIZON_WAVE as WAVE } from "../sky/horizon";
import { bayerAt, parseColor } from "../sky/math";
import { onThemeChange } from "../theme";
import type { AgentColor } from "./AgentLook";

export { horizonCrest, horizonHeight, horizonTones } from "../sky/horizon";

const HEX_CACHE_MAX = 64;
const hexCache = new Map<string, string>();
let probeCtx: CanvasRenderingContext2D | null | undefined;
let probeDoc: Document | null = null;

/** A CSS color as "#rrggbb" (color-mix and color() too), read back from one reused painted pixel; translucent → fallback. */
function hexOf(css: string, fallback: string): string {
  if (!css) return fallback;
  const key = `${css}\0${fallback}`;
  const hit = hexCache.get(key);
  if (hit !== undefined) return hit;
  if (probeCtx === undefined || probeDoc !== document) {
    probeDoc = document;
    const c = document.createElement("canvas");
    c.width = 1;
    c.height = 1;
    probeCtx = c.getContext("2d", { willReadFrequently: true });
  }
  if (!probeCtx) return fallback;
  probeCtx.clearRect(0, 0, 1, 1);
  probeCtx.fillStyle = css;
  probeCtx.fillRect(0, 0, 1, 1);
  const [r = 0, gr = 0, b = 0, a = 0] = probeCtx.getImageData(0, 0, 1, 1).data;
  const out = a < 255 ? fallback : `#${((1 << 24) | (r << 16) | (gr << 8) | b).toString(16).slice(1)}`;
  if (hexCache.size >= HEX_CACHE_MAX) {
    const oldest = hexCache.keys().next().value;
    if (oldest !== undefined) hexCache.delete(oldest);
  }
  hexCache.set(key, out);
  return out;
}

/** Proxy-safe check before touching `createImageData` / `putImageData` on a 2D context. */
function canUseImageData(ctx: CanvasRenderingContext2D): boolean {
  if (typeof CanvasRenderingContext2D === "function" && ctx instanceof CanvasRenderingContext2D) return true;
  if (typeof OffscreenCanvasRenderingContext2D === "function" && ctx instanceof OffscreenCanvasRenderingContext2D)
    return true;
  return (
    Object.hasOwn(ctx, "createImageData") &&
    typeof ctx.createImageData === "function" &&
    Object.hasOwn(ctx, "putImageData") &&
    typeof ctx.putImageData === "function"
  );
}

/** Where `holder`'s content ends: its children's lowest edge (the holder itself may be stretched to the card). */
function contentBottom(holder: HTMLElement): number {
  let bottom = holder.getBoundingClientRect().top;
  for (const child of holder.children) {
    if (child instanceof HTMLElement && child.hidden) continue;
    bottom = Math.max(bottom, child.getBoundingClientRect().bottom);
  }
  return bottom;
}

/**
 * The agents' horizon at the foot of a card with room to spare: a low, still Bayer dither from the card's own ground
 * into the sky's light tones. It measures the room between `content`'s children and the card's bottom (the card is the
 * canvas's parent, positioned, a stacking context: the canvas sits under its text), and draws nothing when that room
 * is small, so a full card never has it.
 */
export function CardHorizon(props: { content: RefObject<HTMLElement | null>; color?: AgentColor }) {
  if (!PIXEL_ART) return null;
  return <DitherHorizon {...props} />;
}

function DitherHorizon({
  content,
  color = "sky",
}: {
  /** The element holding the card's content; where its children end is where the room starts. */
  content: RefObject<HTMLElement | null>;
  color?: AgentColor;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const card = canvas?.parentElement;
    const ctx = canvas?.getContext?.("2d");
    if (!canvas || !card || !ctx) return;
    const useImg = canUseImageData(ctx);
    const draw = () => {
      const inner = content.current;
      const box = card.getBoundingClientRect();
      const room = inner ? box.bottom - contentBottom(inner) : 0;
      const height = horizonHeight(room);
      if (!height || !box.width) {
        canvas.hidden = true;
        return;
      }
      canvas.hidden = false;
      const w = Math.ceil(box.width / CELL);
      const h = Math.ceil(height / CELL);
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      canvas.style.height = `${h * CELL}px`;
      const dark = document.documentElement.dataset.theme === "dark";
      const surface = hexOf(getComputedStyle(card).backgroundColor, dark ? "#191918" : "#f6f6f4");
      const tones = horizonTones(color, surface, dark);
      const last = tones.length - 1;
      if (useImg) {
        const img = ctx.createImageData(w, h);
        const data = img.data;
        const rgb = tones.map((t) => parseColor(t));
        for (let x = 0; x < w; x++) {
          const crest = horizonCrest((box.left + x * CELL) / WAVE);
          const invCrest = 0.85 / (1 - crest);
          for (let y = Math.ceil(crest * h); y < h; y++) {
            const f = Math.min(1, 0.2 + (y / h - crest) * invCrest);
            const k = f * last;
            const lo = Math.floor(k);
            const i = Math.min(last, lo + (k - lo > bayerAt(x, y) ? 1 : 0));
            if (i === 0) continue;
            const c = rgb[i];
            if (!c) continue;
            const off = (y * w + x) * 4;
            data[off] = c[0];
            data[off + 1] = c[1];
            data[off + 2] = c[2];
            data[off + 3] = 255;
          }
        }
        ctx.putImageData(img, 0, 0);
        return;
      }
      ctx.clearRect(0, 0, w, h);
      for (let x = 0; x < w; x++) {
        const crest = horizonCrest((box.left + x * CELL) / WAVE);
        for (let y = Math.ceil(crest * h); y < h; y++) {
          const f = Math.min(1, 0.2 + ((y / h - crest) / (1 - crest)) * 0.85);
          const k = f * last;
          const lo = Math.floor(k);
          const i = Math.min(last, lo + (k - lo > bayerAt(x, y) ? 1 : 0));
          if (i === 0) continue;
          ctx.fillStyle = tones[i] ?? surface;
          ctx.fillRect(x, y, 1, 1);
        }
      }
    };
    draw();
    if (typeof ResizeObserver === "undefined") return;
    const observed = new WeakSet<Element>();
    const size = new ResizeObserver(draw);
    const observeEl = (el: Element) => {
      if (observed.has(el)) return;
      observed.add(el);
      size.observe(el);
    };
    observeEl(card);
    if (content.current) {
      observeEl(content.current);
      for (const child of content.current.children) observeEl(child);
    }
    // Content swapped (an empty line for the rows): watch the new children too.
    const swapped = new MutationObserver(() => {
      for (const child of content.current?.children ?? []) observeEl(child);
      draw();
    });
    if (content.current) swapped.observe(content.current, { childList: true });
    const stopTheme = onThemeChange(draw);
    return () => {
      size.disconnect();
      swapped.disconnect();
      stopTheme();
    };
  }, [content, color]);
  return <canvas ref={ref} className="ac-card-horizon" aria-hidden="true" tabIndex={-1} hidden />;
}
