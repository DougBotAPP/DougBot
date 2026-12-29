import { useNavigationContainerRef } from "expo-router";
import { useCallback, useSyncExternalStore } from "react";
import { useInColumn } from "./column";
import { rootOf } from "./navigate";
import { type Where, whereOf } from "./where";

/** One word of where the person is (`whereOf`), kept up to date; only a change of that word draws again. */
export function useWhere<T extends string | number | boolean | null>(pick: (where: Where) => T): T {
  const container = useNavigationContainerRef();
  const subscribe = useCallback((notify: () => void) => container.addListener("state", notify), [container]);
  const read = useCallback(() => pick(whereOf(rootOf(container))), [container, pick]);
  return useSyncExternalStore(subscribe, read, read);
}

const never = () => () => {};
const no = () => false;

/** Whether this conversation is the one on the page, for its row in the column beside it; nothing is read elsewhere. */
export function useOnPage(channelId: string | null | undefined, threadId: string | null): boolean {
  const container = useNavigationContainerRef();
  const column = useInColumn();
  const read = useCallback(() => {
    const where = whereOf(rootOf(container));
    return Boolean(channelId) && where.channelId === channelId && where.threadId === threadId;
  }, [container, channelId, threadId]);
  const follow = useCallback((notify: () => void) => container.addListener("state", notify), [container]);
  return useSyncExternalStore(column ? follow : never, column ? read : no, no);
}
