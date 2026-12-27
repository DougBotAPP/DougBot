import { type RefObject, useLayoutEffect, useRef } from "react";

const MOVE = { duration: 420, easing: "cubic-bezier(.16,1,.3,1)" };
const ARRIVE = { duration: 260, easing: "cubic-bezier(.16,1,.3,1)" };
const still = () => typeof matchMedia !== "function" || matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Every piece marked `data-k` goes from where it was to where it is when `what` changes, and a new one arrives: a task
 * dropped, finished or fitted is seen going to its place. Only transforms, and nothing for whoever asked for less motion.
 */
export function useGlide(root: RefObject<HTMLElement | null>, what: string) {
  const was = useRef<{ what: string; places: Map<string, DOMRect> } | null>(null);
  useLayoutEffect(() => {
    const box = root.current;
    if (!box) return;
    if (was.current?.what === what) return;
    const from = box.getBoundingClientRect();
    const places = new Map<string, DOMRect>();
    const before = was.current;
    const moves = before !== null && before.what !== what && !still();
    for (const el of box.querySelectorAll<HTMLElement>("[data-k]")) {
      const key = el.dataset.k as string;
      const r = el.getBoundingClientRect();
      const at = new DOMRect(r.left - from.left, r.top - from.top, r.width, r.height);
      places.set(key, at);
      if (!moves || typeof el.animate !== "function") continue;
      const old = before.places.get(key);
      if (!old)
        el.animate(
          [
            { opacity: 0, transform: "translateY(6px)" },
            { opacity: 1, transform: "none" },
          ],
          ARRIVE,
        );
      else if (Math.abs(old.left - at.left) + Math.abs(old.top - at.top) > 1)
        el.animate(
          [{ transform: `translate(${old.left - at.left}px, ${old.top - at.top}px)` }, { transform: "none" }],
          MOVE,
        );
    }
    was.current = { what, places };
  }, [root, what]);
}
