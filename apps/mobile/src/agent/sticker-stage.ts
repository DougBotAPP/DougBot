/**
 * Which stickers play (ADR 0091): a list of many rows tells its stage what is in view, and each sticker asks only
 * whether it is on it, so a row redraws when its own answer changes, not on every scroll. Covered (a sheet over the
 * conversation) nobody plays. Pure, so it is tested without a screen.
 */
export interface StickerStage {
  setOnScreen(ids: readonly string[]): void;
  setCovered(covered: boolean): void;
  isLive(id: string): boolean;
  subscribe(listener: () => void): () => void;
  subscribeId(id: string, listener: () => void): () => void;
}

export function createStickerStage(): StickerStage {
  let onScreen = new Set<string>();
  let covered = false;
  const listeners = new Set<() => void>();
  const byId = new Map<string, Set<() => void>>();

  const tellSet = (set: Set<() => void> | undefined) => {
    if (!set || set.size === 0) return;
    if (set.size === 1) {
      for (const listener of set) listener();
      return;
    }
    for (const listener of [...set]) listener();
  };

  return {
    setOnScreen(ids) {
      if (ids.length === 0 && onScreen.size === 0) return;
      const next = new Set(ids);
      if (next.size === onScreen.size) {
        let same = true;
        for (const id of next) {
          if (!onScreen.has(id)) {
            same = false;
            break;
          }
        }
        if (same) return;
      }
      const prev = onScreen;
      onScreen = next;
      tellSet(listeners);
      if (byId.size > 0) {
        for (const id of prev) {
          if (!next.has(id)) tellSet(byId.get(id));
        }
        for (const id of next) {
          if (!prev.has(id)) tellSet(byId.get(id));
        }
      }
    },
    setCovered(next) {
      if (next === covered) return;
      covered = next;
      tellSet(listeners);
      if (byId.size > 0) {
        for (const bucket of [...byId.values()]) tellSet(bucket);
      }
    },
    isLive: (id) => !covered && onScreen.has(id),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeId(id, listener) {
      let bucket = byId.get(id);
      if (!bucket) {
        bucket = new Set();
        byId.set(id, bucket);
      }
      bucket.add(listener);
      return () => {
        const current = byId.get(id);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) byId.delete(id);
      };
    },
  };
}
