import { type RefObject, useEffect, useState } from "react";

/** The ends of a sideways scroller with more past them; undefined: it all fits, or it isn't drawn yet. */
export type ScrollSides = "start" | "end" | "both" | undefined;

type MeasureFn = () => void;

const targetCallbacks = new WeakMap<Element, Set<MeasureFn>>();
const allCallbacks = new Set<MeasureFn>();
let sharedRo: ResizeObserver | null = null;
let sharedRoCtor: typeof ResizeObserver | null = null;
let observedTargets = 0;

function getSharedResizeObserver(): ResizeObserver | null {
  if (typeof ResizeObserver === "undefined") return null;
  if (sharedRo && sharedRoCtor === ResizeObserver) return sharedRo;
  sharedRo?.disconnect();
  sharedRoCtor = ResizeObserver;
  sharedRo = new ResizeObserver((entries) => {
    if (entries.length === 0) {
      for (const cb of allCallbacks) cb();
      return;
    }
    const notified = new Set<MeasureFn>();
    for (const entry of entries) {
      const cbs = targetCallbacks.get(entry.target);
      if (!cbs) continue;
      for (const cb of cbs) {
        if (!notified.has(cb)) {
          notified.add(cb);
          cb();
        }
      }
    }
  });
  return sharedRo;
}

function observeTarget(ro: ResizeObserver, target: Element, cb: MeasureFn) {
  let cbs = targetCallbacks.get(target);
  if (!cbs) {
    cbs = new Set();
    targetCallbacks.set(target, cbs);
    ro.observe(target);
    observedTargets++;
  }
  cbs.add(cb);
}

function unobserveTarget(ro: ResizeObserver, target: Element, cb: MeasureFn) {
  const cbs = targetCallbacks.get(target);
  if (!cbs) return;
  cbs.delete(cb);
  if (cbs.size === 0) {
    targetCallbacks.delete(target);
    ro.unobserve(target);
    observedTargets = Math.max(0, observedTargets - 1);
    if (observedTargets === 0 && sharedRo === ro) {
      ro.disconnect();
      sharedRo = null;
      sharedRoCtor = null;
    }
  }
}

const pendingScroll = new Set<MeasureFn>();
let scrollRaf: number | null = null;

function flushScroll() {
  scrollRaf = null;
  const batch = [...pendingScroll];
  pendingScroll.clear();
  for (const fn of batch) fn();
}

function scheduleScrollMeasure(fn: MeasureFn) {
  if (typeof requestAnimationFrame === "undefined") {
    fn();
    return;
  }
  pendingScroll.add(fn);
  if (scrollRaf === null) scrollRaf = requestAnimationFrame(flushScroll);
}

function cancelScrollMeasure(fn: MeasureFn) {
  pendingScroll.delete(fn);
  if (pendingScroll.size === 0 && scrollRaf !== null && typeof cancelAnimationFrame !== "undefined") {
    cancelAnimationFrame(scrollRaf);
    scrollRaf = null;
  }
}

/**
 * Which ends of a sideways scroller have more past them, kept as it scrolls or resizes (and as its content does):
 * what fades at its edges and which arrows it offers (a carousel, the task board, a table in a message).
 */
export function useScrollSides(ref: RefObject<HTMLElement | null>): ScrollSides {
  const [sides, setSides] = useState<ScrollSides>(undefined);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let last: ScrollSides;
    const measure: MeasureFn = () => {
      const current = ref.current;
      if (!current) return;
      const start = current.scrollLeft > 1;
      const end = current.scrollLeft + current.clientWidth < current.scrollWidth - 1;
      const next: ScrollSides = start && end ? "both" : start ? "start" : end ? "end" : undefined;
      if (next !== last) {
        last = next;
        setSides(next);
      }
    };
    const onScroll = () => scheduleScrollMeasure(measure);
    const ro = getSharedResizeObserver();
    const child = el.firstElementChild;
    if (ro) {
      allCallbacks.add(measure);
      observeTarget(ro, el, measure);
      if (child) observeTarget(ro, child, measure);
    } else {
      measure();
    }
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelScrollMeasure(measure);
      if (ro) {
        allCallbacks.delete(measure);
        unobserveTarget(ro, el, measure);
        if (child) unobserveTarget(ro, child, measure);
      }
      el.removeEventListener("scroll", onScroll);
    };
  }, [ref]);
  return sides;
}
