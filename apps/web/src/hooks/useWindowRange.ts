import { type RefObject, useEffect, useRef, useState } from "react";

const DEFAULT_THRESHOLD = 60;
const DEFAULT_OVERSCAN = 10;
const FALLBACK_VIEWPORT_HEIGHT = 900;

export interface WindowRangeOptions {
  /** Total number of items. */
  count: number;
  /** Estimated height of one visual row in px. */
  rowHeight: number;
  /** Lists with at most this many items render all items without windowing (default 60). */
  threshold?: number;
  /** Extra visual rows rendered above and below the viewport (default 10). */
  overscan?: number;
  /** Items per visual row (1 for lists, >1 for multi-column grids). */
  columns?: number;
  /** Minimum column track width + gap for auto-column grids (e.g. Drive grid). */
  minColumnWidth?: number;
  /** Grid column gap in px when `minColumnWidth` is used. */
  columnGap?: number;
}

export interface WindowRangeSlice {
  start: number;
  end: number;
  topPad: number;
  bottomPad: number;
  windowed: boolean;
}

export interface WindowRange<T extends HTMLElement = HTMLDivElement> extends WindowRangeSlice {
  ref: RefObject<T | null>;
}

/** Pure slice calculation for windowed lists and grids. */
export function computeWindowRange(
  count: number,
  rowHeight: number,
  scrollOffset: number,
  viewHeight: number,
  threshold = DEFAULT_THRESHOLD,
  overscan = DEFAULT_OVERSCAN,
  columns = 1,
): WindowRangeSlice {
  if (count <= threshold || rowHeight <= 0) {
    return { start: 0, end: count, topPad: 0, bottomPad: 0, windowed: false };
  }
  const cols = Math.max(1, Math.floor(columns));
  const totalRows = Math.ceil(count / cols);
  const vh = viewHeight > 0 ? viewHeight : FALLBACK_VIEWPORT_HEIGHT;
  const firstVisibleRow = Math.max(0, Math.floor(Math.max(0, scrollOffset) / rowHeight));
  const visibleRows = Math.max(1, Math.ceil(vh / rowHeight));
  const firstRow = Math.max(0, firstVisibleRow - overscan);
  const lastRow = Math.min(totalRows, firstVisibleRow + visibleRows + overscan);
  const start = Math.min(count, firstRow * cols);
  const end = Math.min(count, lastRow * cols);
  const topPad = firstRow * rowHeight;
  const bottomPad = Math.max(0, (totalRows - lastRow) * rowHeight);
  return { start, end, topPad, bottomPad, windowed: true };
}

function findScrollParent(el: HTMLElement): HTMLElement | null {
  let cur = el.parentElement;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const oy = getComputedStyle(cur).overflowY;
    if (oy === "auto" || oy === "scroll" || oy === "overlay") return cur;
    cur = cur.parentElement;
  }
  return null;
}

function estimateColumns(width: number, minColumnWidth: number, gap: number): number {
  if (width <= 0 || minColumnWidth <= 0) return 1;
  return Math.max(1, Math.floor((width + gap) / (minColumnWidth + gap)));
}

function hasLayoutEngine(): boolean {
  if (typeof document === "undefined") return false;
  const de = document.documentElement;
  return Boolean(de && (de.clientHeight > 0 || de.clientWidth > 0));
}

/**
 * Lightweight list/grid windowing for large collections (`count > threshold`): computes the visible slice synchronously
 * on first render so initial mount never builds hundreds of off-screen rows, then tracks the nearest scrollable
 * ancestor (or window) on scroll/resize with rAF throttling and row-quantized state updates. In layout-less DOM
 * environments (SSR / happy-dom where `documentElement.clientHeight === 0`), windowing disables itself cleanly.
 */
export function useWindowRange<T extends HTMLElement = HTMLDivElement>({
  count,
  rowHeight,
  threshold = DEFAULT_THRESHOLD,
  overscan = DEFAULT_OVERSCAN,
  columns = 1,
  minColumnWidth,
  columnGap = 0,
}: WindowRangeOptions): WindowRange<T> {
  const ref = useRef<T | null>(null);
  const canWindow = hasLayoutEngine();
  const active = canWindow && count > threshold && rowHeight > 0;
  const [metrics, setMetrics] = useState(() => ({
    offset: 0,
    vh: typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : FALLBACK_VIEWPORT_HEIGHT,
    cols: columns,
  }));

  useEffect(() => {
    if (!active) return;
    const el = ref.current;
    if (!el) return;
    const scroller = findScrollParent(el);
    let raf = 0;

    const measure = () => {
      raf = 0;
      const rect = el.getBoundingClientRect();
      let relTop: number;
      let rawVh: number;
      if (scroller) {
        const sRect = scroller.getBoundingClientRect();
        rawVh = scroller.clientHeight || sRect.height || window.innerHeight || FALLBACK_VIEWPORT_HEIGHT;
        relTop = rect.top - sRect.top;
      } else {
        rawVh = window.innerHeight || FALLBACK_VIEWPORT_HEIGHT;
        relTop = rect.top;
      }
      const rawOffset = Math.max(0, -relTop);
      const quantOffset = Math.floor(rawOffset / rowHeight) * rowHeight;
      const quantVh = Math.max(rowHeight, Math.ceil(rawVh / rowHeight) * rowHeight);
      const nextCols = minColumnWidth
        ? estimateColumns(el.clientWidth || rect.width, minColumnWidth, columnGap)
        : columns;
      setMetrics((prev) =>
        prev.offset === quantOffset && prev.vh === quantVh && prev.cols === nextCols
          ? prev
          : { offset: quantOffset, vh: quantVh, cols: nextCols },
      );
    };

    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };

    measure();
    scroller?.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule, { passive: true });
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    if (scroller) ro?.observe(scroller);
    if (minColumnWidth) ro?.observe(el);

    return () => {
      if (raf) cancelAnimationFrame(raf);
      scroller?.removeEventListener("scroll", schedule);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      ro?.disconnect();
    };
  }, [active, rowHeight, columns, minColumnWidth, columnGap]);

  if (!canWindow) {
    return { ref, start: 0, end: count, topPad: 0, bottomPad: 0, windowed: false };
  }
  const effectiveCols = minColumnWidth ? metrics.cols : columns;
  const slice = computeWindowRange(count, rowHeight, metrics.offset, metrics.vh, threshold, overscan, effectiveCols);
  return { ref, ...slice };
}
