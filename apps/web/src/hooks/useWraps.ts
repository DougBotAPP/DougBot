import { type RefObject, useLayoutEffect, useRef, useState } from "react";

const runsPastFirstLine = (el: HTMLElement) => {
  const line = Number.parseFloat(getComputedStyle(el).lineHeight);
  return line > 0 && el.clientHeight > line * 1.5;
};

/** Whether an element's text runs past its first line, read before new words paint and again as they reflow. */
export function useWraps(ref: RefObject<HTMLElement | null>) {
  const [wraps, setWraps] = useState(false);
  const last = useRef<{ el: HTMLElement | null; text: string | null }>({ el: null, text: null });
  // Read before paint when the node mounts or its text changes; skip unrelated parent re-renders where both stay equal.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const text = el.textContent;
    if (last.current.el === el && last.current.text === text) return;
    last.current = { el, text };
    setWraps(runsPastFirstLine(el));
  });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let lastW: number | null = null;
    let lastH: number | null = null;
    const observer = new ResizeObserver((entries) => {
      const rect = entries?.[0]?.contentRect;
      if (rect) {
        if (lastW === rect.width && lastH === rect.height) return;
        lastW = rect.width;
        lastH = rect.height;
      }
      last.current = { el, text: el.textContent };
      setWraps(runsPastFirstLine(el));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return wraps;
}
