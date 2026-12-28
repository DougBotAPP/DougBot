import { type RefObject, useEffect, useState } from "react";

/** The ends of a sideways scroller with more past them; undefined: it all fits, or it isn't drawn yet. */
export type ScrollSides = "start" | "end" | "both" | undefined;

interface ScrollSidesListener {
  measure: () => ScrollSides;
  apply: (next: ScrollSides) => void;
}

const listenersByTarget = new WeakMap<Element, Set<ScrollSidesListener>>();
const allListeners = new Set<ScrollSidesListener>();
let sharedObserver: ResizeObserver | null = null;
let sharedObserverCtor: typeof ResizeObserver | null = null;

function flushScrollSides(items: Iterable<ScrollSidesListener>) {
  // Batch all layout reads before any React state writes to prevent read-after-write thrash across sibling scrollers.
  const updates: Array<[ScrollSidesListener, ScrollSides]> = [];
  for (const listener of items) updates.push([listener, listener.measure()]);
  for (const [listener, next] of updates) listener.apply(next);
}

function getSharedScrollSidesObserver(): ResizeObserver | null {
  if (typeof ResizeObserver === "undefined") return null;
  if (!sharedObserver || sharedObserverCtor !== ResizeObserver) {
    sharedObserverCtor = ResizeObserver;
    sharedObserver = new ResizeObserver((entries) => {
      if (!entries || entries.length === 0) {
        flushScrollSides(allListeners);
        return;
      }
      const dirty = new Set<ScrollSidesListener>();
      for (const entry of entries) {
        const set = listenersByTarget.get(entry.target);
        if (!set) continue;
        for (const listener of set) dirty.add(listener);
      }
      if (dirty.size > 0) flushScrollSides(dirty);
    });
  }
  return sharedObserver;
}

/**
 * Which ends of a sideways scroller have more past them, kept as it scrolls or resizes (and as its content does):
 * what fades at its edges and which arrows it offers (a carousel, the task board, a table in a message).
 * Shares one pooled `ResizeObserver` and batches layout reads before state writes on resize.
 */
export function useScrollSides(ref: RefObject<HTMLElement | null>): ScrollSides {
  const [sides, setSides] = useState<ScrollSides>(undefined);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const listener: ScrollSidesListener = {
      measure: () => {
        const left = el.scrollLeft;
        const start = left > 1;
        const end = left + el.clientWidth < el.scrollWidth - 1;
        return start && end ? "both" : start ? "start" : end ? "end" : undefined;
      },
      apply: (next) => setSides((prev) => (prev === next ? prev : next)),
    };
    const onScroll = () => listener.apply(listener.measure());
    listener.apply(listener.measure());
    const ro = getSharedScrollSidesObserver();
    const watched: Element[] = [el];
    if (el.firstElementChild) watched.push(el.firstElementChild);
    if (ro) {
      allListeners.add(listener);
      for (const target of watched) {
        let set = listenersByTarget.get(target);
        if (!set) {
          set = new Set();
          listenersByTarget.set(target, set);
        }
        if (set.size === 0) ro.observe(target);
        set.add(listener);
      }
    }
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      allListeners.delete(listener);
      if (ro) {
        for (const target of watched) {
          const set = listenersByTarget.get(target);
          if (!set) continue;
          set.delete(listener);
          if (set.size === 0) {
            listenersByTarget.delete(target);
            ro.unobserve(target);
          }
        }
      }
      el.removeEventListener("scroll", onScroll);
    };
  }, [ref]);
  return sides;
}
