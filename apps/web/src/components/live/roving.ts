import { type RefObject, useEffect } from "react";

/**
 * One tab stop for a toolbar (`role="toolbar"`), moved with ←, →, Home and End (WAI-ARIA's toolbar pattern): the
 * button that last had the focus keeps the stop, disabled ones are skipped, and buttons that come and go (the text
 * group while a box is open) never leave it without one.
 */
export function useRoving(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let list: HTMLElement[] = [];
    let stop: HTMLElement | undefined;
    function rebuild() {
      if (!el) return;
      list = [...el.querySelectorAll<HTMLElement>("button, [role='button']")].filter(
        (b) => !(b as HTMLButtonElement).disabled && b.closest("[role='toolbar']") === el,
      );
      const active = document.activeElement as HTMLElement;
      if (list.includes(active)) stop = active;
      else if (!stop || !list.includes(stop)) stop = list[0];
      for (const b of list) {
        const index = b === stop ? 0 : -1;
        if (b.tabIndex !== index) b.tabIndex = index;
      }
    }
    const watch = new MutationObserver(rebuild);
    watch.observe(el, { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled", "role"] });
    rebuild();
    // A command can change the toolbar and move focus in the same task.
    const position = (target: EventTarget | null) => {
      if (watch.takeRecords().length) rebuild();
      return list.indexOf(target as HTMLElement);
    };
    const onFocus = (e: FocusEvent) => {
      const at = position(e.target);
      const current = list[at];
      if (!current || current === stop) return;
      if (stop) stop.tabIndex = -1;
      current.tabIndex = 0;
      stop = current;
    };
    const onKey = (e: KeyboardEvent) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      const at = position(document.activeElement);
      if (at < 0) return;
      e.preventDefault();
      const next =
        e.key === "Home"
          ? 0
          : e.key === "End"
            ? list.length - 1
            : (at + (e.key === "ArrowRight" ? 1 : -1) + list.length) % list.length;
      list[next]?.focus();
    };
    el.addEventListener("focusin", onFocus);
    el.addEventListener("keydown", onKey);
    return () => {
      watch.disconnect();
      el.removeEventListener("focusin", onFocus);
      el.removeEventListener("keydown", onKey);
    };
  }, [ref]);
}
