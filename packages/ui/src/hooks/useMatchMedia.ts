import { useCallback, useSyncExternalStore } from "react";

/** A touch screen: the main pointer is a finger. */
export const TOUCH = "(pointer: coarse)";

/** A screen whose main pointer can't rest over anything (a phone, a tablet): no hover, so no tooltip shows. */
export const HOVERLESS = "(hover: none)";

/** Whether the person asked for reduced motion. */
export const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

function queryMediaList(query: string): MediaQueryList | null {
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") return window.matchMedia(query);
  if (typeof globalThis.matchMedia === "function") return globalThis.matchMedia(query);
  return null;
}

/** Whether `query` (a CSS media query) matches at this moment. */
export const matchesNow = (query: string) => queryMediaList(query)?.matches ?? false;

interface MediaStore {
  list: MediaQueryList;
  listeners: Set<() => void>;
  onChange: () => void;
}

const stores = new Map<string, MediaStore>();

const getServerSnapshot = () => false;

function subscribeMedia(query: string, listener: () => void): () => void {
  let store = stores.get(query);
  if (!store) {
    const list = queryMediaList(query);
    if (!list) return () => {};
    const listeners = new Set<() => void>();
    const onChange = () => {
      for (const fn of listeners) fn();
    };
    list.addEventListener?.("change", onChange);
    store = { list, listeners, onChange };
    stores.set(query, store);
  }
  store.listeners.add(listener);
  return () => {
    const current = stores.get(query);
    if (!current) return;
    current.listeners.delete(listener);
    if (current.listeners.size === 0) {
      current.list.removeEventListener?.("change", current.onChange);
      stores.delete(query);
    }
  };
}

/** Whether `query` (a CSS media query) matches now, sharing one `MediaQueryList` listener per query string. */
export function useMatchMedia(query: string) {
  const subscribe = useCallback((onStoreChange: () => void) => subscribeMedia(query, onStoreChange), [query]);
  const getSnapshot = useCallback(() => stores.get(query)?.list.matches ?? matchesNow(query), [query]);
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
