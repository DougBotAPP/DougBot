export type Theme = "light" | "dark";

/** On <html> while the theme changes: tokens.css turns every transition off under it. */
export const THEME_SWITCHING_ATTR = "data-theme-switching";

/**
 * Sets `data-theme` on <html> in one frame. Every control eases its color, background and shadow on hover at its own
 * speed, so a theme change under live transitions left buttons and rows fading for ~180 ms while the page around them
 * had already flipped. Transitions are held off for the two frames the new tokens take to paint.
 */
export function switchTheme(theme: Theme, root: HTMLElement = document.documentElement) {
  if (root.dataset.theme === theme) return;
  root.setAttribute(THEME_SWITCHING_ATTR, "");
  root.dataset.theme = theme;
  const release = () => root.removeAttribute(THEME_SWITCHING_ATTR);
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => requestAnimationFrame(release));
  else setTimeout(release, 0);
}

const themeListeners = new Set<() => void>();
let themeObserver: MutationObserver | null = null;
let observedRoot: HTMLElement | null = null;

/** Calls `redraw` in the same frame `data-theme` changes on <html>; returns the cleanup. */
export function onThemeChange(redraw: () => void): () => void {
  if (typeof MutationObserver === "undefined" || typeof document === "undefined") return () => {};
  themeListeners.add(redraw);
  const root = document.documentElement;
  if (!themeObserver || observedRoot !== root) {
    themeObserver?.disconnect();
    observedRoot = root;
    themeObserver = new MutationObserver(() => {
      for (const fn of [...themeListeners]) fn();
    });
    themeObserver.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
  }
  return () => {
    themeListeners.delete(redraw);
    if (themeListeners.size === 0 && themeObserver) {
      themeObserver.disconnect();
      themeObserver = null;
      observedRoot = null;
    }
  };
}
