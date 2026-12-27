import { type RefObject, useEffect, useLayoutEffect } from "react";

/** How far a press moves before it pans: a shaky click stays a click. */
const SLOP = 4;

const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

const tracked = new Map<HTMLElement, () => void>();
let sharedRo: ResizeObserver | null = null;
let sharedRoCtor: typeof ResizeObserver | null = null;

function observeStrip(el: HTMLElement, sync: () => void): (() => void) | null {
  if (typeof ResizeObserver === "undefined") return null;
  if (!sharedRo || sharedRoCtor !== ResizeObserver) {
    sharedRo?.disconnect();
    sharedRoCtor = ResizeObserver;
    sharedRo = new ResizeObserver((entries) => {
      if (!entries || entries.length === 0) {
        for (const fn of tracked.values()) fn();
        return;
      }
      for (let i = 0; i < entries.length; i++) {
        const target = entries[i]?.target as HTMLElement | undefined;
        if (target) tracked.get(target)?.();
      }
    });
    for (const existing of tracked.keys()) sharedRo.observe(existing);
  }
  tracked.set(el, sync);
  sharedRo.observe(el);
  return () => {
    tracked.delete(el);
    sharedRo?.unobserve(el);
    if (tracked.size === 0) {
      sharedRo?.disconnect();
      sharedRo = null;
      sharedRoCtor = null;
    }
  };
}

/**
 * A row of choices too wide for its place (`Segmented`, `Tabs`) scrolls sideways with no scrollbar. A finger, a pen
 * and a trackpad pan it natively; this gives a mouse the same: the up-and-down wheel slides it sideways (until its end,
 * then the page scrolls on), and a press and a drag anywhere on it, its choices included, slide it. A drag never
 * chooses: the click it ends with is swallowed. A row that fits is left alone.
 */
export function useStripScroll(ref: RefObject<HTMLElement | null>) {
  useIsoLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    let wheelAttached = false;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || !e.deltaY || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
      const sw = el.scrollWidth;
      const cw = el.clientWidth;
      if (sw <= cw + 1) return;
      const dy = e.deltaY * (e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? cw : 1);
      if (!dy) return;
      const max = sw - cw;
      if ((dy < 0 && el.scrollLeft <= 0) || (dy > 0 && el.scrollLeft >= max - 1)) return;
      e.preventDefault();
      el.scrollLeft += dy;
    };
    const sync = () => {
      const sw = el.scrollWidth;
      const cw = el.clientWidth;
      // Attach the non-passive wheel listener only while the strip overflows (or has not been laid out yet in DOM tests).
      const want = sw > cw + 1 || (sw === 0 && cw === 0);
      if (want === wheelAttached) return;
      wheelAttached = want;
      if (want) el.addEventListener("wheel", onWheel, { passive: false });
      else el.removeEventListener("wheel", onWheel);
    };
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0 || e.pointerType !== "mouse" || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      if (el.scrollWidth <= el.clientWidth + 1) return;
      const x0 = e.clientX;
      const left0 = el.scrollLeft;
      let panning = false;
      const onMove = (m: PointerEvent) => {
        if (m.pointerId !== e.pointerId) return;
        if (!panning && Math.abs(m.clientX - x0) < SLOP) return;
        if (!panning) {
          panning = true;
          el.style.cursor = "grabbing";
        }
        el.scrollLeft = left0 - (m.clientX - x0);
      };
      const onUp = (u: PointerEvent) => {
        if (u.pointerId !== e.pointerId) return;
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onUp);
        document.removeEventListener("pointercancel", onUp);
        el.style.cursor = "";
        if (!panning) return;
        // The click that follows the release was a drag, not a choice.
        const swallow = (c: MouseEvent) => {
          c.stopPropagation();
          c.preventDefault();
        };
        el.addEventListener("click", swallow, { capture: true, once: true });
        setTimeout(() => el.removeEventListener("click", swallow, { capture: true }), 0);
      };
      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", onUp);
      document.addEventListener("pointercancel", onUp);
    };
    sync();
    let disposed = false;
    let stopRo: (() => void) | null = null;
    const rafId =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(() => {
            if (!disposed) stopRo = observeStrip(el, sync);
          })
        : 0;
    el.addEventListener("pointerenter", sync, { passive: true });
    el.addEventListener("pointerdown", onDown);
    return () => {
      disposed = true;
      if (rafId && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
      stopRo?.();
      if (wheelAttached) el.removeEventListener("wheel", onWheel);
      el.removeEventListener("pointerenter", sync);
      el.removeEventListener("pointerdown", onDown);
    };
  }, [ref]);
}
