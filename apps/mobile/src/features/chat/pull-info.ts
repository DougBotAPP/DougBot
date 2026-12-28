import { useSyncExternalStore } from "react";
import { readValueSync, STORED, writeValue } from "@/lib/storage";

/**
 * Whether pulling a conversation past its end opens its information (`EndPull.tsx`): on unless the person turned it
 * off in Conversa. It belongs to this phone, read lazily on first access.
 */
let on: boolean | undefined;
const listeners = new Set<() => void>();
const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};
const current = () => (on ??= readValueSync(STORED.pullInfo) !== "off");

export const usePullInfo = () => useSyncExternalStore(subscribe, current, current);

export function setPullInfo(next: boolean) {
  on = next;
  void writeValue(STORED.pullInfo, next ? null : "off");
  for (const cb of listeners) cb();
}
