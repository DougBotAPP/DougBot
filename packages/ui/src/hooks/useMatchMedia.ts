import { useSyncExternalStore } from "react";
import { BoundedMap } from "../bounded-map";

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

interface MediaBinding {
  subscribe: (onStoreChange: () => void) => () => void;
  getSnapshot: () => boolean;
}

const stores = /* @__PURE__ */ new Map<string, MediaStore>();
const bindings = /* @__PURE__ */ new BoundedMap<string, MediaBinding>(64);
const serverSnapshot = () => false;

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

function bindingFor(query: string): MediaBinding {
  let binding = bindings.get(query);
  if (!binding) {
    binding = {
      subscribe: (onStoreChange) => subscribeMedia(query, onStoreChange),
      getSnapshot: () => stores.get(query)?.list.matches ?? matchesNow(query),
    };
    bindings.set(query, binding);
  }
  return binding;
}

/** Whether `query` (a CSS media query) matches now, sharing one `MediaQueryList` listener per query string. */
export function useMatchMedia(query: string) {
  const binding = bindingFor(query);
  return useSyncExternalStore(binding.subscribe, binding.getSnapshot, serverSnapshot);
}
