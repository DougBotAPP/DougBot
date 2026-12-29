import { keyedListeners } from "@dougbot/client/lib/keyed-listeners";
import { useCallback, useSyncExternalStore } from "react";

let last = 0;
/** The composer compares these stamps for both identity and order, even within one clock tick. */
export function nextHandoffAt() {
  last = Math.max(last + 1, Date.now());
  return last;
}

/** One pending destination per source. Replacing it wakes both the old and the new conversation. */
export function channelHandoff<T extends { channelId: string }>() {
  let pending: (T & { at: number }) | null = null;
  const listeners = keyedListeners<string>();
  function put(value: T) {
    const previous = pending?.channelId;
    pending = { ...value, at: nextHandoffAt() };
    if (previous !== undefined && previous !== value.channelId) listeners.notify(previous);
    listeners.notify(value.channelId);
  }
  function take(at: number) {
    if (!pending || pending.at !== at) return false;
    const { channelId } = pending;
    pending = null;
    listeners.notify(channelId);
    return true;
  }
  function usePending(channelId: string) {
    const subscribe = useCallback((read: () => void) => listeners.subscribe(channelId, read), [channelId]);
    return useSyncExternalStore(subscribe, () => (pending?.channelId === channelId ? pending : null));
  }
  return { put, take, usePending, current: () => pending };
}
