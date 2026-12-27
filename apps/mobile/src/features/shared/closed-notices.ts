import { useSyncExternalStore } from "react";
import { readValueSync, writeValueSync } from "@/lib/storage";
import { dismissedOutages } from "../outages/logic";

/**
 * The closings of the notices of what stopped work, heard by every place that shows or counts them: a notice's own ×,
 * "Hoje"'s line and row, and the sheet that row opens, which closes with its last notice.
 */
const listeners = new Set<() => void>();
let closings = 0;

export function subscribeClosedNotices(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Said after a notice is closed, whether it is remembered on the phone or only until the app is opened again. */
export function noticeClosed() {
  closings++;
  for (const l of listeners) l();
}

const getClosings = () => closings;
const parsedCache = new Map<string, { raw: string | null; list: string[] }>();

/** Renders again whenever a notice is closed, anywhere. */
export const useNoticeClosings = () => useSyncExternalStore(subscribeClosedNotices, getClosings, getClosings);

/** The notices closed and remembered on the phone under `name`, as kept now. */
export const closedNotices = (name: string): string[] => {
  const raw = readValueSync(name);
  const hit = parsedCache.get(name);
  if (hit && hit.raw === raw) return hit.list;
  const list = dismissedOutages(raw);
  parsedCache.set(name, { raw, list });
  return list;
};

/** Remembers `list` as the closed notices under `name`, read back at once, and says so. */
export function keepClosedNotices(name: string, list: readonly string[]) {
  const raw = JSON.stringify(list);
  const copy = [...list];
  parsedCache.set(name, { raw, list: copy });
  writeValueSync(name, raw);
  noticeClosed();
}

/** Forgets the closings of what is over (`live` holds what isn't): a new episode shows again. */
export function forgetClosedNotices(name: string, live: ReadonlySet<string>) {
  const kept = closedNotices(name);
  const still = kept.filter((id) => live.has(id));
  if (still.length < kept.length) keepClosedNotices(name, still);
}
