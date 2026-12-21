import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";

/** How long after the person touches the document it isn't scrolled for them. */
const HANDS_ON_MS = 10_000;

/**
 * Keeps the reader's place in a document that changes under them: what stands at the top of the view stays there when
 * text comes in or goes out above it. Done by hand (Safari has no `overflow-anchor`, and Chrome's is off in the CSS so
 * the two don't add up), by the paragraphs' `data-k`, which `carryKeys` holds across readings. `seen` changes with each
 * reading. Says whether the person is moving in it now.
 */
export function useHeldPlace(scroller: RefObject<HTMLElement | null>, seen: unknown) {
  const place = useRef<{ key: string; top: number }[]>([]);
  const touched = useRef(0);
  const note = useRef(() => {
    const box = scroller.current;
    if (!box) return;
    const top = box.getBoundingClientRect().top;
    const held: { key: string; top: number }[] = [];
    for (const el of box.querySelectorAll<HTMLElement>("[data-k]")) {
      const r = el.getBoundingClientRect();
      if (r.bottom <= top) continue;
      held.push({ key: el.dataset.k ?? "", top: r.top - top });
      // A few: the first may be the one someone deletes.
      if (held.length === 6) break;
    }
    place.current = held;
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: `seen` is what says the document was drawn again.
  useLayoutEffect(() => {
    const box = scroller.current;
    // At its very top the reader sees the document's start: new text there shows instead of pushing them down.
    if (box && box.scrollTop > 0) {
      const top = box.getBoundingClientRect().top;
      for (const { key, top: was } of place.current) {
        const el = box.querySelector<HTMLElement>(`[data-k="${key}"]`);
        if (!el) continue;
        const moved = el.getBoundingClientRect().top - top - was;
        if (Math.abs(moved) >= 1) box.scrollTop += moved;
        break;
      }
    }
    note.current();
  }, [seen, scroller]);
  useEffect(() => {
    const box = scroller.current;
    if (!box) return;
    const onScroll = () => note.current();
    const onTouch = () => {
      touched.current = Date.now();
    };
    box.addEventListener("scroll", onScroll, { passive: true });
    const hands = ["wheel", "touchmove", "pointerdown", "keydown"] as const;
    for (const h of hands) box.addEventListener(h, onTouch, { passive: true });
    return () => {
      box.removeEventListener("scroll", onScroll);
      for (const h of hands) box.removeEventListener(h, onTouch);
    };
  }, [scroller]);
  return { handsOn: () => Date.now() - touched.current < HANDS_ON_MS };
}
