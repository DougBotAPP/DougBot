/** What marks a kept conversation that isn't on screen, on each of its own top-level nodes. */
export const KEPT_AWAY = "[data-kept-away]";

/** The first element in the page that matches and is on screen: never one of a conversation kept away. */
export function onScreen<T extends Element = HTMLElement>(selector: string): T | null {
  for (const el of document.querySelectorAll<T>(selector)) if (!el.closest(KEPT_AWAY)) return el;
  return null;
}
