import { type RefObject, useLayoutEffect, useState } from "react";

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
    // Written only when it changes: a rewrite of the same value still restyles the list.
    const set = (key: string, on: boolean) => {
      const v = String(on);
      if (el.dataset[key] !== v) el.dataset[key] = v;
    };
    const edges = () => {
      if (axis === "x") {
        set("fadeStart", el.scrollLeft > 1);
        set("fadeEnd", el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
        return;
      }
      set("fadeTop", el.scrollTop > 1);
      set("fadeBottom", el.scrollTop + el.clientHeight < el.scrollHeight - 1);
    };
    // Read once a frame, after the browser lays out anyway: read at once on every change of the list (the sidebar's,
    // with each unread count), it forced a layout of the page each time.
    let frame = 0;
    const later = () => {
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          edges();
        });
    };
    later();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(later);
    ro?.observe(el);
    for (const child of Array.from(el.children)) ro?.observe(child);
    el.addEventListener("scroll", later, { passive: true });
    return () => {
      if (frame) cancelAnimationFrame(frame);
      ro?.disconnect();
      el.removeEventListener("scroll", later);
    };
  }, [ref, axis, ...deps]);
}

const SIDEBAR_PARTS = {
  section: ".sidebar__section",
  head: ".sidebar__section-head",
  body: ".sidebar__section-body",
  label: ".sidebar__label",
};

/** A section kept below the fold with its rows: its name, and the way to it (the cue's press). */
export type BelowFold = { label: string; reveal: () => void };

/** Tracks the currently applied keep-with-next margin per scrolling column to avoid write-then-read layout thrashing. */
const keepShift = new WeakMap<
  HTMLElement,
  { block: HTMLElement | null; px: number; delta: number; baseMargin: number }
>();

/**
 * A section's heading never ends the visible part of a scrolling list on its own (a "keep with next", as in print): a
 * heading in sight whose first row isn't at least half in sight moves below the fold with its rows, so the list ends on
 * the rows above it. A new workspace's sidebar is the case it was made for: its last section's heading sat on the
 * bottom edge with all its rows below it, which read as an empty section. The space goes above the column's child that
 * holds the section (a margin, which no resize observer sees, so placing it never loops). Checked when the column or
 * its children resize and when `deps` change, never on scroll: a gap must not open under the person's eyes.
 *
 * Answers the first section whose heading is below the fold (the one it moved, or one further down the list), for a
 * cue at the list's foot ("Time ↓") that goes to it; null while every section's heading is in sight or above it.
 */
export function useKeepWithNext(
  ref: RefObject<HTMLElement | null>,
  deps: readonly unknown[],
  parts = SIDEBAR_PARTS,
): BelowFold | null {
  const [below, setBelow] = useState<BelowFold | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const updateBelow = (target: HTMLElement | null, label: string) => {
      setBelow((now) => {
        if (!target) return null;
        if (now?.label === label) return now;
        const to = target;
        return { label, reveal: () => to.scrollIntoView({ block: "start", behavior: "smooth" }) };
      });
    };
    // The first section whose heading is still under the fold, as the person scrolls.
    const check = () => {
      const fold = el.getBoundingClientRect().top + el.clientHeight - 4;
      let target: HTMLElement | null = null;
      let label = "";
      for (const b of Array.from(el.children) as HTMLElement[]) {
        const head = b.querySelector<HTMLElement>(parts.head);
        const name = head?.querySelector(parts.label)?.textContent?.trim();
        if (!head || !name) continue;
        const r = head.getBoundingClientRect();
        if (r.height === 0) continue;
        if (r.top >= fold) {
          target = b;
          label = name;
          break;
        }
      }
      updateBelow(target, label);
    };
    const place = () => {
      const blocks = Array.from(el.children) as HTMLElement[];
      const prev = keepShift.get(el);
      const prevBlock = prev?.block ?? null;
      const prevIdx = prevBlock ? blocks.indexOf(prevBlock) : -1;
      const prevPx = prevIdx !== -1 ? (prev?.px ?? 0) : 0;
      const prevDelta = prevIdx !== -1 ? (prev?.delta ?? 0) : 0;

      // Pure read phase first: compute natural positions by subtracting any previously applied margin shift.
      const box = el.getBoundingClientRect();
      const clientHeight = el.clientHeight;
      const fold = box.top + clientHeight;
      let nextBlock: HTMLElement | null = null;
      let nextPx = 0;
      let nextIdx = -1;
      const heads: { block: HTMLElement; idx: number; label: string; naturalTop: number; height: number }[] = [];

      for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i];
        if (!b) continue;
        const offset = prevIdx !== -1 && i >= prevIdx ? prevDelta : 0;
        const section = b.matches(parts.section) ? b : b.querySelector<HTMLElement>(parts.section);
        const headEl = section?.querySelector<HTMLElement>(parts.head) ?? b.querySelector<HTMLElement>(parts.head);
        const head = headEl?.getBoundingClientRect();
        const label = headEl?.querySelector(parts.label)?.textContent?.trim();
        if (head && label && head.height > 0) {
          heads.push({ block: b, idx: i, label, naturalTop: head.top - offset, height: head.height });
        }
        if (nextBlock || !section || !head || head.height === 0) continue;
        const row = section.querySelector<HTMLElement>(parts.body)?.firstElementChild?.getBoundingClientRect();
        if (!row || row.height === 0) continue;
        const naturalHeadTop = head.top - offset;
        const naturalRowTop = row.top - offset;
        if (naturalHeadTop > box.top && naturalHeadTop < fold && naturalRowTop + row.height / 2 > fold) {
          nextBlock = b;
          nextPx = Math.ceil(fold - naturalHeadTop);
          nextIdx = i;
        }
      }

      // Compute natural CSS margin before mutating styles (zero forced layout since nothing has been written yet).
      let nextBaseMargin = 0;
      if (nextBlock) {
        nextBaseMargin =
          nextBlock === prevBlock
            ? (prev?.baseMargin ?? 0)
            : typeof getComputedStyle === "function"
              ? parseFloat(getComputedStyle(nextBlock).marginTop) || 0
              : 0;
      }
      const nextDelta = nextBlock ? nextPx - nextBaseMargin : 0;

      // Mutate DOM only when the shifted block or pixel amount actually changed.
      if (nextBlock !== prevBlock || nextPx !== prevPx) {
        if (prevBlock && prevBlock !== nextBlock && prevBlock.style.marginTop) {
          prevBlock.style.removeProperty("margin-top");
        }
        if (nextBlock && nextPx > 0) {
          nextBlock.style.marginTop = `${nextPx}px`;
        } else if (prevBlock?.style.marginTop) {
          prevBlock.style.removeProperty("margin-top");
        }
        keepShift.set(el, { block: nextBlock, px: nextPx, delta: nextDelta, baseMargin: nextBaseMargin });
      }

      // Compute below-fold target directly from the already-measured rects (avoids a second forced layout).
      const checkFold = fold - 4;
      let target: HTMLElement | null = null;
      let label = "";
      for (const h of heads) {
        const finalTop = h.naturalTop + (nextIdx !== -1 && h.idx >= nextIdx ? nextDelta : 0);
        if (finalTop >= checkFold) {
          target = h.block;
          label = h.label;
          break;
        }
      }
      updateBelow(target, label);
    };
    // Once a frame, after the browser lays out anyway: placed at once on every change of the sidebar (an unread count,
    // a presence dot) and checked on every scroll event, it forced the page's layout two times each.
    let frame = 0;
    let wants: "place" | "check" | null = null;
    const later = (what: "place" | "check") => {
      if (wants !== "place") wants = what;
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          const run = wants;
          wants = null;
          if (run === "place") place();
          else if (run === "check") check();
        });
    };
    later("place");
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => later("place"));
    ro?.observe(el);
    for (const child of Array.from(el.children)) ro?.observe(child);
    const scrolled = () => later("check");
    el.addEventListener("scroll", scrolled, { passive: true });
    return () => {
      if (frame) cancelAnimationFrame(frame);
      ro?.disconnect();
      el.removeEventListener("scroll", scrolled);
    };
  }, [ref, parts, ...deps]);
  return below;
}
