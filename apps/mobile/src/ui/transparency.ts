import { useEffect, useState } from "react";
import { AccessibilityInfo, Platform } from "react-native";
import { CALM } from "./calm";

/** Reduce Transparency (iOS): our own glass layers go solid, as the system's do; always solid while `CALM`. */
export function useReducedTransparency(): boolean {
  const [on, setOn] = useState(CALM);
  useEffect(() => {
    if (CALM) return;
    let alive = true;
    AccessibilityInfo.isReduceTransparencyEnabled?.()
      .then((v) => {
        if (alive) setOn(v);
      })
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener("reduceTransparencyChanged", setOn);
    return () => {
      alive = false;
      sub.remove();
    };
  }, []);
  return on;
}

/** Real blur only where it is cheap and wanted: iOS, transparency not reduced. Android gets the opaque tint. */
export const blurHere = (reducedTransparency: boolean) => Platform.OS === "ios" && !reducedTransparency;
