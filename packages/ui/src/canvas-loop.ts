import { onSight, sight } from "./sight";
import { onThemeChange } from "./theme";

export const canvasNow = () => (typeof performance === "object" ? performance.now() : Date.now()) / 1000;
export function context2d(canvas: HTMLCanvasElement) {
  try {
    return canvas.getContext("2d");
  } catch {
    return null;
  }
}

/** One clock per family. Paint all on a theme change, but only visible canvases on a frame. */
export function canvasLoop<T extends { canvas: HTMLCanvasElement }>(
  family: "portrait" | "sticker",
  paint: (item: T, ctx: CanvasRenderingContext2D, t: number, still: boolean) => void,
) {
  const all = new Map<Element, T>();
  const visible = new Set<T>();
  let observer: IntersectionObserver | undefined;
  let motion: MediaQueryList | undefined;
  let offSight: () => void;
  let offTheme: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let frame: number | undefined;
  let last = 0;
  const portrait = family === "portrait";
  const media = () => (typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : undefined);
  const reduced = () => (motion ?? media())?.matches === true;
  function draw(item: T, t = canvasNow()) {
    const ctx = context2d(item.canvas);
    if (ctx) paint(item, ctx, t, reduced());
  }
  function redraw() {
    const t = canvasNow();
    for (const item of all.values()) draw(item, t);
  }
  function running() {
    return visible.size > 0 && sight() !== "away" && sight() !== "hidden" && !reduced();
  }
  function tick(time: number) {
    frame = undefined;
    if (!running()) return;
    if ((portrait || time - last >= 40) && (typeof document === "undefined" || !document.hidden)) {
      last = time;
      for (const item of visible) draw(item, time / 1000);
    }
    schedule();
  }
  function next() {
    timer = undefined;
    if (typeof requestAnimationFrame === "function") frame = requestAnimationFrame(tick);
    else if (portrait) tick(canvasNow() * 1000);
  }
  function schedule() {
    if (!running()) {
      if (timer !== undefined) clearTimeout(timer);
      if (frame !== undefined && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
      frame = timer = undefined;
    } else if (timer === undefined && frame === undefined) {
      if (portrait) timer = setTimeout(next, 90);
      else next();
    }
  }
  function motionChanged() {
    if (reduced()) redraw();
    schedule();
  }
  function start() {
    motion = media();
    motion?.addEventListener?.("change", motionChanged);
    offSight = onSight(schedule);
    if (portrait) offTheme = onThemeChange(redraw);
    if (typeof IntersectionObserver === "function") {
      observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          const item = all.get(entry.target);
          if (!item) continue;
          if (!entry.isIntersecting) visible.delete(item);
          else {
            visible.add(item);
            if (!portrait && reduced()) draw(item);
          }
        }
        schedule();
      });
    }
  }
  function add(item: T) {
    if (!all.size) start();
    const { canvas } = item;
    const old = all.get(canvas);
    if (old && visible.delete(old)) visible.add(item);
    all.set(canvas, item);
    if (observer) observer.observe(canvas);
    else visible.add(item);
    draw(item);
    schedule();
    return () => {
      if (all.get(canvas) !== item) return;
      observer?.unobserve(canvas);
      all.delete(canvas);
      visible.delete(item);
      schedule();
      if (!all.size) {
        observer?.disconnect();
        observer = undefined;
        offSight();
        offTheme?.();
        motion?.removeEventListener?.("change", motionChanged);
        motion = undefined;
        last = 0;
      }
    };
  }
  return { add, draw, count: () => all.size };
}
