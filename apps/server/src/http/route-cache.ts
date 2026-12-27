import { listenResumedTopic, type PubSub, type RealtimeEvent } from "@dougbot/adapters";
import { CACHE_TOPIC, cachesEnabled } from "@dougbot/engine";
import type { Context, TypedResponse } from "hono";
import type { JSONParsed } from "hono/utils/types";

type JsonResponse<T> = Response & TypedResponse<JSONParsed<T>, 200, "json">;

const utf8Encoder = new TextEncoder();

const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_ENTRY_BYTES = 1024 * 1024;
const MAX_EPOCH_IDS = 100_000;
const DEFAULT_CACHE_CONTROL = "private, no-cache";
const DEFAULT_VARY = "Accept-Encoding";

export interface SerializedJson {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly etag: string;
}

export interface JsonResponseHeaders {
  cacheControl?: string;
  vary?: string;
}

/** Fast weak ETag (`W/"<hash>-<len>"`) over UTF-8 JSON bytes using Bun's native wyhash. */
export function weakEtag(bytes: Uint8Array): string {
  return `W/"${Bun.hash(bytes).toString(36)}-${bytes.byteLength.toString(36)}"`;
}

/** Serialize a JSON value once into UTF-8 bytes and its weak ETag. */
export function serializeJson(value: unknown): SerializedJson {
  const bytes = utf8Encoder.encode(JSON.stringify(value)) as Uint8Array<ArrayBuffer>;
  return { bytes, etag: weakEtag(bytes) };
}

function stripWeak(tag: string): string {
  return tag.startsWith("W/") ? tag.slice(2) : tag;
}

/** Weak ETag comparison per RFC 9110 §13.1.2 (`If-None-Match`). */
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

/**
 * Send pre-serialized JSON with weak `ETag`, `Cache-Control`, and `Vary`, or `304 Not Modified`
 * preserving those headers when `If-None-Match` matches.
 */
export function respondSerializedJson<T>(
  c: Context,
  serialized: SerializedJson,
  options?: JsonResponseHeaders,
): JsonResponse<T> {
  const cacheControl = options?.cacheControl ?? DEFAULT_CACHE_CONTROL;
  const vary = options?.vary ?? DEFAULT_VARY;
  if (matchesIfNoneMatch(c.req.header("if-none-match"), serialized.etag)) {
    return c.newResponse(null, 304, {
      etag: serialized.etag,
      "cache-control": cacheControl,
      vary,
    }) as unknown as JsonResponse<T>;
  }
  return c.newResponse(serialized.bytes, 200, {
    "content-type": "application/json; charset=UTF-8",
    "content-length": String(serialized.bytes.byteLength),
    etag: serialized.etag,
    "cache-control": cacheControl,
    vary,
  }) as unknown as JsonResponse<T>;
}

/** Serialize `value` once, attach weak `ETag`, and answer `304` when `If-None-Match` matches. */
export function respondJsonWithEtag<T>(c: Context, value: T, options?: JsonResponseHeaders): JsonResponse<T> {
  return respondSerializedJson<T>(c, serializeJson(value), options);
}

/** Unwraps `org.broadcast` so listeners inspect the inner domain event type uniformly. */
export function orgEventType(event: RealtimeEvent | undefined): string {
  if (!event || typeof event.type !== "string") return "";
  if (event.type === "org.broadcast") {
    const inner = event.event as { type?: unknown } | undefined;
    if (inner && typeof inner.type === "string") return inner.type;
  }
  return event.type;
}

type PublishListener = (topic: string, event: RealtimeEvent) => void;
const publishListeners = new WeakMap<PubSub, Set<PublishListener>>();

/** Observe publishes on `pubsub` in this process without altering delivery semantics. */
export function listenToPublishes(pubsub: PubSub, listener: PublishListener): () => void {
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
            // A cache listener never interrupts realtime event delivery.
          }
        }
      }
    };
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export interface RouteCacheInvalidator {
  invalidateKey(key: string): void;
  invalidatePrefix(prefix: string): void;
  invalidateOrg(orgId: string): void;
  invalidateUser(userId: string): void;
  invalidateOrgUser(orgId: string, userId: string): void;
  clear(): void;
}

export interface RouteCacheOptions {
  ttlMs: number;
  maxEntries?: number;
  maxBytes?: number;
  maxEntryBytes?: number;
  enabled?: () => boolean;
  now?: () => number;
  cacheControl?: string;
  vary?: string;
  pubsub?: PubSub;
  onPubsub?: (topic: string, event: RealtimeEvent, cache: RouteCacheInvalidator) => void;
}

export interface RouteCacheLoadOptions<T> {
  orgId?: string;
  userId?: string;
  ttlMs?: number;
  /** Runs BEFORE checking cache or coalescing in-flight work, so auth/permission checks are never bypassed. */
  authorize?: () => Promise<void> | void;
  /** Optional predicate to skip caching transient/non-immutable results. */
  shouldCache?: (value: T) => boolean;
}

export interface RouteCacheRespondOptions<T> extends RouteCacheLoadOptions<T>, JsonResponseHeaders {}

interface Entry {
  key: string;
  serialized: SerializedJson;
  expires: number;
  bytes: number;
  orgId?: string;
  userId?: string;
}

interface InFlight {
  promise: Promise<SerializedJson | null>;
  orgId?: string;
  userId?: string;
}

export type RouteCache = ReturnType<typeof createRouteCache>;

/**
 * Bounded, `cachesEnabled()`-gated short-TTL JSON response cache with in-flight singleflight coalescing,
 * weak `ETag` / `304 Not Modified`, epoch-safe prefix/org/user invalidation, and optional pub/sub wiring.
 */
export function createRouteCache(options: RouteCacheOptions) {
  const defaultTtlMs = options.ttlMs;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  const enabled = options.enabled ?? cachesEnabled;
  const now = options.now ?? Date.now;
  const defaultCacheControl = options.cacheControl ?? DEFAULT_CACHE_CONTROL;
  const defaultVary = options.vary ?? DEFAULT_VARY;

  const entries = new Map<string, Entry>();
  const byOrg = new Map<string, Set<string>>();
  const byUser = new Map<string, Set<string>>();
  const inFlight = new Map<string, InFlight>();
  let totalBytes = 0;

  let globalEpoch = 0;
  let prefixEpoch = 0;
  const orgEpochs = new Map<string, number>();
  const userEpochs = new Map<string, number>();

  let stats = { hits: 0, misses: 0, coalesced: 0, stored: 0 };

  const epochOf = (map: Map<string, number>, id: string) => map.get(id) ?? 0;
  const bump = (map: Map<string, number>, id: string) => {
    if (map.size >= MAX_EPOCH_IDS && !map.has(id)) {
      map.clear();
      globalEpoch++;
    }
    map.set(id, epochOf(map, id) + 1);
  };

  function indexAdd(map: Map<string, Set<string>>, bucketId: string | undefined, key: string) {
    if (!bucketId) return;
    let bucket = map.get(bucketId);
    if (!bucket) {
      bucket = new Set();
      map.set(bucketId, bucket);
    }
    bucket.add(key);
  }

  function indexRemove(map: Map<string, Set<string>>, bucketId: string | undefined, key: string) {
    if (!bucketId) return;
    const bucket = map.get(bucketId);
    if (!bucket) return;
    bucket.delete(key);
    if (bucket.size === 0) map.delete(bucketId);
  }

  function drop(entry: Entry) {
    if (entries.get(entry.key) !== entry) return;
    entries.delete(entry.key);
    totalBytes -= entry.bytes;
    indexRemove(byOrg, entry.orgId, entry.key);
    indexRemove(byUser, entry.userId, entry.key);
  }

  function trim() {
    for (const oldest of entries.values()) {
      if (entries.size <= maxEntries && totalBytes <= maxBytes) break;
      drop(oldest);
    }
  }

  function store(entry: Entry) {
    const prev = entries.get(entry.key);
    if (prev) drop(prev);
    entries.set(entry.key, entry);
    totalBytes += entry.bytes;
    indexAdd(byOrg, entry.orgId, entry.key);
    indexAdd(byUser, entry.userId, entry.key);
    trim();
    stats.stored++;
  }

  function lookup(key: string): Entry | undefined {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (entry.expires <= now()) {
      drop(entry);
      return undefined;
    }
    // Refresh LRU order.
    entries.delete(key);
    entries.set(key, entry);
    return entry;
  }

  function invalidateKey(key: string) {
    prefixEpoch++;
    const existing = entries.get(key);
    if (existing) drop(existing);
    inFlight.delete(key);
  }

  function invalidatePrefix(prefix: string) {
    prefixEpoch++;
    for (const [k, entry] of entries) {
      if (k.startsWith(prefix)) drop(entry);
    }
    for (const k of inFlight.keys()) {
      if (k.startsWith(prefix)) inFlight.delete(k);
    }
  }

  function invalidateOrg(orgId: string) {
    bump(orgEpochs, orgId);
    const keys = byOrg.get(orgId);
    if (keys) {
      for (const k of [...keys]) {
        const entry = entries.get(k);
        if (entry) drop(entry);
      }
    }
    for (const [k, meta] of inFlight) {
      if (meta.orgId === orgId) inFlight.delete(k);
    }
  }

  function invalidateUser(userId: string) {
    bump(userEpochs, userId);
    const keys = byUser.get(userId);
    if (keys) {
      for (const k of [...keys]) {
        const entry = entries.get(k);
        if (entry) drop(entry);
      }
    }
    for (const [k, meta] of inFlight) {
      if (meta.userId === userId) inFlight.delete(k);
    }
  }

  function invalidateOrgUser(orgId: string, userId: string) {
    bump(userEpochs, userId);
    const keys = byUser.get(userId);
    if (keys) {
      for (const k of [...keys]) {
        const entry = entries.get(k);
        if (entry && (!entry.orgId || entry.orgId === orgId)) drop(entry);
      }
    }
    for (const [k, meta] of inFlight) {
      if (meta.userId === userId && (!meta.orgId || meta.orgId === orgId)) inFlight.delete(k);
    }
  }

  function clear() {
    globalEpoch++;
    entries.clear();
    byOrg.clear();
    byUser.clear();
    inFlight.clear();
    totalBytes = 0;
  }

  const invalidator: RouteCacheInvalidator = {
    invalidateKey,
    invalidatePrefix,
    invalidateOrg,
    invalidateUser,
    invalidateOrgUser,
    clear,
  };

  const offs: (() => void)[] = [];
  if (options.pubsub) {
    const handleEvent = (topic: string, event: RealtimeEvent) => {
      if (topic === CACHE_TOPIC && event.cache === "membership") {
        const key = typeof event.key === "string" ? event.key : "";
        const [orgId, userId] = key.split(":");
        if (event.op === "delete" && orgId && userId) invalidateOrgUser(orgId, userId);
        else if (event.op === "delete" && orgId) invalidateOrg(orgId);
        else clear();
        return;
      }
      if (topic === listenResumedTopic) {
        clear();
        return;
      }
      if (topic.startsWith("org:")) {
        const orgId = topic.slice(4);
        const type = orgEventType(event);
        if (type === "membership.revoked") {
          const uid = typeof event.userId === "string" ? event.userId : null;
          if (uid) invalidateOrgUser(orgId, uid);
          else invalidateOrg(orgId);
        } else if (
          type === "org.reset" ||
          type === "org.deleting" ||
          type === "org.standing" ||
          type === "roles.changed" ||
          type === "members.changed"
        ) {
          invalidateOrg(orgId);
        }
      }
      options.onPubsub?.(topic, event, invalidator);
    };
    offs.push(listenToPublishes(options.pubsub, handleEvent));
    for (const topic of [CACHE_TOPIC, listenResumedTopic]) {
      offs.push(options.pubsub.subscribe(topic, (event) => handleEvent(topic, event)));
    }
  }

  async function loadSerialized<T>(
    key: string,
    load: () => Promise<T | null>,
    loadOptions?: RouteCacheLoadOptions<T>,
  ): Promise<SerializedJson | null> {
    if (loadOptions?.authorize) await loadOptions.authorize();
    if (!enabled()) {
      if (entries.size > 0) clear();
      const value = await load();
      return value === null || value === undefined ? null : serializeJson(value);
    }
    const hit = lookup(key);
    if (hit) {
      stats.hits++;
      return hit.serialized;
    }
    const pending = inFlight.get(key);
    if (pending) {
      stats.coalesced++;
      return pending.promise;
    }
    stats.misses++;
    const orgId = loadOptions?.orgId;
    const userId = loadOptions?.userId;
    const snapGlobal = globalEpoch;
    const snapPrefix = prefixEpoch;
    const snapOrg = orgId ? epochOf(orgEpochs, orgId) : 0;
    const snapUser = userId ? epochOf(userEpochs, userId) : 0;

    const promise = (async (): Promise<SerializedJson | null> => {
      const value = await load();
      if (value === null || value === undefined) return null;
      const serialized = serializeJson(value);
      const stillValid =
        enabled() &&
        globalEpoch === snapGlobal &&
        prefixEpoch === snapPrefix &&
        (!orgId || epochOf(orgEpochs, orgId) === snapOrg) &&
        (!userId || epochOf(userEpochs, userId) === snapUser);
      if (
        stillValid &&
        serialized.bytes.byteLength <= maxEntryBytes &&
        (loadOptions?.shouldCache ? loadOptions.shouldCache(value) : true)
      ) {
        store({
          key,
          serialized,
          expires: now() + (loadOptions?.ttlMs ?? defaultTtlMs),
          bytes: serialized.bytes.byteLength + serialized.etag.length + key.length,
          orgId,
          userId,
        });
      }
      return serialized;
    })();
    const record: InFlight = { promise, orgId, userId };
    inFlight.set(key, record);
    try {
      return await promise;
    } finally {
      if (inFlight.get(key) === record) inFlight.delete(key);
    }
  }

  async function respond<T>(
    c: Context,
    key: string,
    load: () => Promise<T>,
    respondOptions?: RouteCacheRespondOptions<T>,
  ): Promise<JsonResponse<T>> {
    const serialized = (await loadSerialized(key, load, respondOptions)) as SerializedJson;
    return respondSerializedJson<T>(c, serialized, {
      cacheControl: respondOptions?.cacheControl ?? defaultCacheControl,
      vary: respondOptions?.vary ?? defaultVary,
    });
  }

  return {
    loadSerialized,
    respond,
    invalidateKey,
    invalidatePrefix,
    invalidateOrg,
    invalidateUser,
    invalidateOrgUser,
    clear,
    stats: () => ({ ...stats, entries: entries.size, bytes: totalBytes }),
    resetStats: () => {
      stats = { hits: 0, misses: 0, coalesced: 0, stored: 0 };
    },
    close: () => {
      for (const off of offs.splice(0)) off();
      clear();
    },
  };
}
