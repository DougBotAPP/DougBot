import { createSignal } from "@dougbot/client/lib/keyed-listeners";
import { useSyncExternalStore } from "react";
import { readValueSync, STORED, writeValueSync } from "@/lib/storage";

/** An iPad's conversations put away beside the page, remembered on it. */
let hidden: boolean | null = null;
const listeners = createSignal();
const read = () => {
  hidden ??= readValueSync(STORED.listHidden) === "1";
  return hidden;
};

export function setListHidden(next: boolean) {
  if (read() === next) return;
  hidden = next;
  writeValueSync(STORED.listHidden, next ? "1" : "");
  listeners.notify();
}

export const useListHidden = () => useSyncExternalStore(listeners.subscribe, read, read);
