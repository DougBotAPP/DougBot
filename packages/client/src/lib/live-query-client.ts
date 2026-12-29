import {
  hashKey,
  type InvalidateOptions,
  type InvalidateQueryFilters,
  matchQuery,
  notifyManager,
  type Query,
  type QueryCache,
  QueryClient,
  type QueryClientConfig,
  type QueryFilters,
} from "@tanstack/react-query";

/** `["org", orgId, "channel", channelId, "messages" | "thread", …]`: what a conversation on screen is made of. */
const isMessageList = (q: Query) =>
  q.queryKey[0] === "org" &&
  q.queryKey[2] === "channel" &&
  (q.queryKey[4] === "messages" || q.queryKey[4] === "thread");

/** Clients can share a cache. One listener follows all its outstanding reads, even during a reconnect. */
const waitingByCache = new WeakMap<QueryCache, Set<Query>>();
const exactIndexedCaches = new WeakSet<QueryCache>();

/**
 * Gives `QueryCache.find` and `QueryCache.findAll` an O(1) `Map.get` fast path for `exact: true` queries whenever
 * no cached query defines a custom `queryKeyHashFn` (TanStack's default `find`/`findAll` scans `getAll()`).
 */
function installExactLookupFastPath(cache: QueryCache): void {
  if (exactIndexedCaches.has(cache)) return;
  exactIndexedCaches.add(cache);

  const customHashQueries = new Set<object>();
  for (const query of cache.getAll()) {
    if (query.options.queryKeyHashFn) customHashQueries.add(query);
  }

  const origBuild = cache.build.bind(cache);
  cache.build = ((client, options, state) => {
    const query = origBuild(client, options, state);
    if (options.queryKeyHashFn || query.options.queryKeyHashFn) customHashQueries.add(query);
    return query;
  }) as QueryCache["build"];

  const origAdd = cache.add.bind(cache);
  cache.add = ((query: Query) => {
    if (query.options.queryKeyHashFn) customHashQueries.add(query);
    return origAdd(query);
  }) as QueryCache["add"];

  const origRemove = cache.remove.bind(cache);
  cache.remove = ((query: Query) => {
    customHashQueries.delete(query);
    return origRemove(query);
  }) as QueryCache["remove"];

  const origFind = cache.find.bind(cache);
  cache.find = ((filters: Parameters<QueryCache["find"]>[0]) => {
    const defaulted = { exact: true, ...filters };
    if (defaulted.exact === true && defaulted.queryKey !== undefined && customHashQueries.size === 0) {
      const hit = cache.get(hashKey(defaulted.queryKey));
      return hit && matchQuery(defaulted, hit) ? hit : undefined;
    }
    return origFind(filters);
  }) as QueryCache["find"];

  const origFindAll = cache.findAll.bind(cache);
  cache.findAll = ((filters: QueryFilters = {}) => {
    if (filters.exact === true && filters.queryKey !== undefined && customHashQueries.size === 0) {
      const hit = cache.get(hashKey(filters.queryKey));
      return hit && matchQuery(filters, hit) ? [hit] : [];
    }
    return origFindAll(filters);
  }) as QueryCache["findAll"];
}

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
    super(config);
    // Back in front: TanStack asks each query whose observers want it (`refetchOnWindowFocus`). The lists of the focus
    // group go together instead (`groupFocusReads`).
    const cache = this.getQueryCache();
    installExactLookupFastPath(cache);
    const each = cache.onFocus.bind(cache);
    cache.onFocus = () => (this.focusGroup ? this.focusedTogether(this.focusGroup) : each());
    const eachOnline = cache.onOnline.bind(cache);
    cache.onOnline = () => {
      if (!this.focusGroup) {
        eachOnline();
        return;
      }
      // Inside a workspace, `RealtimeConnection.onReconnect` catches up via `catchUpWorkspace` (one `GET …/boot` +
      // active conversation). Avoid a redundant per-query refetch storm on browser `online`, while still resuming
      // fetches paused mid-flight while offline.
      notifyManager.batch(() => {
        for (const query of cache.getAll()) {
          if (query.state.fetchStatus === "paused") query.onOnline();
        }
      });
    };
  }

  /** The lists back-in-front reads ask together, or none (each asks on its own again). */
  groupFocusReads(group: FocusGroup | null): void {
    this.focusGroup = group;
  }

  override invalidateQueries(filters?: InvalidateQueryFilters, options?: InvalidateOptions): Promise<void> {
    this.readAgainOnceLanded(
      this.getQueryCache()
        .findAll(filters)
        .filter((q) => q.state.data === undefined),
    );
    return super.invalidateQueries(filters, options);
  }

  /**
   * Everything is read again, the conversation on screen first (a reconnect, the app back from the background). A read
   * of its messages already on its way is shown when it lands, and read again after: starting it over threw away an
   * answer almost there, which on a slow network doubled the wait.
   */
  refreshAll(): void {
    this.readAgainOnceLanded(this.getQueryCache().findAll({ predicate: isMessageList }));
    void super.invalidateQueries({ predicate: isMessageList }, { cancelRefetch: false });
    void this.invalidateQueries({ predicate: (q) => !isMessageList(q) });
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
