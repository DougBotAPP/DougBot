import { useCallback, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo } from "react-native";

/** Whether a screen reader is on, followed once for the whole app. */
let reading = false;
let following = false;
const listeners = new Set<() => void>();
function follow(listener: () => void) {
  listeners.add(listener);
  if (!following) {
    following = true;
    const set = (on: boolean) => {
      if (on === reading) return;
      reading = on;
      for (const l of listeners) l();
    };
    void AccessibilityInfo.isScreenReaderEnabled().then(set, () => {});
    AccessibilityInfo.addEventListener("screenReaderChanged", set);
  }
  return () => {
    listeners.delete(listener);
  };
}

const isReading = () => reading;

/**
 * Whether a row's native menu is drawn: from the first touch on the row (put `hold` on `onTouchStart`), or from the
 * start with a screen reader on, which opens a menu with no touch. iOS reads a menu's actions only as it opens it,
 * about half a second after the finger lands, so a list draws none of them until then.
 */
export function useHeldMenu(): [boolean, () => void] {
  const spoken = useSyncExternalStore(follow, isReading, isReading);
  const [touched, setTouched] = useState(false);
  const hold = useCallback(() => setTouched(true), []);
  return [touched || spoken, hold];
}
