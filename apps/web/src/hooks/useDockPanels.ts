import { useSyncExternalStore } from "react";

/**
 * Whether the window is wide enough for a side pane to stand beside the conversation (`SidePanel`'s
 * `dock`): the sidebar, a conversation of a readable width and a pane of 480 side by side. Narrower, panes float.
 */
export const DOCK_PANELS_QUERY = "(min-width: 1280px)";

interface DockMediaStore {
  fn: typeof window.matchMedia;
  list: MediaQueryList;
  listeners: Set<() => void>;
  onChange: () => void;
}

let cached: { fn: typeof window.matchMedia; list: MediaQueryList } | null = null;
let store: DockMediaStore | null = null;

function getMediaList(): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  const fn = window.matchMedia;
  if (store && store.fn === fn) return store.list;
  if (cached && cached.fn === fn) return cached.list;
  const list = fn.call(window, DOCK_PANELS_QUERY);
  cached = { fn, list };
  return list;
}

function subscribe(changed: () => void) {
  const list = getMediaList();
  if (!list) return () => {};
  const fn = window.matchMedia;
  if (!store || store.fn !== fn) {
    if (store) store.list.removeEventListener?.("change", store.onChange);
    const listeners = new Set<() => void>();
    const onChange = () => {
      for (const listener of listeners) listener();
    };
    list.addEventListener?.("change", onChange);
    store = { fn, list, listeners, onChange };
  }
  const active = store;
  active.listeners.add(changed);
  return () => {
    active.listeners.delete(changed);
    if (active.listeners.size === 0) {
      active.list.removeEventListener?.("change", active.onChange);
      if (store === active) store = null;
      if (cached?.list === active.list) cached = null;
    }
  };
}

const getSnapshot = () => getMediaList()?.matches ?? false;
const getServerSnapshot = () => false;

export function useDockPanels(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
