/*
 * Scrollers whose thumb shows only while they move (lab.css): one listener on the document marks the scroller with
 * `data-scrolling` while it scrolls and a moment after, and the stylesheet hides the thumb without it. An attribute,
 * not a `:hover`, since Chrome repaints a scrollbar when its element's style changes (layout.css's scroll-thumb rule).
 *
 * The same listener setup also tracks keyboard focus (`data-scroll-focus`) on scrolling columns so layout.css never
 * attaches `:has(:focus-visible…)` to `.shell__main` or other high-level scroll ancestors.
 */
const SHOWS_WHILE_SCROLLING = ".dm-side__scroll";
const LINGER_MS = 700;
const SCROLL_COLUMNS =
  ".sidebar__scroll, .shell__main, .shell__main .page-split > *, .issues-col > .issues-col__cards, .members-side, .dm-side__scroll, .thread-panel__page, .wiki-nav, .wiki__center, .cal-side, .cal-agenda, .cal-week__scroll, .onb";
const TEXT_FIELD = "textarea, input, [contenteditable]";

function isKeyboardFocusVisible(el: Element): boolean {
  if (el.matches(TEXT_FIELD)) return false;
  try {
    return el.matches(":focus-visible");
  } catch {
    return !document.documentElement.hasAttribute("data-pointer");
  }
}

export function installScrollingMark() {
  const timers = new WeakMap<Element, number>();
  const focusedColumns: Element[] = [];
  const clearScrollFocus = () => {
    for (const col of focusedColumns) col.removeAttribute("data-scroll-focus");
    focusedColumns.length = 0;
  };
  document.addEventListener(
    "scroll",
    (e) => {
      const el = e.target;
      if (!(el instanceof Element) || !el.matches(SHOWS_WHILE_SCROLLING)) return;
      el.setAttribute("data-scrolling", "");
      const before = timers.get(el);
      if (before !== undefined) window.clearTimeout(before);
      timers.set(
        el,
        window.setTimeout(() => el.removeAttribute("data-scrolling"), LINGER_MS),
      );
    },
    { capture: true, passive: true },
  );
  document.addEventListener(
    "focusin",
    (e) => {
      clearScrollFocus();
      const target = e.target;
      if (!(target instanceof Element) || !isKeyboardFocusVisible(target)) return;
      for (let el: Element | null = target; el; el = el.parentElement) {
        if (el.matches(SCROLL_COLUMNS)) {
          el.setAttribute("data-scroll-focus", "");
          focusedColumns.push(el);
        }
      }
    },
    true,
  );
  document.addEventListener(
    "focusout",
    (e) => {
      if (!(e as FocusEvent).relatedTarget) clearScrollFocus();
    },
    true,
  );
  document.addEventListener("pointerdown", clearScrollFocus, true);
}
