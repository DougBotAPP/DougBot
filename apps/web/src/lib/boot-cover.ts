/** What the app shows that is not yet its own: the workspace's opening, still waiting on the session. */
const NOT_YET = ".sky-boot";

/** Whether the app has drawn something of its own in `root`. */
export const appDrawn = (root: Element) => root.childElementCount > 0 && !root.querySelector(NOT_YET);

const coverRemovedListeners = new Set<() => void>();

function notifyCoverRemoved() {
  if (coverRemovedListeners.size === 0) return;
  const listeners = [...coverRemovedListeners];
  coverRemovedListeners.clear();
  for (const listener of listeners) listener();
}

/** Runs `cb` once the initial `body > .boot` cover has been lifted (or immediately when absent). */
export function onBootCoverRemoved(cb: () => void): () => void {
  if (typeof document === "undefined" || !document.querySelector("body > .boot")) {
    cb();
    return () => {};
  }
  coverRemovedListeners.add(cb);
  return () => {
    coverRemovedListeners.delete(cb);
  };
}

/** Remove the placeholder in the same frame as the first screen, without forcing a layout or drawing both layers. */
export function holdBootCover(root: HTMLElement, frame: (run: () => void) => void = requestAnimationFrame): () => void {
  const cover = root.ownerDocument.querySelector<HTMLElement>("body > .boot");
  if (!cover) {
    notifyCoverRemoved();
    return () => {};
  }
  // Errors after this point belong to the app (index.html's `failed`).
  cover.dataset.held = "";
  let lifted = false;
  const lift = () => {
    if (lifted) return;
    lifted = true;
    observer.disconnect();
    if (cover.querySelector(".boot__box")) return;
    cover.remove();
    notifyCoverRemoved();
  };
  let scheduled = false;
  const observer = new MutationObserver(() => {
    if (scheduled) return;
    scheduled = true;
    frame(() => {
      scheduled = false;
      if (appDrawn(root)) lift();
    });
  });
  observer.observe(root, { childList: true, subtree: true });
  return lift;
}
