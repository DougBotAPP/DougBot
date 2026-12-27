import { type NavState, type Where, whereOf } from "./where";

export interface WhereStore {
  get: () => Where;
  subscribe: (listener: () => void) => () => void;
}

interface NavContainerLike {
  addListener: (event: "state", listener: () => void) => () => void;
  getRootState?: () => NavState | undefined;
}

function sameWhere(a: Where, b: Where): boolean {
  return (
    a.place === b.place &&
    a.over === b.over &&
    a.top === b.top &&
    a.channelId === b.channelId &&
    a.threadId === b.threadId
  );
}

const stores = new WeakMap<object, WhereStore>();

/**
 * One shared navigation-state store per container: parses `whereOf(rootOf(container))` once per navigation state
 * event and fans out only when `Where` actually changes, replacing per-row `addListener("state")` subscriptions.
 */
export function whereStoreFor(container: NavContainerLike, readRoot: () => NavState | undefined): WhereStore {
  let store = stores.get(container);
  if (store) return store;

  let current: Where = whereOf(readRoot());
  let unsub: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const refresh = (): boolean => {
    const next = whereOf(readRoot());
    if (sameWhere(current, next)) return false;
    current = next;
    return true;
  };

  store = {
    get: () => {
      if (listeners.size === 0) refresh();
      return current;
    },
    subscribe: (listener) => {
      if (listeners.size === 0) {
        refresh();
        unsub = container.addListener("state", () => {
          if (!refresh()) return;
          for (const fn of listeners) fn();
        });
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          unsub?.();
          unsub = null;
        }
      };
    },
  };
  stores.set(container, store);
  return store;
}
