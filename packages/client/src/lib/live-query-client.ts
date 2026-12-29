import {
  type InvalidateOptions,
  type InvalidateQueryFilters,
  notifyManager,
  type Query,
  type QueryCache,
  QueryClient,
  type QueryClientConfig,
  type QueryKey,
  type SetDataOptions,
} from "@tanstack/react-query";

const hasOwn = Object.prototype.hasOwnProperty;
const DUPLICATE_ID = Symbol("duplicate-id");

function isPlainObject(o: unknown): o is Record<string, unknown> {
  if (typeof o !== "object" || o === null) return false;
  if (o.constructor === Object) return true;
  const proto = Object.getPrototypeOf(o);
  if (proto === Object.prototype || proto === null) return true;
  return Object.getPrototypeOf(proto) === null && Object.prototype.toString.call(o) === "[object Object]";
}

function itemIdOf(o: unknown): string | number | undefined {
  if (typeof o !== "object" || o === null) return undefined;
  const id = (o as { id?: unknown }).id;
  if (id === undefined) return undefined;
  if (!isPlainObject(o) || !hasOwn.call(o, "id")) return undefined;
  if (typeof id === "string") return id.length > 0 ? id : undefined;
  if (typeof id === "number") return Number.isNaN(id) ? undefined : id;
  return undefined;
}

function setProp(target: Record<string, unknown>, key: string, value: unknown) {
  if (key === "__proto__") {
    Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
  } else {
    target[key] = value;
  }
}

/**
 * Positional-first, lazy `.id`-keyed structural sharing for TanStack Query refetches:
 * - Preserves 100% parity with `replaceEqualDeep` on primitives, plain objects, arrays, and non-plain objects (Dates,
 *   Maps, Sets, class instances).
 * - Avoids `Object.keys(arr)` on arrays and avoids allocating copies when subtrees are unchanged.
 * - Lazily indexes unmatched previous array elements by `.id` only on the first positional mismatch, so server
 *   refetches with prepended, inserted, or reordered items preserve unchanged element object identities (`===`) across
 *   `React.memo` / `FlashList` rows while still producing a new array reference whenever order or length changes.
 */
export function shareStructureFast<T>(prev: unknown, next: T, depth = 0): T {
  if (prev === next) return prev as T;
  if (depth > 500) return next;
  if (prev === null || next === null || typeof prev !== "object" || typeof next !== "object") return next;

  if (Array.isArray(prev) && Array.isArray(next)) {
    const aLen = prev.length;
    const bLen = next.length;
    let copy: unknown[] | null = null;
    let idMap: Map<string | number, unknown> | null = null;
    let idMapBuilt = false;
    let matchedPrefix = 0;

    const ensureIdMap = (): Map<string | number, unknown> | null => {
      if (idMapBuilt) return idMap;
      idMapBuilt = true;
      if (matchedPrefix >= aLen) return null;
      const map = new Map<string | number, unknown>();
      for (let j = matchedPrefix; j < aLen; j++) {
        const id = itemIdOf(prev[j]);
        if (id === undefined) continue;
        if (map.has(id)) map.set(id, DUPLICATE_ID);
        else map.set(id, prev[j]);
      }
      if (map.size > 0) idMap = map;
      return idMap;
    };

    for (let i = 0; i < bLen; i++) {
      const bItem = next[i];
      let nextVal: unknown;
      if (i < aLen) {
        const aItem = prev[i];
        if (aItem === bItem) {
          if (i === matchedPrefix) matchedPrefix++;
          if (copy !== null) copy[i] = aItem;
          continue;
        }
        const bId = itemIdOf(bItem);
        const aId = itemIdOf(aItem);
        if (bId !== undefined) {
          if (aId === bId) {
            if (i === matchedPrefix) matchedPrefix++;
            nextVal = shareStructureFast(aItem, bItem, depth + 1);
          } else {
            const map = ensureIdMap();
            const matched = map?.get(bId);
            if (matched !== undefined && matched !== DUPLICATE_ID) {
              map?.delete(bId);
              nextVal = shareStructureFast(matched, bItem, depth + 1);
            } else {
              nextVal = bItem;
            }
          }
        } else if (aId === undefined) {
          if (i === matchedPrefix) matchedPrefix++;
          nextVal = shareStructureFast(aItem, bItem, depth + 1);
        } else {
          // `prev[i]` has an id while `next[i]` does not: leave `prev[i]` available for lazy id matching later.
          nextVal = bItem;
        }
        if (copy === null) {
          if (nextVal === aItem) continue;
          copy = new Array<unknown>(bLen);
          for (let k = 0; k < i; k++) copy[k] = prev[k];
        }
        copy[i] = nextVal;
      } else {
        const bId = itemIdOf(bItem);
        if (bId !== undefined) {
          const map = ensureIdMap();
          const matched = map?.get(bId);
          if (matched !== undefined && matched !== DUPLICATE_ID) {
            map?.delete(bId);
            nextVal = shareStructureFast(matched, bItem, depth + 1);
          } else {
            nextVal = bItem;
          }
        } else {
          nextVal = bItem;
        }
        if (copy === null) {
          copy = new Array<unknown>(bLen);
          for (let k = 0; k < i; k++) copy[k] = prev[k];
        }
        copy[i] = nextVal;
      }
    }

    if (copy !== null) return copy as unknown as T;
    if (aLen === bLen) return prev as unknown as T;
    return prev.slice(0, bLen) as unknown as T;
  }

  if (!isPlainObject(prev) || !isPlainObject(next)) return next;

  const aKeys = Object.keys(prev);
  const bKeys = Object.keys(next);
  const aSize = aKeys.length;
  const bSize = bKeys.length;
  let copy: Record<string, unknown> | null = null;
  let equalItems = 0;

  for (let i = 0; i < bSize; i++) {
    const key = bKeys[i] as string;
    const bVal = next[key];
    const inPrev = (i < aSize && aKeys[i] === key) || hasOwn.call(prev, key);
    const aVal = inPrev ? prev[key] : undefined;
    let nextVal: unknown;

    if (inPrev && aVal === bVal) {
      equalItems++;
      if (copy !== null) setProp(copy, key, aVal);
      continue;
    }

    if (inPrev && aVal !== null && bVal !== null && typeof aVal === "object" && typeof bVal === "object") {
      nextVal = shareStructureFast(aVal, bVal, depth + 1);
      if (nextVal === aVal) {
        equalItems++;
        if (copy !== null) setProp(copy, key, aVal);
        continue;
      }
    } else {
      nextVal = bVal;
    }

    if (copy === null) {
      copy = {};
      for (let k = 0; k < i; k++) {
        const prevKey = bKeys[k] as string;
        setProp(copy, prevKey, prev[prevKey]);
      }
    }
    setProp(copy, key, nextVal);
  }

  if (copy !== null) return copy as unknown as T;
  if (aSize === bSize && equalItems === aSize) return prev as unknown as T;

  const trimmed: Record<string, unknown> = {};
  for (let i = 0; i < bSize; i++) {
    const key = bKeys[i] as string;
    setProp(trimmed, key, prev[key]);
  }
  return trimmed as unknown as T;
}

/** `["org", orgId, "channel", channelId, "messages" | "thread", …]`: what a conversation on screen is made of. */
const isMessageList = (q: Query) =>
  q.queryKey[0] === "org" &&
  q.queryKey[2] === "channel" &&
  (q.queryKey[4] === "messages" || q.queryKey[4] === "thread");

/** Clients can share a cache. One listener follows all its outstanding reads, even during a reconnect. */
const waitingByCache = new WeakMap<QueryCache, Set<Query>>();

/**
 * Lists one server read answers together (the workspace's `GET …/boot`). Back in front, those due a read are asked in
 * that one read instead of one request each; `read` says whether it answered them, and when it didn't each list reads
 * on its own as before.
 */
export interface FocusGroup {
  has(query: Query): boolean;
  read(): Promise<boolean>;
}

/** A group reads together only when this many of its lists are due: one alone reads on its own, cheaper than all. */
export const FOCUS_GROUP_MIN = 2;

/**
 * A QueryClient whose invalidations hold for a list's first read still in flight. TanStack hands such a read's promise
 * to the refetch an invalidation asks for (it cancels a read only when the query already has data), and that read's
 * answer then clears the invalidation, though the server may have answered before the change: an event landing during
 * a first read was lost until something else read the list again (my own `member.status` while the people loaded left
 * me offline). Here that query is read again once its first read lands.
 */
export class LiveQueryClient extends QueryClient {
  private focusGroup: FocusGroup | null = null;

  constructor(config?: QueryClientConfig) {
    const queries = config?.defaultOptions?.queries;
    super(
      queries?.structuralSharing !== undefined
        ? config
        : {
            ...config,
            defaultOptions: {
              ...config?.defaultOptions,
              queries: {
                ...queries,
                structuralSharing: shareStructureFast,
              },
            },
          },
    );
    // Back in front: TanStack asks each query whose observers want it (`refetchOnWindowFocus`). The lists of the focus
    // group go together instead (`groupFocusReads`).
    const cache = this.getQueryCache();
    const each = cache.onFocus.bind(cache);
    cache.onFocus = () => (this.focusGroup ? this.focusedTogether(this.focusGroup) : each());

    // Functional updaters already build their next state from `prev` preserving unchanged references; skipping
    // structuralSharing here avoids O(N) deep-diffing AND prevents positional shifts (prepends/reorders) from
    // invalidating existing object references.
    const baseSetQueryData = super.setQueryData.bind(this);
    this.setQueryData = ((queryKey: QueryKey, updater: unknown, options?: SetDataOptions) => {
      if (typeof updater !== "function") {
        return baseSetQueryData(queryKey, updater, options);
      }
      const defaultedOptions = this.defaultQueryOptions({ queryKey });
      const existing = cache.get(defaultedOptions.queryHash);
      const prev = existing?.state.data;
      const next = (updater as (input: unknown) => unknown)(prev);
      if (next === undefined) return undefined;
      if (existing !== undefined && next === prev && options?.updatedAt === undefined) return prev;
      const query = existing ?? cache.build(this, defaultedOptions);
      const prevSharing = query.options.structuralSharing;
      query.options.structuralSharing = false;
      try {
        return query.setData(next, { ...options, manual: true });
      } finally {
        query.options.structuralSharing = prevSharing;
      }
    }) as QueryClient["setQueryData"];
  }

  /** The lists back-in-front reads ask together, or none (each asks on its own again). */
  groupFocusReads(group: FocusGroup | null): void {
    this.focusGroup = group;
  }

  override invalidateQueries(filters?: InvalidateQueryFilters, options?: InvalidateOptions): Promise<void> {
    const cache = this.getQueryCache();
    const all = cache.getAll();
    let hasPendingFirstRead = false;
    for (let i = 0; i < all.length; i++) {
      const q = all[i];
      if (q && q.state.data === undefined && q.state.fetchStatus !== "idle") {
        hasPendingFirstRead = true;
        break;
      }
    }
    if (hasPendingFirstRead) {
      this.readAgainOnceLanded(
        cache.findAll(filters).filter((q) => q.state.data === undefined && q.state.fetchStatus !== "idle"),
      );
    }
    return super.invalidateQueries(filters, options);
  }

  /**
   * Everything is read again, the conversation on screen first (a reconnect, the app back from the background). A read
   * of its messages already on its way is shown when it lands, and read again after: starting it over threw away an
   * answer almost there, which on a slow network doubled the wait.
   */
  refreshAll(): void {
    const all = this.getQueryCache().getAll();
    const inFlightMessages: Query[] = [];
    for (let i = 0; i < all.length; i++) {
      const q = all[i];
      if (q && q.state.fetchStatus !== "idle" && isMessageList(q)) inFlightMessages.push(q);
    }
    this.readAgainOnceLanded(inFlightMessages);
    notifyManager.batch(() => {
      void super.invalidateQueries({ predicate: isMessageList }, { cancelRefetch: false });
      void this.invalidateQueries({ predicate: (q) => !isMessageList(q) });
    });
  }

  /** The app came to the front: the conversation on screen asks before every other list does (`onFocus` asks them all). */
  refreshOpenChat(): void {
    void this.refetchQueries({ type: "active", stale: true, predicate: isMessageList }, { cancelRefetch: false });
  }

  private focusedTogether(group: FocusGroup) {
    const due: Query[] = [];
    notifyManager.batch(() => {
      for (const query of this.getQueryCache().getAll()) {
        if (group.has(query) && query.observers.some((o) => o.shouldFetchOnWindowFocus())) due.push(query);
        else query.onFocus();
      }
      if (due.length < FOCUS_GROUP_MIN) for (const query of due.splice(0)) query.onFocus();
    });
    if (due.length === 0) return;
    // One read for them all; one that fails leaves each to read on its own, as it would have.
    void group.read().then(
      (read) => {
        if (!read) for (const query of due) query.onFocus();
      },
      () => {
        for (const query of due) query.onFocus();
      },
    );
  }

  private readAgainOnceLanded(queries: Query[]) {
    if (!queries.length) return;
    const cache = this.getQueryCache();
    const waiting = waitingByCache.get(cache) ?? new Set<Query>();
    for (const query of queries) {
      if (query.state.fetchStatus !== "idle") waiting.add(query);
    }
    if (!waiting.size || waitingByCache.has(cache)) return;
    waitingByCache.set(cache, waiting);
    const off = cache.subscribe(({ query, type }) => {
      if (type !== "removed" && query.state.fetchStatus !== "idle") return;
      if (!waiting.delete(query)) return;
      if (!waiting.size) {
        off();
        waitingByCache.delete(cache);
      }
      if (type === "removed") return;
      // We have the exact query. Looking it up by key scans the entire cache twice per
      // completion and can match another list using a different queryKeyHashFn.
      query.invalidate();
      if (cache.get(query.queryHash) === query && query.isActive() && !query.isStatic()) {
        void query.fetch(undefined, { cancelRefetch: false }).catch(() => {});
      }
    });
  }
}
