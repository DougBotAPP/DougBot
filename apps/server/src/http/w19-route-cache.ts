import { chatActivityTopic, listenResumedTopic, type PubSub, type RealtimeEvent } from "@dougbot/adapters";
import { CACHE_TOPIC, cachesEnabled } from "@dougbot/engine";
import type { Context, TypedResponse } from "hono";
import type { JSONParsed } from "hono/utils/types";

type Json200<T> = Response & TypedResponse<JSONParsed<T>, 200, "json">;

/** Maximum serialized JSON payload kept per cache entry (2 MiB). */
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
/** Reset per-org generation counters past this cardinality to bound memory. */
const MAX_ORG_GENS = 100_000;
/** Ephemeral streaming/presence events that never alter persisted read models. */
const EPHEMERAL_EVENT = /(?:^|[._])(?:delta|draft|typing|pointer|frame)$/;

const utf8Encoder = new TextEncoder();

type PublishListener = (topic: string, event: RealtimeEvent) => void;
const publishListeners = new WeakMap<PubSub, Set<PublishListener>>();

/**
 * Attaches a listener to every in-process `pubsub.publish` call without replacing existing wrappers.
 * Listeners run in `finally` after the publish settles so reads starting afterward observe the update.
 */
function listenToPublishes(pubsub: PubSub, listener: PublishListener): () => void {
  let listeners = publishListeners.get(pubsub);
  if (!listeners) {
    const own = new Set<PublishListener>();
    listeners = own;
    publishListeners.set(pubsub, own);
    const publish = pubsub.publish.bind(pubsub);
    pubsub.publish = async (topic, event) => {
      try {
        return await publish(topic, event);
      } finally {
        for (const l of own) {
          try {
            l(topic, event);
          } catch {
            // A cache listener never breaks event delivery.
          }
        }
      }
    };
  }
  listeners.add(listener);
  const set = listeners;
  return () => {
    set.delete(listener);
  };
}

/** Computes a deterministic weak ETag for a serialized payload. */
export function weakEtag(bytes: Uint8Array): string {
  const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex").slice(0, 16);
  return `W/"${bytes.byteLength.toString(36)}-${hash}"`;
}

function stripWeak(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith("W/") || trimmed.startsWith("w/") ? trimmed.slice(2).trim() : trimmed;
}

/** RFC 9110 §8.8.3.2 weak comparison for `If-None-Match`. */
export function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  const target = stripWeak(etag);
  for (const part of trimmed.split(",")) {
    if (stripWeak(part) === target) return true;
  }
  return false;
}

/**
 * Pure in-flight request coalescer (no post-completion retention).
 * Concurrent callers for the same key share one promise; subsequent calls execute fresh.
 */
export function createSingleflight<V>() {
  const inFlight = new Map<string, Promise<V>>();
  let leaders = 0;
  let coalesced = 0;

  return {
    async run(key: string, load: () => Promise<V>): Promise<V> {
      const active = inFlight.get(key);
      if (active) {
        coalesced++;
        return active;
      }
      leaders++;
      const promise = load();
      inFlight.set(key, promise);
      try {
        return await promise;
      } finally {
        if (inFlight.get(key) === promise) inFlight.delete(key);
      }
    },
    stats: () => ({ leaders, coalesced, inFlight: inFlight.size }),
  };
}

export interface RouteCacheInvalidation {
  /** Invalidate org-prefixed keys on `org:<orgId>` events (default true when `pubsub` is set). */
  org?: boolean;
  /** Invalidate on `channel:<channelId>` and `chat-activity` events. */
  channel?: boolean;
  /** Invalidate `${orgId}:${userId}:` keys on `user:<orgId>:<userId>` events. */
  user?: boolean;
  /** Invalidate the entire cache on any `org:` event (for cross-org views like `/carry`). */
  allOnOrg?: boolean;
}

export interface ValueCacheOptions {
  ttlMs: number;
  maxEntries?: number;
  now?: () => number;
  enabled?: () => boolean;
  pubsub?: PubSub;
  invalidatedBy?: RouteCacheInvalidation;
}

export interface LoadOptions<V> {
  /** Override entry TTL in ms (fixed number or derived from loaded value, e.g. positive vs negative TTL). */
  ttlMs?: number | ((value: V) => number);
  /** Return false to skip storing this value in the cache (e.g. failed auth responses). */
  shouldCache?: (value: V) => boolean;
}

interface ValueEntry<V> {
  value: V;
  expires: number;
}

interface InFlightLoad<V> {
  gen: number;
  promise: Promise<V>;
}

/**
 * Bounded LRU + TTL + singleflight cache gated on `cachesEnabled()` (off in direct-DB unit tests).
 * Keys prefixed with `<orgId>:` support O(keys in org) invalidation via a secondary prefix index.
 * Generation counters prevent an in-flight read started before a write from populating stale data.
 */
export function createValueCache<V>(options: ValueCacheOptions) {
  const defaultTtlMs = options.ttlMs;
  const maxEntries = options.maxEntries ?? 512;
  const now = options.now ?? Date.now;
  const enabled = options.enabled ?? cachesEnabled;

  const entries = new Map<string, ValueEntry<V>>();
  const byPrefix = new Map<string, Set<string>>();
  const inFlight = new Map<string, InFlightLoad<V>>();
  const orgGen = new Map<string, number>();
  let globalGen = 0;
  const stats = { hits: 0, misses: 0, coalesced: 0, stored: 0, invalidations: 0 };

  const rootPrefixOf = (key: string): string | null => {
    const colon = key.indexOf(":");
    return colon > 0 ? key.slice(0, colon + 1) : null;
  };

  const genForKey = (key: string): number => {
    const prefix = rootPrefixOf(key);
    return globalGen * 1_000_003 + (prefix ? (orgGen.get(prefix) ?? 0) : 0);
  };

  const bumpPrefixGen = (prefix: string) => {
    if (orgGen.size >= MAX_ORG_GENS && !orgGen.has(prefix)) {
      orgGen.clear();
      globalGen++;
    }
    orgGen.set(prefix, (orgGen.get(prefix) ?? 0) + 1);
  };

  const indexAdd = (key: string) => {
    const prefix = rootPrefixOf(key);
    if (!prefix) return;
    let bucket = byPrefix.get(prefix);
    if (!bucket) {
      bucket = new Set();
      byPrefix.set(prefix, bucket);
    }
    bucket.add(key);
  };

  const indexRemove = (key: string) => {
    const prefix = rootPrefixOf(key);
    if (!prefix) return;
    const bucket = byPrefix.get(prefix);
    if (!bucket) return;
    bucket.delete(key);
    if (bucket.size === 0) byPrefix.delete(prefix);
  };

  const removeEntry = (key: string) => {
    if (entries.delete(key)) indexRemove(key);
  };

  function get(key: string): V | undefined {
    if (!enabled()) return undefined;
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (entry.expires <= now()) {
      removeEntry(key);
      return undefined;
    }
    // Refresh LRU order.
    entries.delete(key);
    entries.set(key, entry);
    return entry.value;
  }

  function set(key: string, value: V, ttlMs = defaultTtlMs) {
    if (!enabled() || ttlMs <= 0) return;
    const existed = entries.has(key);
    if (existed) {
      entries.delete(key);
    } else if (entries.size >= maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) removeEntry(oldest);
    }
    entries.set(key, { value, expires: now() + ttlMs });
    if (!existed) indexAdd(key);
    stats.stored++;
  }

  async function getOrLoad(key: string, load: () => Promise<V>, loadOpts?: LoadOptions<V>): Promise<V> {
    if (!enabled()) return load();
    const hit = get(key);
    if (hit !== undefined) {
      stats.hits++;
      return hit;
    }
    const gen = genForKey(key);
    const active = inFlight.get(key);
    if (active && active.gen === gen) {
      stats.coalesced++;
      return active.promise;
    }
    stats.misses++;
    const promise = load();
    const record: InFlightLoad<V> = { gen, promise };
    inFlight.set(key, record);
    try {
      const value = await promise;
      if (enabled() && genForKey(key) === gen && (loadOpts?.shouldCache?.(value) ?? true)) {
        const ttl = typeof loadOpts?.ttlMs === "function" ? loadOpts.ttlMs(value) : (loadOpts?.ttlMs ?? defaultTtlMs);
        if (ttl > 0) set(key, value, ttl);
      }
      return value;
    } finally {
      if (inFlight.get(key) === record) inFlight.delete(key);
    }
  }

  function invalidateKey(key: string) {
    stats.invalidations++;
    const prefix = rootPrefixOf(key);
    if (prefix) bumpPrefixGen(prefix);
    else globalGen++;
    removeEntry(key);
    inFlight.delete(key);
  }

  function invalidatePrefix(prefix: string) {
    stats.invalidations++;
    const root = rootPrefixOf(prefix);
    if (root) bumpPrefixGen(root);
    else globalGen++;
    const candidates = root ? byPrefix.get(root) : undefined;
    if (candidates) {
      for (const k of [...candidates]) {
        if (k.startsWith(prefix)) removeEntry(k);
      }
    } else {
      for (const k of [...entries.keys()]) {
        if (k.startsWith(prefix)) removeEntry(k);
      }
    }
    for (const k of [...inFlight.keys()]) {
      if (k.startsWith(prefix)) inFlight.delete(k);
    }
  }

  function invalidateOrg(orgId: string) {
    invalidatePrefix(`${orgId}:`);
  }

  function invalidateUser(orgId: string, userId: string) {
    invalidatePrefix(`${orgId}:${userId}:`);
  }

  function invalidateAll() {
    stats.invalidations++;
    globalGen++;
    entries.clear();
    byPrefix.clear();
    inFlight.clear();
  }

  const offs: (() => void)[] = [];
  if (options.pubsub) {
    const inv = options.invalidatedBy ?? { org: true };
    const onEvent = (topic: string, event: RealtimeEvent | undefined) => {
      const type = typeof event?.type === "string" ? event.type : "";
      if (EPHEMERAL_EVENT.test(type)) return;
      const record = (event ?? {}) as Record<string, unknown>;
      if (topic.startsWith("org:")) {
        if (inv.allOnOrg) {
          invalidateAll();
          return;
        }
        if (inv.org !== false) invalidateOrg(topic.slice(4));
        return;
      }
      if (topic.startsWith("user:")) {
        if (!inv.user) return;
        const parts = topic.split(":");
        const orgId = parts[1];
        const userId = parts[2];
        if (orgId && userId) invalidateUser(orgId, userId);
        else if (orgId) invalidateOrg(orgId);
        return;
      }
      if (topic.startsWith("channel:") || topic === chatActivityTopic) {
        if (!inv.channel) return;
        if (typeof record.orgId === "string" && record.orgId) invalidateOrg(record.orgId);
        else invalidateAll();
        return;
      }
      if (topic === CACHE_TOPIC) {
        if (record.op === "clear") {
          invalidateAll();
          return;
        }
        const key = typeof record.key === "string" ? record.key : "";
        const orgId = key.split(":")[0];
        if (orgId) invalidateOrg(orgId);
        else invalidateAll();
        return;
      }
      if (topic === listenResumedTopic) {
        invalidateAll();
      }
    };
    offs.push(listenToPublishes(options.pubsub, onEvent));
    offs.push(options.pubsub.subscribe(listenResumedTopic, (ev) => onEvent(listenResumedTopic, ev)));
    offs.push(options.pubsub.subscribe(CACHE_TOPIC, (ev) => onEvent(CACHE_TOPIC, ev)));
    if (inv.channel) {
      offs.push(options.pubsub.subscribe(chatActivityTopic, (ev) => onEvent(chatActivityTopic, ev)));
    }
  }

  return {
    get,
    set,
    getOrLoad,
    invalidateKey,
    invalidatePrefix,
    invalidateOrg,
    invalidateUser,
    invalidateAll,
    clear: invalidateAll,
    stats: () => ({ ...stats, size: entries.size }),
    close: () => {
      for (const off of offs.splice(0)) off();
      invalidateAll();
    },
  };
}

interface CachedJsonEntry {
  bytes: Uint8Array<ArrayBuffer>;
  etag: string;
}

export interface JsonRouteCacheOptions extends ValueCacheOptions {
  /** Emit weak ETags and honor `If-None-Match` -> `304 Not Modified` (default true). */
  etag?: boolean;
}

/**
 * Responds with JSON plus a weak ETag, returning `304 Not Modified` when `If-None-Match` matches.
 * Stateless: always reflects freshly loaded data while avoiding transfer bytes on unchanged polls.
 */
export function respondWithWeakEtag<T>(c: Context, data: T): Json200<T> {
  const bytes = utf8Encoder.encode(JSON.stringify(data)) as Uint8Array<ArrayBuffer>;
  const etag = weakEtag(bytes);
  if (matchesIfNoneMatch(c.req.header("if-none-match"), etag)) {
    return c.body(null, 304, { etag }) as unknown as Json200<T>;
  }
  return c.newResponse(bytes, 200, {
    "content-type": "application/json; charset=UTF-8",
    etag,
  }) as unknown as Json200<T>;
}

/**
 * Route-level JSON response cache combining bounded LRU + TTL + singleflight + optional weak ETag/304.
 * Strictly gated on `cachesEnabled()`: when disabled, invokes `load()` directly via `c.json(...)`.
 */
export function createJsonRouteCache(options: JsonRouteCacheOptions) {
  const defaultEtag = options.etag ?? true;
  const enabled = options.enabled ?? cachesEnabled;
  const store = createValueCache<CachedJsonEntry>(options);

  async function respond<T>(
    c: Context,
    key: string,
    load: () => Promise<T>,
    opts?: { ttlMs?: number; etag?: boolean },
  ): Promise<Json200<T>> {
    if (!enabled()) return c.json(await load(), 200) as unknown as Json200<T>;
    const entry = await store.getOrLoad(
      key,
      async () => {
        const data = await load();
        const bytes = utf8Encoder.encode(JSON.stringify(data)) as Uint8Array<ArrayBuffer>;
        return { bytes, etag: weakEtag(bytes) };
      },
      {
        ttlMs: opts?.ttlMs,
        shouldCache: (e) => e.bytes.byteLength <= MAX_ENTRY_BYTES,
      },
    );
    const useEtag = opts?.etag ?? defaultEtag;
    if (useEtag && matchesIfNoneMatch(c.req.header("if-none-match"), entry.etag)) {
      return c.body(null, 304, { etag: entry.etag }) as unknown as Json200<T>;
    }
    const headers: Record<string, string> = { "content-type": "application/json; charset=UTF-8" };
    if (useEtag) headers.etag = entry.etag;
    return c.newResponse(entry.bytes, 200, headers) as unknown as Json200<T>;
  }

  return {
    respond,
    invalidateKey: store.invalidateKey,
    invalidatePrefix: store.invalidatePrefix,
    invalidateOrg: store.invalidateOrg,
    invalidateUser: store.invalidateUser,
    invalidateAll: store.invalidateAll,
    clear: store.clear,
    stats: store.stats,
    close: store.close,
  };
}

/** Runs a mutation and synchronously invalidates affected caches in `finally` before returning. */
export async function invalidateAfter<T>(run: () => Promise<T>, invalidate: () => void): Promise<T> {
  try {
    return await run();
  } finally {
    invalidate();
  }
}
