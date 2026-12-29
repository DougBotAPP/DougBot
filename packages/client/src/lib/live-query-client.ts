import {
  hashKey,
  type InvalidateOptions,
  type InvalidateQueryFilters,
  matchQuery,
  notifyManager,
  type Query,
  QueryCache,
  type QueryCacheNotifyEvent,
  QueryClient,
  type QueryClientConfig,
  type QueryFilters,
  type QueryKey,
} from "@tanstack/react-query";

import { keys } from "../api/keys";
import { chatList } from "../whatsapp/cache";

// Index by workspace and resource, then by channel, agent or other string id where present.
// Only string segments can be indexed this way. TanStack matches object filters by partial value.
function resource(key: QueryKey) {
  return key[0] === "org" && typeof key[1] === "string" && typeof key[2] === "string"
    ? `${key[1].length}:${key[1]}${key[2]}`
    : null;
}

// A reply or a read refreshes the thread lists and only the headers it touched.
// Keep the predicate usable by ordinary QueryClients and during a cache clear.
const headers = new WeakMap<NonNullable<QueryFilters["predicate"]>, ReadonlySet<string>>();
export function threadViews(orgId: string, ids: ReadonlySet<string> = new Set(), mode: boolean | "read" = false) {
  // Legacy read events can have numeric ids. A receipt never changes a saved range.
  const predicate = ({ queryKey: k }: Query) =>
    (mode !== "read" || k[3] !== "range") &&
    (k[3] !== "one" || (mode ? ids.has(String(k[4])) : typeof k[4] === "string" && ids.has(k[4])));
  headers.set(predicate, ids);
  return { queryKey: keys.threads(orgId), predicate };
}

// Every fourth segment has an ordered bucket. Within a busy bucket choose a narrower
// partition only when the filter fixes it. Length-prefix the first id so separators are data.
const itemId = (id: string, part: string) => `${id.length}:${id}${part}`;

function itemKey(key: QueryKey, filters?: QueryFilters) {
  const [, , resource, id, part, child] = key;
  if (typeof id !== "string" || typeof part !== "string") return;
  if ((resource === "channel" && part === "thread") || (resource === "whatsapp" && part === "chats")) {
    if (typeof child === "string") return `c${id.length}:${id}${child}`;
    // A raw prefix includes conversations, but the list predicate excludes string chat ids.
    if (filters && !(resource === "whatsapp" && filters.predicate === chatList)) return;
  }
  return itemId(id, part);
}

// Most keys have a single query. Allocate an ordered set only for a shared prefix or a custom hash.
class Buckets extends Map<string, Query | Set<Query>> {
  update(key: unknown, query: Query, add: boolean) {
    if (typeof key !== "string") return;
    const entry = this.get(key);
    if (entry instanceof Set) {
      if (add) entry.add(query);
      else if (entry.delete(query) && !entry.size) this.delete(key);
    } else if (add) this.set(key, entry ? new Set([entry, query]) : query);
    else this.delete(key);
  }

  snapshot(key: string) {
    const entry = this.get(key);
    return entry instanceof Set ? [...entry] : entry ? [entry] : [];
  }
}

class ResourceQueries {
  readonly all = new Map<Query, number>();
  private views?: Set<Query>;
  private readonly byId = new Buckets();
  private items?: Buckets;

  update(query: Query, add: boolean, order: number) {
    if (add) this.all.set(query, order);
    else this.all.delete(query);
    const key = query.queryKey;
    this.byId.update(key[3], query, add);
    const item = itemKey(key);
    if (item !== undefined) {
      this.items ??= new Buckets();
      this.items.update(item, query, add);
    }
    // Include legacy non-string headers for the predicate's coercion.
    if (key[2] === "threads" && (key[3] !== "one" || typeof key[4] !== "string")) {
      if (add) {
        this.views ??= new Set();
        this.views.add(query);
      } else this.views?.delete(query);
    }
  }

  snapshot(key: QueryKey, filters: QueryFilters) {
    const ids = key[2] === "threads" && filters.predicate && headers.get(filters.predicate);
    if (ids) {
      if (ids.size + (this.views?.size ?? 0) >= this.all.size) return [...this.all.keys()];
      const selected = [...(this.views ?? [])];
      for (const id of ids) for (const q of this.items?.snapshot(itemId("one", id)) ?? []) selected.push(q);
      return selected.sort((a, b) => (this.all.get(a) ?? 0) - (this.all.get(b) ?? 0));
    }
    const item = itemKey(key, filters);
    if (item !== undefined) return this.items?.snapshot(item) ?? [];
    return typeof key[3] === "string" ? this.byId.snapshot(key[3]) : [...this.all.keys()];
  }
}

const isChannelPage = ({ queryKey: k }: Query) => k[2] === "older-pages" || (k[2] === "channel" && k[4] === "messages");

/** Preserve cache insertion order across latest and older pages, even with custom query hashes. */
export function channelPages(qc: QueryClient) {
  const cache = qc.getQueryCache();
  return cache instanceof WorkspaceQueryCache ? cache.channelPages() : cache.findAll({ predicate: isChannelPage });
}

export class WorkspaceQueryCache extends QueryCache {
  private readonly groups = new Map<string, ResourceQueries>();

  private clearing = false;
  private readonly pages = new Set<Query>();
  private readonly globalKeys = new Buckets();
  private readonly observed = new Map<Query, number | undefined>();
  private sequence = 0;

  channelPages() {
    return this.clearing ? this.getAll().filter(isChannelPage) : [...this.pages];
  }

  private index(query: Query, add: boolean) {
    if (isChannelPage(query)) {
      if (add) this.pages.add(query);
      else this.pages.delete(query);
    }
    if (!add) this.observed.delete(query);
    const root = query.queryKey[0];
    if (root !== "org") return this.globalKeys.update(root, query, add);
    const key = resource(query.queryKey);
    if (!key) {
      if (add && query.observers.length) this.observe(query);
      return;
    }
    let group = this.groups.get(key);
    if (!group) {
      if (!add) return;
      group = new ResourceQueries();
      this.groups.set(key, group);
    }
    group.update(query, add, this.sequence++);
    if (add && query.observers.length) this.observe(query);
    if (!group.all.size) this.groups.delete(key);
  }

  private observe(query: Query) {
    if (!isMessageList(query)) return;
    if (!query.observers.length || this.get(query.queryHash) !== query) this.observed.delete(query);
    else {
      const group = resource(query.queryKey);
      this.observed.set(query, group ? this.groups.get(group)?.all.get(query) : undefined);
    }
  }

  override clear() {
    // Drop the whole index once. Listeners can query, repopulate, interrupt or even
    // clear the cache again while TanStack removes the original snapshot.
    if (this.clearing) return super.clear();
    this.clearing = true;
    this.groups.clear();
    this.pages.clear();
    this.globalKeys.clear();
    this.observed.clear();
    this.sequence = 0;
    try {
      super.clear();
    } finally {
      this.clearing = false;
      for (const q of this.getAll()) this.index(q, true);
    }
  }

  override notify(event: QueryCacheNotifyEvent) {
    if (!this.clearing && (event.type === "added" || event.type === "removed"))
      this.index(event.query, event.type === "added");
    if (!this.clearing && (event.type === "observerAdded" || event.type === "observerRemoved"))
      this.observe(event.query);
    super.notify(event);
  }

  override findAll(filters: QueryFilters = {}) {
    // Exact matches use each query's custom hash function, which can alias unrelated keys.
    const key = filters.queryKey;
    if (this.clearing) return super.findAll(filters);
    if (!key && filters.type === "active" && filters.predicate === isMessageList) {
      // Preserve cache order even after reattachment. Reuse the resource's insertion
      // number for each observed page. A legacy key without one needs the full scan.
      for (const order of this.observed.values()) if (order === undefined) return super.findAll(filters);
      return [...this.observed.keys()]
        .sort((a, b) => (this.observed.get(a) ?? 0) - (this.observed.get(b) ?? 0))
        .filter((q) => matchQuery(filters, q));
    }
    if (!key) return super.findAll(filters);
    if (filters.exact) {
      if (!key.every((part) => typeof part === "string")) return super.findAll(filters);
      const hash = hashKey(key);
      const { queryKey: _key, ...rest } = filters;
      return this.getAll().filter((q) =>
        q.options.queryKeyHashFn ? matchQuery(filters, q) : q.queryHash === hash && matchQuery(rest, q),
      );
    }
    if (typeof key[0] === "string" && key[0] !== "org")
      return this.globalKeys.snapshot(key[0]).filter((q) => matchQuery(filters, q));
    const group = resource(key);
    if (!group) return super.findAll(filters);
    return (
      this.groups
        .get(group)
        ?.snapshot(key, filters)
        .filter((q) => matchQuery(filters, q)) ?? []
    );
  }
}

/** `["org", orgId, "channel", channelId, "messages" | "thread", …]`: what a conversation on screen is made of. */
export const isMessageList = (q: Query) =>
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
    super(config?.queryCache ? config : { ...config, queryCache: new WorkspaceQueryCache() });
    // Back in front: TanStack asks each query whose observers want it (`refetchOnWindowFocus`). The lists of the focus
    // group go together instead (`groupFocusReads`).
    const cache = this.getQueryCache();
    const each = cache.onFocus.bind(cache);
    cache.onFocus = () => (this.focusGroup ? this.focusedTogether(this.focusGroup) : each());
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
