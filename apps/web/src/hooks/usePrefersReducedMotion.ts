import { simpleModeOf } from "@dougbot/client/lib/chat-look";
import { useEffect, useState } from "react";
import { useOrgIfAny } from "@/components/org-context";

const REDUCE = "(prefers-reduced-motion: reduce)";

const reducedNow = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(REDUCE).matches;

/** Whether the person asked for less motion (follows changes to the setting). */
export function usePrefersReducedMotion() {
  const simple = simpleModeOf(useOrgIfAny()?.org.chatPrefs);
  const [reduced, setReduced] = useState(reducedNow);
  useEffect(() => {
    if (simple || typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(REDUCE);
    const update = () => setReduced(query.matches);
    update();
    query.addEventListener?.("change", update);
    return () => query.removeEventListener?.("change", update);
  }, [simple]);
  return reduced || simple;
}
