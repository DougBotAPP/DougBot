import { type RefObject, useEffect, useRef, useState } from "react";

export interface WindowRangeInput {
  count: number;
  rowHeight: number;
  overscan: number;
  threshold: number;
  viewportHeight: number;
  visibleTop: number;
  visibleBottom: number;
  laidOut: boolean;
}

export interface WindowRange {
  start: number;
  end: number;
  topPx: number;
  bottomPx: number;
  windowed: boolean;
}

export type WindowSegment =
  | { kind: "spacer"; key: string; height: number }
  | { kind: "range"; start: number; end: number };

const DEFAULT_VIEWPORT_PX = 720;

/**
 * Pure visible-slice calculation for large lists and tables. Small lists (`count <= threshold`) render every item
 * with no spacers; unlaid-out environments (e.g. Happy DOM where container height is 0) render the initial viewport
 * slice so mounts stay bounded without collapsing to empty.
 */
export function computeWindowRange({
  count,
  rowHeight,
  overscan,
  threshold,
  viewportHeight,
  visibleTop,
  visibleBottom,
  laidOut,
}: WindowRangeInput): WindowRange {
  if (count <= 0) return { start: 0, end: 0, topPx: 0, bottomPx: 0, windowed: false };
  if (count <= threshold) return { start: 0, end: count, topPx: 0, bottomPx: 0, windowed: false };
  const safeRow = Math.max(1, rowHeight);
  if (!laidOut || viewportHeight <= 0) {
    const end = Math.min(count, Math.max(1, Math.ceil(DEFAULT_VIEWPORT_PX / safeRow) + overscan));
    return { start: 0, end, topPx: 0, bottomPx: Math.max(0, count - end) * safeRow, windowed: true };
  }
  const totalHeight = count * safeRow;
  const padPx = overscan * safeRow;
  if (visibleBottom < -padPx || visibleTop > totalHeight + padPx) {
    return { start: 0, end: 0, topPx: totalHeight, bottomPx: 0, windowed: true };
  }
  const start = Math.max(0, Math.floor(Math.max(0, visibleTop) / safeRow) - overscan);
  const end = Math.min(count, Math.ceil(Math.max(0, visibleBottom) / safeRow) + overscan);
  return {
    start,
    end,
    topPx: start * safeRow,
    bottomPx: Math.max(0, count - end) * safeRow,
    windowed: true,
  };
}

/**
 * Splits a windowed list into spacers and item index ranges while keeping any `pins` (e.g. an open inline comment
 * editor or deep-linked row) mounted at their proportional scroll offsets.
 */
export function windowSegments(
  count: number,
  start: number,
  end: number,
  rowHeight: number,
  pins?: readonly number[],
): WindowSegment[] {
  const safeRow = Math.max(1, rowHeight);
  const clampedStart = Math.max(0, Math.min(start, count));
  const clampedEnd = Math.max(clampedStart, Math.min(end, count));
  const extra = pins?.length
    ? [...new Set(pins)]
        .filter((p) => Number.isInteger(p) && p >= 0 && p < count && (p < clampedStart || p >= clampedEnd))
        .sort((a, b) => a - b)
    : [];

  const segments: WindowSegment[] = [];
  let cursor = 0;
  let spacerId = 0;
  const pushSpacer = (rows: number) => {
    if (rows > 0) segments.push({ kind: "spacer", key: `sp-${spacerId++}`, height: rows * safeRow });
  };

  for (const p of extra) {
    if (p < clampedStart) {
      pushSpacer(p - cursor);
      segments.push({ kind: "range", start: p, end: p + 1 });
      cursor = p + 1;
    }
  }
  pushSpacer(clampedStart - cursor);
  if (clampedEnd > clampedStart) {
    segments.push({ kind: "range", start: clampedStart, end: clampedEnd });
  }
  cursor = clampedEnd;
  for (const p of extra) {
    if (p >= clampedEnd) {
      pushSpacer(p - cursor);
      segments.push({ kind: "range", start: p, end: p + 1 });
      cursor = p + 1;
    }
  }
  pushSpacer(count - cursor);
  return segments;
}

function findScrollParent(el: HTMLElement): HTMLElement | Window {
  for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    // Skip horizontal-only wrappers (CSS computes `overflow-y: auto` whenever `overflow-x: auto` is set, even with no
    // vertical height constraint, so `scrollHeight === clientHeight`).
    if ((oy === "auto" || oy === "scroll" || oy === "overlay") && p.scrollHeight > p.clientHeight + 1) return p;
  }
  return window;
}

export interface UseWindowRangeOptions {
  count: number;
  rowHeight: number;
  overscan?: number;
  threshold: number;
  containerRef: RefObject<HTMLElement | null>;
  /** True when `containerRef` itself is the scrolling element (e.g. `.artifact-table`, `.cnv-layers__list`). */
  selfScroll?: boolean;
  /** Height of a sticky header inside `containerRef` when `selfScroll` is true. */
  headerHeight?: number;
}

/**
 * Viewport-windows lists and tables larger than `threshold`. Lists at or under `threshold` attach no listeners and
 * render every item directly so small screens and DOM tests see identical markup.
 */
export function useWindowRange({
  count,
  rowHeight,
  overscan = 12,
  threshold,
  containerRef,
  selfScroll = false,
  headerHeight = 0,
}: UseWindowRangeOptions): WindowRange {
  const active = count > threshold;
  const safeRow = Math.max(1, rowHeight);
  const initialEnd = active ? Math.min(count, Math.max(1, Math.ceil(DEFAULT_VIEWPORT_PX / safeRow) + overscan)) : count;

  const [bounds, setBounds] = useState<{ start: number; end: number } | null>(null);
  const boundsRef = useRef<{ start: number; end: number } | null>(null);
  boundsRef.current = bounds;

  useEffect(() => {
    if (!active) {
      if (boundsRef.current !== null) {
        boundsRef.current = null;
        setBounds(null);
      }
      return;
    }
    const el = containerRef.current;
    if (!el) return;

    const scroller: HTMLElement | Window = selfScroll ? el : findScrollParent(el);
    let raf = 0;

    const measure = () => {
      raf = 0;
      const node = containerRef.current;
      if (!node) return;
      let viewportHeight = 0;
      let visibleTop = 0;
      let visibleBottom = 0;
      let laidOut = false;

      if (selfScroll) {
        viewportHeight = node.clientHeight;
        if (viewportHeight > 0) {
          laidOut = true;
          visibleTop = Math.max(0, node.scrollTop - headerHeight);
          visibleBottom = Math.max(0, node.scrollTop + viewportHeight - headerHeight);
        }
      } else if (scroller === window) {
        viewportHeight = window.innerHeight;
        const rect = node.getBoundingClientRect();
        if (viewportHeight > 0 && (rect.width > 0 || rect.height > 0)) {
          laidOut = true;
          visibleTop = -rect.top;
          visibleBottom = viewportHeight - rect.top;
        }
      } else {
        const sEl = scroller as HTMLElement;
        viewportHeight = sEl.clientHeight;
        const sRect = sEl.getBoundingClientRect();
        const lRect = node.getBoundingClientRect();
        if (viewportHeight > 0 && (lRect.width > 0 || lRect.height > 0)) {
          laidOut = true;
          visibleTop = sRect.top - lRect.top;
          visibleBottom = sRect.bottom - lRect.top;
        }
      }

      const next = computeWindowRange({
        count,
        rowHeight,
        overscan,
        threshold,
        viewportHeight,
        visibleTop,
        visibleBottom,
        laidOut,
      });
      const cur = boundsRef.current;
      if (!cur || next.start !== cur.start || next.end !== cur.end) {
        boundsRef.current = { start: next.start, end: next.end };
        setBounds({ start: next.start, end: next.end });
      }
    };

    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };

    measure();
    scroller.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule, { passive: true });
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    ro?.observe(el);
    if (!selfScroll && scroller !== window) ro?.observe(scroller as HTMLElement);

    return () => {
      if (raf) cancelAnimationFrame(raf);
      scroller.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      ro?.disconnect();
    };
  }, [active, count, rowHeight, overscan, threshold, containerRef, selfScroll, headerHeight]);

  if (!active) {
    return { start: 0, end: count, topPx: 0, bottomPx: 0, windowed: false };
  }
  const activeStart = bounds ? bounds.start : 0;
  const activeEnd = bounds ? bounds.end : initialEnd;
  const start = Math.max(0, Math.min(activeStart, count));
  const end = Math.max(start, Math.min(activeEnd, count));
  return {
    start,
    end,
    topPx: start * safeRow,
    bottomPx: Math.max(0, count - end) * safeRow,
    windowed: true,
  };
}
