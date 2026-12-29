/**
 * The avatars' motion off screen (docs/adr/doug-0084-avatar-motion.md): one observer for every moving face on the
 * page, which marks a face out of sight with `data-offscreen`, and the CSS pauses its loops there. No state, no render:
 * the attribute is set on the element itself, so a list of fifty faces costs one `observe` each and nothing per frame.
 */
let observer: IntersectionObserver | null | undefined;
let watches = new WeakMap<Element, (near: boolean | undefined) => void>();

function shared(): IntersectionObserver | null {
  if (observer !== undefined) return observer;
  observer =
    typeof IntersectionObserver === "undefined"
      ? null
      : new IntersectionObserver(
          (entries) => {
            for (const e of entries) watches.get(e.target)?.(e.isIntersecting);
          },
          // A little past the edges, so a face scrolled in is already moving when it shows.
          { rootMargin: "64px" },
        );
  return observer;
}

/** Forgets the shared observer, so a test can install its own `IntersectionObserver` first. */
export function resetAvatarMotion(): void {
  watches = new WeakMap();
  observer?.disconnect();
  observer = undefined;
}

/** Late intersections and cleanups must not change a row after unmount. */
function watch(el: Element, near: (visible: boolean | undefined) => void) {
  watches.get(el)?.(undefined);
  const io = shared();
  watches.set(el, near);
  if (io) io.observe(el);
  else near(true);
  return () => {
    if (watches.get(el) !== near) return;
    watches.delete(el);
    io?.unobserve(el);
    near(undefined);
  };
}

export function watchAvatarMotion(el: Element): () => void {
  return watch(el, (near) => el.toggleAttribute("data-offscreen", near === false));
}

/** Queue a 3D portrait only near the viewport. A row scrolled past can leave the queue before it draws. */
export function watchPortrait(el: Element, request: () => () => void): () => void {
  let stop: (() => void) | undefined;
  return watch(el, (near) => {
    if (near) stop ??= request();
    else {
      stop?.();
      stop = undefined;
    }
  });
}

/**
 * A picture that fades in once it is decoded (`data-loaded`), over what stood before it. One already in the cache is
 * there at once: no fade over a face seen a moment ago.
 */
export function markLoaded(img: HTMLImageElement | null): void {
  if (img?.complete && img.naturalWidth > 0) img.setAttribute("data-loaded", "");
}
