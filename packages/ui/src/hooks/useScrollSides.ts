import { type RefObject, useEffect, useState } from "react";

/** The ends of a sideways scroller with more past them; undefined: it all fits, or it isn't drawn yet. */
export type ScrollSides = "start" | "end" | "both" | undefined;

type MeasureFn = () => void;

const scrollCallbacks = /* @__PURE__ */ new WeakMap<Element, MeasureFn>();
const scrollActive = /* @__PURE__ */ new Set<MeasureFn>();
let scrollObserver: ResizeObserver | null = null;
let scrollObserverCtor: typeof ResizeObserver | undefined;

function sharedScrollObserver(): ResizeObserver | null {
  if (typeof ResizeObserver === "undefined") return null;
  if (scrollObserver && scrollObserverCtor === ResizeObserver) return scrollObserver;
  scrollObserverCtor = ResizeObserver;
  scrollObserver = new ResizeObserver((entries) => {
    if (entries.length === 0) {
      for (const cb of scrollActive) cb();
      return;
    }
    let first: MeasureFn | undefined;
    let ran: Set<MeasureFn> | undefined;
    for (const entry of entries) {
      const cb = scrollCallbacks.get(entry.target);
      if (!cb || cb === first) continue;
      if (first === undefined) {
        first = cb;
        cb();
      } else {
        if (!ran) {
          ran = new Set<MeasureFn>();
          ran.add(first);
        }
        if (ran.has(cb)) continue;
        ran.add(cb);
        cb();
      }
    }
  });
  return scrollObserver;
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
    let prev: ScrollSides;
    let raf = 0;
    const measure = () => {
      const node = ref.current;
      if (!node) return;
      const start = node.scrollLeft > 1;
      const end = node.scrollLeft + node.clientWidth < node.scrollWidth - 1;
      const next: ScrollSides = start && end ? "both" : start ? "start" : end ? "end" : undefined;
      if (next !== prev) {
        prev = next;
        setSides(next);
      }
    };
    const onScroll = () => {
      if (raf) return;
      if (typeof requestAnimationFrame !== "function") {
        measure();
        return;
      }
      raf = requestAnimationFrame(() => {
        raf = 0;
        measure();
      });
    };
    const ro = sharedScrollObserver();
    const child = el.firstElementChild;
    if (!ro) {
      measure();
    } else {
      scrollActive.add(measure);
      scrollCallbacks.set(el, measure);
      ro.observe(el);
      if (child) {
        scrollCallbacks.set(child, measure);
        ro.observe(child);
      }
    }
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      if (raf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
      if (ro) {
        scrollActive.delete(measure);
        if (scrollCallbacks.get(el) === measure) scrollCallbacks.delete(el);
        ro.unobserve(el);
        if (child) {
          if (scrollCallbacks.get(child) === measure) scrollCallbacks.delete(child);
          ro.unobserve(child);
        }
        if (scrollActive.size === 0 && scrollObserver === ro) {
          ro.disconnect();
          scrollObserver = null;
          scrollObserverCtor = undefined;
        }
      }
      el.removeEventListener("scroll", onScroll);
    };
  }, [ref]);
  return sides;
}
