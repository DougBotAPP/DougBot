import { useEffect } from "react";

/**
 * When the control that had the focus inside `#scopeId` goes away (its row was taken off or removed), the focus moves
 * to the first of `homeIds` still on the page (a heading, made focusable) instead of falling to the page itself.
 */
export function useFocusHome(scopeId: string, homeIds: readonly string[]) {
  const homes = homeIds.join(" ");
  useEffect(() => {
    let last: Element | null = null;
    let observed: Element | null = null;
    const stopWatching = () => {
      if (!observed) return;
      watch.disconnect();
      observed = null;
    };
    const startWatching = (scope: Element) => {
      if (observed === scope) return;
      watch.disconnect();
      watch.observe(scope, { childList: true, subtree: true });
      observed = scope;
    };
    const restoreHome = () => {
      if (!last || last.isConnected) return;
      const active = document.activeElement;
      if (active && active !== document.body) return;
      last = null;
      stopWatching();
      for (const id of homes.split(" ")) {
        const home = document.getElementById(id);
        if (!home) continue;
        if (!home.hasAttribute("tabindex")) home.tabIndex = -1;
        home.focus();
        return;
      }
    };
    const watch = new MutationObserver(() => {
      if (!last) {
        stopWatching();
        return;
      }
      restoreHome();
    });
    const focused = (e: FocusEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      const scope = document.getElementById(scopeId);
      if (target && scope?.contains(target)) {
        last = target;
        startWatching(scope);
      } else if (!target?.closest("[role='dialog'], [role='alertdialog']")) {
        // A dialog opened from the row keeps it: its row may go while the dialog is open, and closing it comes back here.
        last = null;
        stopWatching();
      }
    };
    const blurred = (e: FocusEvent) => {
      if (!last || e.relatedTarget !== null) return;
      // When a dialog closes after removing the originating row, focus falls to document.body without mutating #scopeId.
      queueMicrotask(restoreHome);
    };
    document.addEventListener("focusin", focused);
    document.addEventListener("focusout", blurred);
    return () => {
      document.removeEventListener("focusin", focused);
      document.removeEventListener("focusout", blurred);
      last = null;
      stopWatching();
    };
  }, [scopeId, homes]);
}
