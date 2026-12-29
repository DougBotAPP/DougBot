const ROW_INDEX_THRESHOLD = 24;

/** Index immutable query results on demand. A new list starts a new index.
 * Small first-match lists return undefined so callers can scan directly. */
export function rowIndex<T>(key: (row: T) => string | undefined, match: "first" | "last", { onReuse = false } = {}) {
  // null records a first visit when one scan costs less than building the index.
  const cache = new WeakMap<readonly T[], Map<string, T> | null>();
  return (list: readonly T[] | undefined): ReadonlyMap<string, T> | undefined => {
    if (!list?.length || (match === "first" && list.length < ROW_INDEX_THRESHOLD)) return;
    let index = cache.get(list);
    if (onReuse && index === undefined) {
      cache.set(list, null);
      return;
    }
    if (!index) {
      index = new Map();
      for (const row of list) {
        const k = key(row);
        if (k !== undefined && (match === "last" || !index.has(k))) index.set(k, row);
      }
      cache.set(list, index);
    }
    return index;
  };
}

export function rowLookup<T>(
  key: (row: T) => string | undefined,
  match: "first" | "last",
  options?: { onReuse?: boolean },
) {
  const indexFor = rowIndex(key, match, options);
  return (list: readonly T[] | undefined, id: string) => {
    const index = indexFor(list);
    if (index) return index.get(id);
    if (!list || match === "first") return list?.find((row) => key(row) === id);
    for (let i = list.length - 1; i >= 0; i--) {
      const row = list[i] as T;
      if (key(row) === id) return row;
    }
  };
}

/** Copy only the prefix before the first change. Omitting an item drops its local copy. */
export function revise<T extends { id: string }>(list: T[], patch: (m: T) => T | undefined, id?: string) {
  let next = list;
  for (let i = id === undefined ? 0 : firstRow(list, id); i < list.length; i++) {
    const m = list[i] as T;
    const updated = patch(m);
    if (next === list) {
      if (updated === m) continue;
      next = list.slice(0, i);
    }
    if (updated !== undefined) next.push(updated);
  }
  return next;
}

// Keep the last two distinct probes for repeating event pairs. Promote an
// immutable list only after other lookups cost at least eight full scans.
type Probe = { id: string; first: number; visited: number; other?: string; second: number };
type Rows = readonly { id: string }[];
type Lookup = (id: string) => number;
const probes = new WeakMap<Rows, Probe | Lookup>();

function positions(list: Rows): Lookup {
  const n = list.length;
  // Slot zero ends a chain. Inserting backwards keeps the earliest match first.
  const table = n < 65536 ? new Uint16Array(2 * n) : new Uint32Array(2 * n);
  function bucket(id: string) {
    let h = id.length;
    for (let i = Math.max(0, id.length - 6); i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
    return (h >>> 0) % n;
  }
  for (let i = n - 1; i >= 0; i--) {
    const key = list[i]?.id;
    if (key === undefined) continue;
    const slot = bucket(key);
    table[n + i] = table[slot] ?? 0;
    table[slot] = i + 1;
  }
  return (id) => {
    let steps = 0;
    for (let p = table[bucket(id)]; p; p = table[n + p - 1]) {
      if (list[p - 1]?.id === id) return p - 1;
      if (++steps === 12) {
        // Repeated suffixes can put every key in the same bucket.
        const index = new Map<string, number>();
        for (let i = n - 1; i >= 0; i--) {
          const key = list[i]?.id;
          if (key !== undefined) index.set(key, i);
        }
        const find = (key: string) => index.get(key) ?? n;
        probes.set(list, find);
        return find(id);
      }
    }
    return n;
  };
}
export function firstRow(list: readonly { id: string }[], id: string) {
  const prior = probes.get(list);
  if (typeof prior === "function") return prior(id);
  if (prior?.id === id) return prior.first;
  if (prior?.other === id) return prior.second;
  if (prior && list.length >= ROW_INDEX_THRESHOLD && prior.visited >= 8 * list.length) {
    const find = positions(list);
    probes.set(list, find);
    return find(id);
  }
  let first = 0;
  while (first < list.length && list[first]?.id !== id) first++;
  probes.set(list, {
    id,
    first,
    other: prior?.id,
    second: prior?.first ?? 0,
    visited: (prior?.visited ?? 0) + Math.min(first + 1, list.length),
  });
  return first;
}

/** On a sorted page, the first match of a monotone predicate, or the length when none match. */
export function partitionPoint<T>(page: readonly T[], matches: (row: T) => boolean) {
  let lo = 0,
    hi = page.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (matches(page[mid] as T)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** A partial drag order over rows with unique ids. Consume each requested row once,
 * ignore stale ids and keep unmentioned rows in source order. */
export function orderedRows<T extends { id: string }>(rows: readonly T[], ids: readonly string[]): T[] {
  const remaining = new Map<string, T>();
  for (const row of rows) remaining.set(row.id, row);
  const result: T[] = [];
  for (const id of ids) {
    const row = remaining.get(id);
    if (row) {
      result.push(row);
      remaining.delete(id);
    }
  }
  for (const row of remaining.values()) result.push(row);
  return result;
}

/** A drop index counts the other rows. A disappearing item cannot be resurrected by a drop. */
export function orderAfterDrop(ids: readonly string[], id: string, index: number): string[] {
  const rest = ids.filter((x) => x !== id);
  if (rest.length === ids.length) return rest;
  rest.splice(Math.max(0, Math.min(index, rest.length)), 0, id);
  return rest;
}
