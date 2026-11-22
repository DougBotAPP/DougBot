import { type RefObject, useLayoutEffect } from "react";

/**
 * A column that scrolls on its own fades out at an edge only while there is more to scroll past it (no hard cut): sets
 * `data-fade-top` and `data-fade-bottom` on it from its scroll position, which its CSS turns into a mask (the
 * sidebar's list, a new agent's card). A row that scrolls sideways (`axis: "x"`) gets `data-fade-start` and
 * `data-fade-end` (a new agent's band on a narrow phone). Checked on scroll, when it or its children resize, and when
 * `deps` change (content that loads or swaps without resizing them).
 */
export function useScrollEdges(ref: RefObject<HTMLElement | null>, deps: readonly unknown[], axis: "x" | "y" = "y") {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const edges = () => {
      if (axis === "x") {
        el.dataset.fadeStart = String(el.scrollLeft > 1);
        el.dataset.fadeEnd = String(el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
        return;
      }
      el.dataset.fadeTop = String(el.scrollTop > 1);
      el.dataset.fadeBottom = String(el.scrollTop + el.clientHeight < el.scrollHeight - 1);
    };
    edges();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(edges);
    ro?.observe(el);
    for (const child of Array.from(el.children)) ro?.observe(child);
    el.addEventListener("scroll", edges, { passive: true });
    return () => {
      ro?.disconnect();
      el.removeEventListener("scroll", edges);
    };
  }, [ref, axis, ...deps]);
}

const SIDEBAR_PARTS = { section: ".sidebar__section", head: ".sidebar__section-head", body: ".sidebar__section-body" };

/**
 * A section's heading never ends the visible part of a scrolling list on its own (a "keep with next", as in print): a
 * heading in sight whose first row isn't at least half in sight moves below the fold with its rows, so the list ends on
 * the rows above it and the fade says more follows. A new workspace's sidebar is the case it was made for: Time comes
 * last, under the team's group conversations, and its heading sat on the bottom edge with all its agents below it,
 * which read as an empty team. The space goes above the column's child that holds the section (a margin, which no
 * resize observer sees, so placing it never loops). Checked when the column or its children resize and when `deps`
 * change, never on scroll: a gap must not open under the person's eyes.
 */
export function useKeepWithNext(ref: RefObject<HTMLElement | null>, deps: readonly unknown[], parts = SIDEBAR_PARTS) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () => {
      const blocks = Array.from(el.children) as HTMLElement[];
      for (const b of blocks) b.style.removeProperty("margin-top");
      const box = el.getBoundingClientRect();
      const fold = box.top + el.clientHeight;
      for (const b of blocks) {
        const section = b.matches(parts.section) ? b : b.querySelector<HTMLElement>(parts.section);
        const head = section?.querySelector<HTMLElement>(parts.head)?.getBoundingClientRect();
        const row = section?.querySelector<HTMLElement>(parts.body)?.firstElementChild?.getBoundingClientRect();
        if (!head || !row || head.height === 0 || row.height === 0) continue;
        if (head.top > box.top && head.top < fold && row.top + row.height / 2 > fold) {
          b.style.marginTop = `${Math.ceil(fold - head.top)}px`;
          break;
        }
      }
    };
    place();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    ro?.observe(el);
    for (const child of Array.from(el.children)) ro?.observe(child);
    return () => ro?.disconnect();
  }, [ref, parts, ...deps]);
}
