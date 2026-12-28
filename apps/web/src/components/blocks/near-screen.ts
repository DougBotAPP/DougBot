import { useEffect, useRef, useState } from "react";

interface PoolEntry {
  ctor: typeof IntersectionObserver;
  observer: IntersectionObserver;
  listeners: Map<Element, (near: boolean) => void>;
}

const pool = new Map<number, PoolEntry>();

function observe(margin: number, el: Element, onChange: (near: boolean) => void): () => void {
  const Ctor = IntersectionObserver;
  let entry = pool.get(margin);
  if (!entry || entry.ctor !== Ctor) {
    const listeners = new Map<Element, (near: boolean) => void>();
    const observer = new Ctor(
      (entries) => {
        for (const item of entries) listeners.get(item.target)?.(item.isIntersecting);
      },
      { rootMargin: `${margin}px 0px` },
    );
    entry = { ctor: Ctor, observer, listeners };
    pool.set(margin, entry);
  }
  const active = entry;
  active.listeners.set(el, onChange);
  active.observer.observe(el);
  return () => {
    active.observer.unobserve(el);
    active.listeners.delete(el);
    if (active.listeners.size === 0) {
      active.observer.disconnect();
      if (pool.get(margin) === active) pool.delete(margin);
    }
  };
}

/** Close to the viewport, with room to spare: a long conversation keeps only the frames near what is on screen. */
export function useNearScreen<T extends HTMLElement>(margin = 600) {
  const ref = useRef<T>(null);
  const [near, setNear] = useState(typeof IntersectionObserver !== "function");
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver !== "function") return;
    return observe(margin, el, setNear);
  }, [margin]);
  return { ref, near };
}
