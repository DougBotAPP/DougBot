import { useSyncExternalStore } from "react";

/** A touch screen: the main pointer is a finger. */
export const TOUCH = "(pointer: coarse)";

/** A screen whose main pointer can't rest over anything (a phone, a tablet): no hover, so no tooltip shows. */
export const HOVERLESS = "(hover: none)";

/** Whether `query` (a CSS media query) matches at this moment. */
export const matchesNow = (query: string) =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches;

interface MediaStore {
  list: MediaQueryList;
  listeners: Set<() => void>;
  onChange: () => void;
}

const stores = new Map<string, MediaStore>();

function subscribeMedia(query: string, listener: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  let store = stores.get(query);
  if (!store) {
    const list = window.matchMedia(query);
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
  return useSyncExternalStore(
    (onStoreChange) => subscribeMedia(query, onStoreChange),
    () => stores.get(query)?.list.matches ?? matchesNow(query),
    () => false,
  );
}
