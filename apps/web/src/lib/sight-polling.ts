import { onSight, sight } from "@dougbot/ui/boot";
import { focusManager } from "@tanstack/react-query";

type Sight = ReturnType<typeof sight>;

/**
 * Binds TanStack Query polling (`focusManager.isFocused()`) to `watchSight` so `refetchInterval` pauses whenever the
 * user is `idle`, `away`, or `hidden` (ADR 0228), while decoupling `focusManager.onFocus()` refetch cascades from
 * non-visibility transitions (`idle -> present`, `away -> present`) so waking from 2-min idle or grazing a second
 * monitor never fires a spurious `readBoot({ force: true })` / `refetchOnWindowFocus` storm. Only returning to
 * `present` after `hidden` (visibility change) notifies React Query focus subscribers. Returns the cleanup callback.
 */
export function bindPollingToSight(): () => void {
  let manual: boolean | undefined;

  const prevIsFocused = Object.getOwnPropertyDescriptor(focusManager, "isFocused");
  const prevSetFocused = Object.getOwnPropertyDescriptor(focusManager, "setFocused");
  const baseSetFocused = focusManager.setFocused.bind(focusManager);

  let notifyFocus: (() => void) | null = null;
  focusManager.setEventListener((handleFocus) => {
    notifyFocus = () => handleFocus();
    return () => {
      notifyFocus = null;
    };
  });

  let current: Sight = sight();
  let wasHidden = current === "hidden";

  focusManager.isFocused = () => (manual !== undefined ? manual : current === "present");
  focusManager.setFocused = (focused?: boolean) => {
    manual = focused;
    baseSetFocused(focused);
  };

  const off = onSight((next) => {
    if (next === current) return;
    current = next;
    if (next === "hidden") {
      wasHidden = true;
      return;
    }
    if (next === "present" && wasHidden) {
      wasHidden = false;
      notifyFocus?.();
    }
  });

  return () => {
    off();
    if (prevIsFocused) Object.defineProperty(focusManager, "isFocused", prevIsFocused);
    else delete (focusManager as { isFocused?: unknown }).isFocused;
    if (prevSetFocused) Object.defineProperty(focusManager, "setFocused", prevSetFocused);
    else delete (focusManager as { setFocused?: unknown }).setFocused;
    focusManager.setEventListener((handleFocus) => {
      if (typeof window === "undefined" || !window.addEventListener) return;
      const listener = () => handleFocus();
      window.addEventListener("visibilitychange", listener, false);
      return () => {
        window.removeEventListener("visibilitychange", listener);
      };
    });
    focusManager.setFocused(undefined);
  };
}
