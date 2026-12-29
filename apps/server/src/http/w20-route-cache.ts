import { listenResumedTopic, type PubSub, type RealtimeEvent } from "@dougbot/adapters";
import { CACHE_TOPIC, cachesEnabled } from "@dougbot/engine";
import type { Context } from "hono";
import type { TypedResponse } from "hono/types";

const DEFAULT_MAX_ENTRIES = 512;
const MAX_ORG_GENERATIONS = 50_000;
const DEFAULT_CACHE_TOPICS = ["membership", "orgs"] as const;

type PublishListener = (topic: string, event: RealtimeEvent) => void;
const publishListeners = new WeakMap<PubSub, Set<PublishListener>>();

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
        for (const fn of own) {
          try {
            fn(topic, event);
          } catch {
            // A cache invalidation listener never interrupts event delivery.
          }
        }
      }
    };
  }
  listeners.add(listener);
  const set = listeners;
  return () => void set.delete(listener);
}

function stripWeak(tag: string): string {
  return tag.startsWith("W/") ? tag.slice(2) : tag;
}

/** RFC 9110 weak comparison for `If-None-Match` against a route's ETag. */
export function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  const target = stripWeak(etag);
  for (const part of trimmed.split(",")) {
    const candidate = part.trim();
    if (!candidate) continue;
    if (candidate === "*" || stripWeak(candidate) === target) return true;
  }
  return false;
}

/** Fast weak ETag built from a route prefix and string fingerprint. */
export function weakEtagFrom(prefix: string, input: string): string {
  return `W/"${prefix}-${Bun.hash(input).toString(36)}"`;
}

export interface RouteCacheInvalidator {
  invalidate(key: string): void;
  invalidatePrefix(prefix: string): void;
  invalidateOrg(orgId: string): void;
  clear(): void;
}

export interface RouteCacheOptions<T> {
  /** Short prefix used for default weak ETags (e.g. `"pro"`, `"tw"`). */
  prefix: string;
  /** Time to live in milliseconds while server caches are enabled. */
  ttlMs: number;
  /** Maximum cached entries before LRU eviction (default 512). */
  max?: number;
  /** Optional custom weak ETag builder (avoids hashing or serializing when sending 304). */
  etag?: (value: T) => string;
  /** Optional pub/sub bus for invalidating cached reads on cross-process or background changes. */
  pubsub?: PubSub;
  /** Engine cache names on `CACHE_TOPIC` that invalidate this route's org entries (default `["membership", "orgs"]`). */
  cacheTopics?: readonly string[];
  /** Optional hook notified on local `pubsub.publish` calls (e.g. artifact or user events). */
  onPublish?: (topic: string, event: RealtimeEvent, cache: RouteCacheInvalidator) => void;
  /** Optional clock override for deterministic tests (default `Date.now`). */
  now?: () => number;
  /** Optional gate override for deterministic tests (default `cachesEnabled`). */
  enabled?: () => boolean;
}

interface CacheEntry<T> {
  value: T;
  etag: string;
  json: string | null;
  expires: number;
}

export interface RouteCache<T> extends RouteCacheInvalidator {
  /** Reads from LRU+TTL cache or coalesces concurrent loads via generation-guarded singleflight. */
  getOrLoad(key: string, load: () => Promise<T>): Promise<{ value: T; etag: string }>;
  /** Loads (or serves cached) JSON with `Cache-Control: private, no-cache`, weak `ETag`, and `304 Not Modified`. */
  respond(c: Context, key: string, load: () => Promise<T>): Promise<TypedResponse<T, 200, "json">>;
  stats(): { hits: number; misses: number; coalesced: number; notModified: number; entries: number };
  close(): void;
}

function orgOf(key: string): string | null {
  const colon = key.indexOf(":");
  return colon > 0 ? key.slice(0, colon) : null;
}

/**
 * Bounded per-route LRU+TTL cache with generation-guarded singleflight and weak `ETag` / `304 Not Modified`
 * support. Caching and singleflight are gated by `cachesEnabled()` so DB-mutating unit tests always read fresh rows,
 * while weak ETag / `304` negotiation always works cleanly.
 */
export function createRouteCache<T>(options: RouteCacheOptions<T>): RouteCache<T> {
  const { prefix, ttlMs } = options;
  const max = Math.max(1, options.max ?? DEFAULT_MAX_ENTRIES);
  const now = options.now ?? Date.now;
  const enabled = options.enabled ?? cachesEnabled;
  const customEtag = options.etag;

  const entries = new Map<string, CacheEntry<T>>();
  /** Secondary index by leading `<orgId>:` prefix so `invalidateOrg` is O(keys in org). */
  const byOrg = new Map<string, Set<string>>();
  const inFlight = new Map<string, Promise<CacheEntry<T>>>();

  let globalGen = 0;
  const orgGens = new Map<string, number>();
  const stats = { hits: 0, misses: 0, coalesced: 0, notModified: 0 };

  const orgGenOf = (orgId: string | null) => (orgId ? (orgGens.get(orgId) ?? 0) : 0);
  const bumpOrgGen = (orgId: string) => {
    if (orgGens.size >= MAX_ORG_GENERATIONS && !orgGens.has(orgId)) {
      orgGens.clear();
      globalGen++;
    }
    orgGens.set(orgId, (orgGens.get(orgId) ?? 0) + 1);
  };

  function indexAdd(key: string) {
    const orgId = orgOf(key);
    if (!orgId) return;
    let bucket = byOrg.get(orgId);
    if (!bucket) {
      bucket = new Set();
      byOrg.set(orgId, bucket);
    }
    bucket.add(key);
  }

  function indexRemove(key: string) {
    const orgId = orgOf(key);
    if (!orgId) return;
    const bucket = byOrg.get(orgId);
    if (!bucket) return;
    bucket.delete(key);
    if (bucket.size === 0) byOrg.delete(orgId);
  }

  function deleteEntry(key: string) {
    if (entries.delete(key)) indexRemove(key);
  }

  function getEntry(key: string): CacheEntry<T> | undefined {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (entry.expires <= now()) {
      deleteEntry(key);
      return undefined;
    }
    entries.delete(key);
    entries.set(key, entry);
    return entry;
  }

  function setEntry(key: string, entry: CacheEntry<T>) {
    const existed = entries.has(key);
    if (existed) {
      entries.delete(key);
    } else if (entries.size >= max) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) deleteEntry(oldest);
    }
    entries.set(key, entry);
    if (!existed) indexAdd(key);
  }

  function makeEntry(value: T, expires: number): CacheEntry<T> {
    if (customEtag) {
      return { value, etag: customEtag(value), json: null, expires };
    }
    const json = JSON.stringify(value);
    return { value, etag: weakEtagFrom(prefix, json), json, expires };
  }

  function invalidate(key: string) {
    deleteEntry(key);
    inFlight.delete(key);
  }

  function invalidatePrefix(keyPrefix: string) {
    const orgId = orgOf(keyPrefix);
    const candidates = orgId ? (byOrg.get(orgId) ?? []) : entries.keys();
    for (const key of [...candidates]) {
      if (key.startsWith(keyPrefix)) deleteEntry(key);
    }
    for (const key of [...inFlight.keys()]) {
      if (key.startsWith(keyPrefix)) inFlight.delete(key);
    }
  }

  function invalidateOrg(orgId: string) {
    bumpOrgGen(orgId);
    const bucket = byOrg.get(orgId);
    if (bucket) {
      for (const key of bucket) entries.delete(key);
      byOrg.delete(orgId);
    }
    const orgPrefix = `${orgId}:`;
    for (const key of [...inFlight.keys()]) {
      if (key.startsWith(orgPrefix)) inFlight.delete(key);
    }
  }

  function clear() {
    globalGen++;
    orgGens.clear();
    entries.clear();
    byOrg.clear();
    inFlight.clear();
  }

  const invalidator: RouteCacheInvalidator = { invalidate, invalidatePrefix, invalidateOrg, clear };

  const offs: (() => void)[] = [];
  if (options.pubsub) {
    const cacheTopics = new Set(options.cacheTopics ?? DEFAULT_CACHE_TOPICS);
    offs.push(
      options.pubsub.subscribe(CACHE_TOPIC, (event) => {
        const cache = typeof event.cache === "string" ? event.cache : "";
        const op = typeof event.op === "string" ? event.op : "";
        if (!cache || !cacheTopics.has(cache)) return;
        if (op === "clear") {
          clear();
          return;
        }
        const key = typeof event.key === "string" ? event.key : "";
        const targetOrg = orgOf(key) ?? (key || null);
        if (targetOrg) invalidateOrg(targetOrg);
        else clear();
      }),
    );
    offs.push(options.pubsub.subscribe(listenResumedTopic, () => clear()));
    if (options.onPublish) {
      const onPublish = options.onPublish;
      offs.push(listenToPublishes(options.pubsub, (topic, event) => onPublish(topic, event, invalidator)));
    }
  }

  async function loadEntry(key: string, load: () => Promise<T>): Promise<CacheEntry<T>> {
    if (!enabled()) {
      stats.misses++;
      return makeEntry(await load(), 0);
    }
    const hit = getEntry(key);
    if (hit) {
      stats.hits++;
      return hit;
    }
    const running = inFlight.get(key);
    if (running) {
      stats.coalesced++;
      return running;
    }
    stats.misses++;
    const orgId = orgOf(key);
    const startGlobal = globalGen;
    const startOrg = orgGenOf(orgId);
    const { promise: mine, resolve, reject } = Promise.withResolvers<CacheEntry<T>>();
    inFlight.set(key, mine);
    try {
      resolve(load().then((value) => makeEntry(value, now() + ttlMs)));
    } catch (error) {
      reject(error);
    }
    try {
      const entry = await mine;
      if (enabled() && inFlight.get(key) === mine && globalGen === startGlobal && orgGenOf(orgId) === startOrg) {
        setEntry(key, entry);
      }
      return entry;
    } finally {
      if (inFlight.get(key) === mine) inFlight.delete(key);
    }
  }

  async function getOrLoad(key: string, load: () => Promise<T>): Promise<{ value: T; etag: string }> {
    const entry = await loadEntry(key, load);
    return { value: entry.value, etag: entry.etag };
  }

  async function respond(c: Context, key: string, load: () => Promise<T>): Promise<TypedResponse<T, 200, "json">> {
    const entry = await loadEntry(key, load);
    c.header("cache-control", "private, no-cache");
    c.header("etag", entry.etag);
    if (matchesIfNoneMatch(c.req.header("if-none-match"), entry.etag)) {
      stats.notModified++;
      return c.body(null, 304) as unknown as TypedResponse<T, 200, "json">;
    }
    let serialized = entry.json;
    if (serialized === null) {
      serialized = JSON.stringify(entry.value);
      entry.json = serialized;
    }
    c.header("content-type", "application/json");
    return c.body(serialized, 200) as unknown as TypedResponse<T, 200, "json">;
  }

  return {
    getOrLoad,
    respond,
    invalidate,
    invalidatePrefix,
    invalidateOrg,
    clear,
    stats: () => ({ ...stats, entries: entries.size }),
    close: () => {
      for (const off of offs.splice(0)) off();
      clear();
    },
  };
}
