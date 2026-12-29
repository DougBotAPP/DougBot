import { type RefCallback, useCallback, useEffect, useRef, useState } from "react";

/** An element's size in page pixels, kept up to date (0×0 until measured, and where nothing is laid out). */
export function useBoxSize<T extends HTMLElement>(): [RefCallback<T>, { w: number; h: number }] {
  const [el, setEl] = useState<T | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const last = useRef(size);
  useEffect(() => {
    if (!el) return;
    let raf = 0;
    let pending: { w: number; h: number } | null = null;
    const apply = (w: number, h: number) => {
      if (w === last.current.w && h === last.current.h) return;
      last.current = { w, h };
      setSize({ w, h });
    };
    apply(el.clientWidth, el.clientHeight);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[entries.length - 1]?.contentRect;
      pending = rect ? { w: rect.width, h: rect.height } : null;
      if (typeof requestAnimationFrame !== "function") {
        const next = pending ?? { w: el.clientWidth, h: el.clientHeight };
        pending = null;
        apply(next.w, next.h);
        return;
      }
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const next = pending ?? { w: el.clientWidth, h: el.clientHeight };
        pending = null;
        apply(next.w, next.h);
      });
    });
    ro.observe(el);
    return () => {
      if (raf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [el]);
  const ref = useCallback((node: T | null) => setEl(node), []);
  return [ref, size];
}
