import { useSyncExternalStore } from "react";
import { readValueSync, STORED, writeValueSync } from "@/lib/storage";

/** An iPad's conversations put away beside the page, remembered on it. */
let hidden: boolean | null = null;
const listeners = new Set<() => void>();
const read = () => {
  hidden ??= readValueSync(STORED.listHidden) === "1";
  return hidden;
};

export function setListHidden(next: boolean) {
  if (read() === next) return;
  hidden = next;
  writeValueSync(STORED.listHidden, next ? "1" : "");
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const useListHidden = () => useSyncExternalStore(subscribe, read, read);
