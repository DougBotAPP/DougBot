import { useEffect } from "react";

const BAR = 3;
const GAP = 2;

function resample(peaks: readonly number[], n: number): number[] {
  const out = new Array<number>(n);
  const len = peaks.length;
  if (len === 0) {
    out.fill(0.06);
    return out;
  }
  for (let i = 0; i < n; i++) {
    const from = Math.floor((i * len) / n);
    const to = Math.max(from + 1, Math.floor(((i + 1) * len) / n));
    let max = peaks[from] ?? 0;
    for (let j = from + 1; j < to; j++) {
      const v = peaks[j] ?? 0;
      if (v > max) max = v;
    }
    out[i] = max;
  }
  return out;
}

interface WaveCache {
  styleKey: string;
  on: string;
  off: string;
  peaks: readonly number[] | null;
  n: number;
  resampled: number[] | null;
}

const waveCache = new WeakMap<HTMLCanvasElement, WaveCache>();

function waveColors(canvas: HTMLCanvasElement, cache: WaveCache): { on: string; off: string } {
  const theme = canvas.ownerDocument.documentElement.getAttribute("data-theme") ?? "";
  const styleKey = `${theme}|${canvas.className}`;
  if (cache.styleKey === styleKey) return { on: cache.on, off: cache.off };
  const css = getComputedStyle(canvas);
  const on = css.getPropertyValue("--voice-on").trim() || css.color;
  const off = css.getPropertyValue("--voice-off").trim() || on;
  cache.styleKey = styleKey;
  cache.on = on;
  cache.off = off;
  return { on, off };
}

/** How many bars fit in `width`. */
const barsIn = (width: number) => Math.max(1, Math.floor((width + GAP) / (BAR + GAP)));

/** The handle's radius. */
const HANDLE = 6;
/**
 * With a handle, the bars leave its width and 2px at both ends: at 0:00 it stands before the first bar and at the end
 * after the last, flush with the canvas's edges, as WhatsApp's dot does.
 */
const INSET = 2 * HANDLE + 2;

/** Where `clientX` falls on a wave drawn with its handle: its middle there, 0 flush left, 1 flush right. */
export function waveAt(canvas: HTMLElement, clientX: number) {
  const r = canvas.getBoundingClientRect();
  return (clientX - r.left - HANDLE) / (r.width - 2 * HANDLE);
}

/** The fixed shape of `still` bars: taller in the middle, the same every frame. */
const stillShape = (i: number, n: number) => 0.45 + 0.55 * Math.sin(((i + 0.5) / n) * Math.PI);

/**
 * Draws a recording's wave on a canvas in bars. Live: the newest bars at the right, quiet dots before the first sound,
 * so the line is never half empty. Still (for prefers-reduced-motion): bars that keep their places and only grow with
 * the latest level, nothing sliding. Otherwise the whole recording, played up to `progress`. Colors come from the
 * canvas's `--voice-on` and `--voice-off`.
 */
export function drawVoiceWave(
  canvas: HTMLCanvasElement | null,
  peaks: readonly number[],
  {
    progress = 0,
    live = false,
    still = false,
    handle = false,
  }: { progress?: number; live?: boolean; still?: boolean; handle?: boolean } = {},
) {
  if (!canvas) return;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return;
  const dpr = window.devicePixelRatio || 1;
  const cw = Math.round(w * dpr);
  const ch = Math.round(h * dpr);
  if (canvas.width !== cw || canvas.height !== ch) {
    canvas.width = cw;
    canvas.height = ch;
  }
  const g = canvas.getContext("2d");
  if (!g) return;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);

  let cache = waveCache.get(canvas);
  if (!cache) {
    cache = { styleKey: "", on: "", off: "", peaks: null, n: -1, resampled: null };
    waveCache.set(canvas, cache);
  }
  const { on, off } = waveColors(canvas, cache);
  const n = barsIn(handle ? w - 2 * INSET : w);
  let data: readonly number[];
  if (still) {
    const level = peaks.at(-1) ?? 0;
    data = Array.from({ length: n }, (_, i) => level * stillShape(i, n));
  } else if (live) {
    data = peaks.slice(-n);
  } else {
    if (cache.peaks !== peaks || cache.n !== n || !cache.resampled) {
      cache.peaks = peaks;
      cache.n = n;
      cache.resampled = resample(peaks, n);
    }
    data = cache.resampled;
  }
  const step = BAR + GAP;
  const span = data.length * step - GAP;
  // Live: the newest bar at the right edge. Otherwise centred on whole pixels, the same room at both ends.
  const x0 = live ? w - span : Math.round((w - span) / 2);
  // Where the audio is: the handle's middle, or the bars' own span without one. A bar is played once its middle is
  // behind it.
  const at = handle ? HANDLE + progress * (w - 2 * HANDLE) : x0 + progress * span;
  if (live) {
    const firstDot = x0 - step;
    if (firstDot > -BAR) {
      g.fillStyle = off;
      g.beginPath();
      for (let px = firstDot; px > -BAR; px -= step) {
        g.moveTo?.(px + BAR / 2 + 1.2, h / 2);
        g.arc(px + BAR / 2, h / 2, 1.2, 0, 7);
      }
      g.fill();
    }
  }
  // Batch all played (`on`) bars into one fill() and all unplayed (`off`) bars into one fill().
  let split = live ? data.length : Math.max(0, Math.min(data.length, Math.floor((at - x0 - BAR / 2) / step) + 1));
  if (!live) {
    while (split < data.length && x0 + split * step + BAR / 2 <= at) split++;
    while (split > 0 && x0 + (split - 1) * step + BAR / 2 > at) split--;
  }
  const hasRoundRect = typeof g.roundRect === "function";
  if (split > 0) {
    g.fillStyle = on;
    g.beginPath();
    for (let i = 0; i < split; i++) {
      const bar = Math.max(3, Math.min(h, (data[i] as number) * h));
      const x = x0 + i * step;
      if (hasRoundRect) g.roundRect(x, (h - bar) / 2, BAR, bar, 1.5);
      else g.rect(x, (h - bar) / 2, BAR, bar);
    }
    g.fill();
  }
  if (split < data.length) {
    g.fillStyle = off;
    g.beginPath();
    for (let i = split; i < data.length; i++) {
      const bar = Math.max(3, Math.min(h, (data[i] as number) * h));
      const x = x0 + i * step;
      if (hasRoundRect) g.roundRect(x, (h - bar) / 2, BAR, bar, 1.5);
      else g.rect(x, (h - bar) / 2, BAR, bar);
    }
    g.fill();
  }
  // Where the audio is, to grab and drag.
  if (handle) {
    g.fillStyle = on;
    g.beginPath();
    g.arc(at, h / 2, HANDLE, 0, 7);
    g.fill();
  }
}

/** Calls `paint` again when the canvas changes size or the app's theme changes, since its colors are read to draw. */
export function useWaveRepaint(canvas: { current: HTMLCanvasElement | null }, paint: () => void) {
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    paint();
    const size = typeof ResizeObserver === "function" ? new ResizeObserver(paint) : null;
    size?.observe(el);
    const theme =
      typeof MutationObserver === "function"
        ? new MutationObserver(() => {
            waveCache.delete(el);
            paint();
          })
        : null;
    theme?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      size?.disconnect();
      theme?.disconnect();
    };
  }, [canvas, paint]);
}
