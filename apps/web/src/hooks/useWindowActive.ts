import { useSyncExternalStore } from "react";

const active = () => document.visibilityState === "visible" && document.hasFocus();
const pageShown = () => document.visibilityState !== "hidden";
const alwaysTrue = () => true;

const activeListeners = new Set<() => void>();
const notifyActive = () => {
  for (const listener of activeListeners) listener();
};

function subscribeActive(changed: () => void) {
  activeListeners.add(changed);
  if (activeListeners.size === 1) {
    window.addEventListener("focus", notifyActive);
    window.addEventListener("blur", notifyActive);
    document.addEventListener("visibilitychange", notifyActive);
  }
  return () => {
    activeListeners.delete(changed);
    if (activeListeners.size === 0) {
      window.removeEventListener("focus", notifyActive);
      window.removeEventListener("blur", notifyActive);
      document.removeEventListener("visibilitychange", notifyActive);
    }
  };
}

const visibleListeners = new Set<() => void>();
const notifyVisible = () => {
  for (const listener of visibleListeners) listener();
};

function subscribeVisible(changed: () => void) {
  visibleListeners.add(changed);
  if (visibleListeners.size === 1) {
    document.addEventListener("visibilitychange", notifyVisible);
  }
  return () => {
    visibleListeners.delete(changed);
    if (visibleListeners.size === 0) {
      document.removeEventListener("visibilitychange", notifyVisible);
    }
  };
}

/** The person is on this tab now: it shows, and its window has the focus. */
export const useWindowActive = () => useSyncExternalStore(subscribeActive, active, alwaysTrue);

/** This tab shows (focused or not): a hidden tab keeps no stream of a screen open (ADR 0058 §7). */
export const usePageVisible = () => useSyncExternalStore(subscribeVisible, pageShown, alwaysTrue);
