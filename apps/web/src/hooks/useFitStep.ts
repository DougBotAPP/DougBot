import { type RefObject, useLayoutEffect, useRef, useState } from "react";

/**
 * Which of `steps` forms of a one-line text fits its box, the longest first: it steps down before paint while the
 * text runs past its box (`part`, a selector inside `ref`, or `ref` itself), and starts over when `key` (the text) or
 * the box's width grows. When the box shrinks, it checks only from the current step down instead of bouncing back to 0.
 * A form that still doesn't fit is the last one.
 */
export function useFitStep(ref: RefObject<HTMLElement | null>, steps: number, key: string, part?: string): number {
  const [state, setState] = useState({ key, step: 0 });
  const [resizeTick, setResizeTick] = useState(0);
  if (state.key !== key) setState({ key, step: 0 });
  const step = state.key === key ? state.step : 0;
  const stepRef = useRef(step);
  const stepsRef = useRef(steps);
  useLayoutEffect(() => {
    stepRef.current = step;
    stepsRef.current = steps;
    // Re-measure after a container resize even when `step` did not change.
    void resizeTick;
    const box = ref.current;
    const el = part && box ? box.querySelector(part) : box;
    if (el && step < steps - 1 && el.scrollWidth > el.clientWidth + 0.5) setState({ key, step: step + 1 });
  }, [ref, steps, key, part, step, resizeTick]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let width = el.clientWidth;
    const observer = new ResizeObserver((entries) => {
      const nextWidth = entries?.[0]?.contentRect ? Math.round(entries[0].contentRect.width) : el.clientWidth;
      if (nextWidth === width) return;
      const grew = nextWidth > width;
      width = nextWidth;
      if (grew) {
        if (stepRef.current === 0) return;
        setState((s) => (s.step === 0 ? s : { ...s, step: 0 }));
      } else if (stepRef.current >= stepsRef.current - 1) {
        return;
      }
      setResizeTick((n) => n + 1);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return Math.min(step, steps - 1);
}
