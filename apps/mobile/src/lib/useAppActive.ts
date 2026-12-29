import { useEffect, useState } from "react";
import { AppState } from "react-native";

let current = AppState.currentState === "active";
const listeners = new Set<(active: boolean) => void>();
let sub: { remove: () => void } | null = null;

function setActive(next: boolean) {
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener(next);
}

/** Shared native `AppState` subscription: N screens share 1 listener and tear it down when the last unmounts. */
export function subscribeAppActive(listener: (active: boolean) => void): () => void {
  listeners.add(listener);
  if (!sub) {
    current = AppState.currentState === "active";
    sub = AppState.addEventListener("change", (s) => setActive(s === "active"));
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      sub?.remove();
      sub = null;
    }
  };
}

/** Whether the app is in front: a stream the person can't see is let go. */
export function useAppActive() {
  const [active, setLocal] = useState(AppState.currentState === "active");
  useEffect(() => {
    const unsubscribe = subscribeAppActive(setLocal);
    setLocal(current);
    return unsubscribe;
  }, []);
  return active;
}
