import { useCallback, useSyncExternalStore } from "react";

/** A touch screen: the main pointer is a finger. */
export const TOUCH = "(pointer: coarse)";

/** A screen whose main pointer can't rest over anything (a phone, a tablet): no hover, so no tooltip shows. */
export const HOVERLESS = "(hover: none)";

/** Whether `query` (a CSS media query) matches at this moment. */
export const matchesNow = (query: string) =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches;

interface MediaQueryStore {
  mql: MediaQueryList;
  fn: typeof window.matchMedia;
  matches: boolean;
  subs: Set<() => void>;
  listening: boolean;
  onChange: () => void;
}

const stores = new Map<string, MediaQueryStore>();

function getStore(query: string): MediaQueryStore | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  const currentFn = window.matchMedia;
  const existing = stores.get(query);
  if (existing && existing.fn === currentFn) return existing;
  if (existing) {
    if (existing.listening) existing.mql.removeEventListener?.("change", existing.onChange);
    stores.delete(query);
  }
  const mql = currentFn.call(window, query);
  const subs = new Set<() => void>();
  const store: MediaQueryStore = {
    mql,
    fn: currentFn,
    matches: mql.matches,
    subs,
    listening: false,
    onChange: () => {
      store.matches = mql.matches;
      for (const listener of subs) listener();
    },
  };
  stores.set(query, store);
  queueMicrotask(() => {
    if (store.subs.size === 0 && stores.get(query) === store) {
      stores.delete(query);
    }
  });
  return store;
}

const getServerSnapshot = () => false;

/** Whether `query` (a CSS media query) matches now, kept current as the window changes. */
export function useMatchMedia(query: string) {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const store = getStore(query);
      if (!store) return () => {};
      if (!store.listening) {
        store.listening = true;
        store.mql.addEventListener?.("change", store.onChange);
      }
      store.subs.add(onStoreChange);
      return () => {
        store.subs.delete(onStoreChange);
        if (store.subs.size === 0) {
          if (store.listening) {
            store.listening = false;
            store.mql.removeEventListener?.("change", store.onChange);
          }
          if (stores.get(query) === store) stores.delete(query);
        }
      };
    },
    [query],
  );
  const getSnapshot = useCallback(() => {
    const store = getStore(query);
    if (!store) return false;
    store.matches = store.mql.matches;
    return store.matches;
  }, [query]);
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
