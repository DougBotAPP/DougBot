import type * as Y from "yjs";

interface InternalItem {
  deleted: boolean;
}

interface InternalTransaction {
  changed: Map<unknown, Set<string | null>>;
}

interface InternalDoc {
  _transaction: InternalTransaction | null;
  _transactionCleanups: InternalTransaction[];
}

interface InternalYMap {
  doc: InternalDoc | null;
  _item: InternalItem | null;
  _map: Map<string, InternalItem>;
}

interface SizeEntry {
  size: number;
}

const entries = new WeakMap<object, SizeEntry>();

/** Allocation-free exact count of live entries in a `Y.Map` (avoids Yjs's `[...createMapIterator(this)].length`). */
function countLive(map: InternalYMap): number {
  let n = 0;
  for (const item of map._map.values()) {
    if (!item.deleted) n++;
  }
  return n;
}

function hasPendingChange(map: InternalYMap, doc: InternalDoc): boolean {
  if (doc._transaction?.changed.has(map)) return true;
  const cleanups = doc._transactionCleanups;
  for (let i = 0; i < cleanups.length; i++) {
    if (cleanups[i]?.changed.has(map)) return true;
  }
  return false;
}

/**
 * O(1) cached `Y.Map` live entry count.
 * `yjs@13.6.33` implements `Y.Map.prototype.size` as `[...createMapIterator(this)].length`, allocating an O(N) array on
 * every read. We cache the live count per integrated `Y.Map` in a `WeakMap` and update it incrementally via
 * `map.observe`, falling back to an allocation-free scan while the map has uncommitted changes in an open transaction
 * (before observers run) or when unintegrated/deleted.
 */
export function liveMapSize<T>(map: Y.Map<T>): number {
  const internal = map as unknown as InternalYMap;
  const doc = internal.doc;
  if (!doc || internal._item?.deleted) return countLive(internal);

  const cached = entries.get(map);
  if (cached) {
    if ((doc._transaction !== null || doc._transactionCleanups.length > 0) && hasPendingChange(internal, doc)) {
      return countLive(internal);
    }
    return cached.size;
  }

  // Defer installing the cache + observer until no transaction is active on `doc` so changes already made in an open
  // transaction aren't counted once in the initial scan and again when that transaction's observer fires.
  if (doc._transaction !== null || doc._transactionCleanups.length > 0) {
    return countLive(internal);
  }

  const entry: SizeEntry = { size: countLive(internal) };
  entries.set(map, entry);
  map.observe((event) => {
    for (const change of event.changes.keys.values()) {
      if (change.action === "add") entry.size++;
      else if (change.action === "delete") entry.size--;
    }
  });
  return entry.size;
}
