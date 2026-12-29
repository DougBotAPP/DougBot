/**
 * The avatars' motion off screen (docs/adr/doug-0084-avatar-motion.md): one observer for every moving face on the
 * page, which marks a face out of sight with `data-offscreen`, and the CSS pauses its loops there. No state, no render:
 * the attribute is set on the element itself, so a list of fifty faces costs one `observe` each and nothing per frame.
 */
let observer: IntersectionObserver | null | undefined;
const portraits = /* @__PURE__ */ new WeakMap<Element, (near: boolean) => void>();

function shared(): IntersectionObserver | null {
  if (observer !== undefined) return observer;
  observer =
    typeof IntersectionObserver === "undefined"
      ? null
      : new IntersectionObserver(
          (entries) => {
            for (const e of entries) {
              const portrait = portraits.get(e.target);
              if (portrait) portrait(e.isIntersecting);
              else e.target.toggleAttribute("data-offscreen", !e.isIntersecting);
            }
          },
          // A little past the edges, so a face scrolled in is already moving when it shows.
          { rootMargin: "64px" },
        );
  return observer;
}

/** Forgets the shared observer, so a test can install its own `IntersectionObserver` first. */
export function resetAvatarMotion(): void {
  observer?.disconnect();
  observer = undefined;
}

/** Watches `el` until the returned function is called. */
export function watchAvatarMotion(el: Element): () => void {
  const io = shared();
  if (!io) return () => {};
  io.observe(el);
  return () => {
    io.unobserve(el);
    el.removeAttribute("data-offscreen");
  };
}

/** Queue a 3D portrait only near the viewport. A row scrolled past can leave the queue before it draws. */
export function watchPortrait(el: Element, request: () => () => void): () => void {
  const io = shared();
  if (!io) return request();
  let stop: (() => void) | undefined;
  portraits.set(el, (near) => {
    if (near) stop ??= request();
    else {
      stop?.();
      stop = undefined;
    }
  });
  io.observe(el);
  return () => {
    io.unobserve(el);
    portraits.delete(el);
    stop?.();
  };
}

/**
 * A picture that fades in once it is decoded (`data-loaded`), over what stood before it. One already in the cache is
 * there at once: no fade over a face seen a moment ago.
 */
export function markLoaded(img: HTMLImageElement | null): void {
  if (img?.complete && img.naturalWidth > 0) img.setAttribute("data-loaded", "");
}
