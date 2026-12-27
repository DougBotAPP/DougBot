import { useNavigationContainerRef } from "expo-router";
import { useSyncExternalStore } from "react";
import { useInColumn } from "./column";
import { rootOf } from "./navigate";
import type { Where } from "./where";
import { whereStoreFor } from "./where-store";

export { type WhereStore, whereStoreFor } from "./where-store";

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
