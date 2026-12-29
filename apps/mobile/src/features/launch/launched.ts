import { createSignal } from "@dougbot/client/lib/keyed-listeners";
import { useSyncExternalStore } from "react";

/**
 * Whether the launch splash has left. Screens under it wait for this before they take the keyboard: an
 * input focused on mount raised the keyboard over the splash, before its screen was in view.
 */
let launched = false;
const listeners = createSignal();

export function markLaunched(): void {
  if (launched) return;
  launched = true;
  listeners.notify();
}

export const useLaunched = (): boolean => useSyncExternalStore(listeners.subscribe, () => launched);
