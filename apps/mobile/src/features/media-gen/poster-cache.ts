export const POSTER_CACHE_LIMIT = 32;

export interface Releasable {
  release?: () => void;
}

export interface PosterCache<T extends Releasable> {
  get(key: string): T | undefined;
  set(key: string, value: T): void;
  size(): number;
  clear(): void;
}

/** Bounded LRU cache for decoded video poster frames; releases native image refs on eviction. */
export function createPosterCache<T extends Releasable>(limit = POSTER_CACHE_LIMIT): PosterCache<T> {
  const entries = new Map<string, T>();
  const releaseSafe = (value: T | undefined) => {
    try {
      value?.release?.();
    } catch {
      // Ignore double-release or already-disposed native refs.
    }
  };
  return {
    get(key) {
      const value = entries.get(key);
      if (value === undefined) return undefined;
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set(key, value) {
      const existing = entries.get(key);
      if (existing !== undefined) {
        entries.delete(key);
        if (existing !== value) releaseSafe(existing);
      }
      entries.set(key, value);
      while (entries.size > limit) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = entries.get(oldestKey);
        entries.delete(oldestKey);
        releaseSafe(oldest);
      }
    },
    size() {
      return entries.size;
    },
    clear() {
      for (const value of entries.values()) releaseSafe(value);
      entries.clear();
    },
  };
}
