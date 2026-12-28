import { type RefObject, useLayoutEffect, useState } from "react";

const faceCallbacks = /* @__PURE__ */ new WeakMap<Element, (width: number) => void>();
let faceObserver: ResizeObserver | null = null;

function sharedFaceObserver(): ResizeObserver | null {
  if (typeof ResizeObserver === "undefined") return null;
  if (faceObserver) return faceObserver;
  faceObserver = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const cb = faceCallbacks.get(entry.target);
      if (!cb) continue;
      const w = entry.contentBoxSize?.[0]?.inlineSize ?? entry.contentRect.width ?? 0;
      if (w > 0) cb(Math.round(w));
    }
  });
  return faceObserver;
}

/** Let layout finish for the whole conversation before sizing its faces, including cached portraits. */
export function useFaceWidth(box: RefObject<HTMLElement | null>) {
  const [width, setWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = sharedFaceObserver();
    if (!ro) {
      setWidth(el.clientWidth || null);
      return;
    }
    faceCallbacks.set(el, setWidth);
    ro.observe(el);
    return () => {
      faceCallbacks.delete(el);
      ro.unobserve(el);
    };
  }, [box]);
  return width;
}
