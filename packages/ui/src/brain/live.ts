/**
 * Living engines: one shared loop draws every engine portrait on screen from
 * the portrait engine (portrait.js), about 11 times a second. Only visible
 * portraits are drawn; with reduced motion each one is drawn once, still (and
 * again when what it shows changes).
 */

import { onSight, sight } from "../sight";
import { onThemeChange } from "../theme";
import { type BrainAgentLook, type BrainPortraitKind, type BrainPortraitState, drawBrain } from "./portrait.js";

export interface LiveBrain {
  canvas: HTMLCanvasElement;
  /** Read each frame: what to draw. */
  look: () => { kind: BrainPortraitKind; state: BrainPortraitState; agentLook?: BrainAgentLook };
}

/** The still frame shown with reduced motion (the line half written, the code half typed). */
export const STILL_T = 1.2;

const brains = new Set<LiveBrain>();
const visible = new Set<Element>();
let cache = new WeakMap<HTMLCanvasElement, { ctx: CanvasRenderingContext2D; dark: boolean }>();
const lastState = new WeakMap<LiveBrain, BrainPortraitState>();
let timer: ReturnType<typeof setTimeout> | 0 = 0;
let observer: IntersectionObserver | null = null;
let themeWatched = false;
let sightWatched = false;
const sightPaused = () => {
  const s = sight();
  return s === "away" || s === "hidden";
};

const reduced = () =>
  typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches === true;
const now = () => (typeof performance === "object" ? performance.now() : Date.now()) / 1000;
const isDark = (el: Element) => el.closest("[data-theme]")?.getAttribute("data-theme") === "dark";

function hasAnimatedVisible() {
  for (const b of brains) {
    if (visible.has(b.canvas) && b.look().state !== "off") return true;
  }
  return false;
}

/** How many portraits the loop is drawing (tests). */
export function liveBrainCount() {
  return brains.size;
}

function drawOne(
  b: LiveBrain,
  t: number,
  next: { kind: BrainPortraitKind; state: BrainPortraitState; agentLook?: BrainAgentLook } = b.look(),
) {
  let entry = cache.get(b.canvas);
  if (!entry) {
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = b.canvas.getContext("2d");
    } catch {
      return;
    }
    if (!ctx) return;
    entry = { ctx, dark: isDark(b.canvas) };
    cache.set(b.canvas, entry);
  }
  lastState.set(b, next.state);
  drawBrain(entry.ctx, next.kind, next.state, {
    dark: entry.dark,
    t: reduced() ? STILL_T : t,
    agentLook: next.agentLook,
  });
}

/** Draws one portrait now (a still frame when motion is reduced). */
export function drawLiveBrain(b: LiveBrain, t = now()) {
  const next = b.look();
  drawOne(b, t, next);
  if (!brains.has(b)) return;
  if (next.state !== "off") {
    if (visible.has(b.canvas)) schedule();
  } else if (timer && !hasAnimatedVisible()) {
    stopLoop();
  }
}

function tick() {
  timer = 0;
  if (visible.size === 0 || sightPaused()) return;
  const t = now();
  let animated = false;
  if (typeof document === "undefined" || !document.hidden) {
    for (const b of brains) {
      if (!visible.has(b.canvas)) continue;
      const next = b.look();
      if (next.state === "off") {
        if (lastState.get(b) !== "off") drawOne(b, t, next);
        continue;
      }
      animated = true;
      drawOne(b, t, next);
    }
  } else {
    animated = hasAnimatedVisible();
  }
  if (animated) schedule();
}

function stopLoop() {
  if (timer) {
    clearTimeout(timer);
    timer = 0;
  }
}

function schedule() {
  if (timer || !brains.size || !visible.size || reduced() || sightPaused() || !hasAnimatedVisible()) return;
  timer = setTimeout(() => {
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(tick);
    else tick();
  }, 90);
}

/** Starts drawing a portrait; returns the cleanup. */
export function addLiveBrain(b: LiveBrain): () => void {
  brains.add(b);
  if (!sightWatched) {
    sightWatched = true;
    onSight((next) => {
      if (next === "away" || next === "hidden") stopLoop();
      else schedule();
    });
  }
  if (typeof IntersectionObserver === "function") {
    observer ??= new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (e.isIntersecting) visible.add(e.target);
        else visible.delete(e.target);
      }
      if (visible.size > 0 && hasAnimatedVisible()) schedule();
      else stopLoop();
    });
    observer.observe(b.canvas);
  } else visible.add(b.canvas);
  // Still portraits (reduced motion) are drawn only on demand: a new theme is one.
  if (!themeWatched) {
    themeWatched = true;
    onThemeChange(() => {
      cache = new WeakMap();
      const t = now();
      for (const one of brains) drawOne(one, t);
    });
  }
  drawOne(b, now());
  schedule();
  return () => {
    brains.delete(b);
    observer?.unobserve(b.canvas);
    visible.delete(b.canvas);
    cache.delete(b.canvas);
    lastState.delete(b);
    if (!brains.size || !visible.size || !hasAnimatedVisible()) stopLoop();
  };
}
