import { keyedListeners } from "@dougbot/client/lib/keyed-listeners";
import { useCallback, useSyncExternalStore } from "react";

/** One snapshot per key. A delayed effect may only consume the snapshot it observed. */
export function keyedValue<T extends {}>() {
  const values = new Map<string, T>();
  const listeners = keyedListeners<string>();
  const get = (key: string) => values.get(key) ?? null;
  const set = (key: string, value: T | null) => {
    if (get(key) === value) return;
    if (value === null) values.delete(key);
    else values.set(key, value);
    listeners.notify(key);
  };
  function take(key: string, expected: T) {
    if (get(key) !== expected) return false;
    set(key, null);
    return true;
  }
  function useValue(key: string) {
    const subscribe = useCallback((read: () => void) => listeners.subscribe(key, read), [key]);
    const read = () => get(key);
    return useSyncExternalStore(subscribe, read, read);
  }
  return { get, set, take, useValue };
}
