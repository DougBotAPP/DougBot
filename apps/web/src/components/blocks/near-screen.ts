import { useEffect, useRef, useState } from "react";

/** Close to the viewport, with room to spare: a long conversation keeps only the frames near what is on screen. */
export function useNearScreen<T extends HTMLElement>(margin = 600) {
  const ref = useRef<T>(null);
  const [near, setNear] = useState(typeof IntersectionObserver !== "function");
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver !== "function") return;
    const seen = new IntersectionObserver(([e]) => setNear(e?.isIntersecting ?? true), {
      rootMargin: `${margin}px 0px`,
    });
    seen.observe(el);
    return () => seen.disconnect();
  }, [margin]);
  return { ref, near };
}
