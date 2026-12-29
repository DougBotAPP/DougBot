import { useSyncExternalStore } from "react";

/**
 * A remembered list of keys seen once (a one-time "Novo"), read and written through each app's own synchronous
 * storage, that every screen showing it hears change: marking it seen anywhere clears it everywhere at once.
 */
export function seenList(read: () => string | null, write: (value: string) => void) {
  const listeners = new Set<() => void>();
  let loaded = false;
  let lastRaw: string | null = null;
  let listSnapshot: string[] = [];
  let setSnapshot: ReadonlySet<string> = new Set();

  const parse = (raw: string | null): ReadonlySet<string> => {
    if (loaded && raw === lastRaw) return setSnapshot;
    lastRaw = raw;
    loaded = true;
    try {
      const v: unknown = JSON.parse(raw ?? "[]");
      listSnapshot = Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
    } catch {
      listSnapshot = [];
    }
    setSnapshot = new Set(listSnapshot);
    return setSnapshot;
  };

  const current = (): ReadonlySet<string> => (loaded ? setSnapshot : parse(read()));

  const onStorage = () => {
    const raw = read();
    if (loaded && raw === lastRaw) return;
    parse(raw);
    for (const listener of listeners) listener();
  };

  const subscribe = (listener: () => void) => {
    const first = listeners.size === 0;
    listeners.add(listener);
    const host = globalThis as {
      addEventListener?: (type: string, fn: () => void) => void;
      removeEventListener?: (type: string, fn: () => void) => void;
    };
    if (first && typeof host.addEventListener === "function") {
      host.addEventListener("storage", onStorage);
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        if (typeof host.removeEventListener === "function") {
          host.removeEventListener("storage", onStorage);
        }
        // Reload from storage on next mount in case storage changed while unmounted (e.g. sign-out or tests).
        loaded = false;
      }
    };
  };

  return {
    mark(key: string) {
      const seen = current();
      if (seen.has(key)) return;
      const nextList = [...listSnapshot, key];
      const nextRaw = JSON.stringify(nextList);
      listSnapshot = nextList;
      lastRaw = nextRaw;
      setSnapshot = new Set(nextList);
      loaded = true;
      write(nextRaw);
      for (const listener of listeners) listener();
    },
    /** Not seen yet. */
    useFresh: (key: string) =>
      useSyncExternalStore(
        subscribe,
        () => !current().has(key),
        () => true,
      ),
  };
}
