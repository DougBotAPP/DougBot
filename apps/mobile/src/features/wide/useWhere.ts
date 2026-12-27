import { useNavigationContainerRef } from "expo-router";
import { useSyncExternalStore } from "react";
import { useInColumn } from "./column";
import { rootOf } from "./navigate";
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

/** One word of where the person is (`whereOf`), kept up to date; only a change of that word draws again. */
export function useWhere<T extends string | number | boolean | null>(pick: (where: Where) => T): T {
  const container = useNavigationContainerRef();
  const store = whereStoreFor(container, () => rootOf(container));
  const read = () => pick(store.get());
  return useSyncExternalStore(store.subscribe, read, read);
}

const never = () => () => {};
const no = () => false;

/** Whether this conversation is the one on the page, for its row in the column beside it; nothing is read elsewhere. */
export function useOnPage(channelId: string | null | undefined, threadId: string | null): boolean {
  const container = useNavigationContainerRef();
  const column = useInColumn();
  const store = whereStoreFor(container, () => rootOf(container));
  const read = () => {
    const where = store.get();
    return Boolean(channelId) && where.channelId === channelId && where.threadId === threadId;
  };
  return useSyncExternalStore(column ? store.subscribe : never, column ? read : no, no);
}
