import { type RefObject, useLayoutEffect, useRef, useState } from "react";

interface OverflowListener {
  box: HTMLElement;
  run: (blockSize?: number) => void;
}

const callbacks = new WeakMap<Element, Set<OverflowListener>>();
let pending = new Map<OverflowListener, number | undefined>();
let frame = 0;

function flushOverflows() {
  frame = 0;
  const work = pending;
  pending = new Map();
  for (const [item, blockSize] of work) item.run(blockSize);
}

let sharedObserver: ResizeObserver | null = null;
function getSharedObserver(): ResizeObserver | null {
  if (typeof ResizeObserver === "undefined") return null;
  if (!sharedObserver) {
    sharedObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const blockSize = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
        const set = callbacks.get(entry.target);
        if (!set) continue;
        for (const item of set) {
          const prev = pending.get(item);
          pending.set(item, entry.target === item.box ? blockSize : prev);
        }
      }
      if (!frame && pending.size > 0) {
        frame = requestAnimationFrame(flushOverflows);
      }
    });
  }
  return sharedObserver;
}

/**
 * A box with a `max-height` holds more than it shows, at this width: measured when it lays out and again whenever its
 * content changes size (fonts, pictures, the page's width). While `active` is off (the box shows whole) it keeps its
 * last answer. With `over`, the answer is whether its content is taller than that instead: for a box whose
 * `max-height` depends on the answer, which would otherwise stay cut after its content shrank back under the limit.
 */
export function useOverflows(box: RefObject<HTMLElement | null>, active = true, over?: number): boolean {
  const [cut, setCut] = useState(false);
  const cutRef = useRef(false);
  cutRef.current = cut;
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !active) return;
    const listener: OverflowListener = {
      box: el,
      run: (blockSize?: number) => {
        if (el.checkVisibility?.({ contentVisibilityAuto: true }) === false) return;
        if (over !== undefined && !cutRef.current && blockSize !== undefined && blockSize > 0 && blockSize < over - 4) {
          return;
        }
        const next = el.scrollHeight > (over ?? el.clientHeight) + 1;
        cutRef.current = next;
        setCut((prev) => (prev === next ? prev : next));
      },
    };
    // A conversation's rows are skipped while off screen (`content-visibility: auto` in layout.css): measuring one
    // lays it out anyway, about 10 ms each, a second for a conversation that opens with a hundred. A skipped one is
    // measured by the shared observer on the next frame once it comes on screen.
    if (el.checkVisibility?.({ contentVisibilityAuto: true }) !== false) listener.run();
    const ro = getSharedObserver();
    if (!ro) return;
    const watched: Element[] = [el];
    if (el.firstElementChild) watched.push(el.firstElementChild);
    for (const target of watched) {
      let set = callbacks.get(target);
      if (!set) {
        set = new Set();
        callbacks.set(target, set);
      }
      if (set.size === 0) ro.observe(target);
      set.add(listener);
    }
    return () => {
      pending.delete(listener);
      for (const target of watched) {
        const set = callbacks.get(target);
        if (!set) continue;
        set.delete(listener);
        if (set.size === 0) {
          callbacks.delete(target);
          ro.unobserve(target);
        }
      }
    };
  }, [box, active, over]);
  return cut;
}
