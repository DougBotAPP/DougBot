import { AsyncLocalStorage } from "node:async_hooks";
import { listenResumedTopic, type PubSub } from "@dougbot/adapters";

/**
 * Per-process caches for data read on every run but rarely changed (agent
 * config, org settings, channel rows and members, scopes, connections,
 * credential rows). A write invalidates at once in this process and, through
 * `shareCacheInvalidations`, in every other one on the database (the app and
 * its workers); the short TTL covers an invalidation lost on the way.
 * Decrypted secrets are never cached, only database rows.
 */
let enabled = false;

/**
 * Caching is off unless the server turns it on (`enableCaches()`): tests write
 * the database directly and expect every read to see it.
 */
export function enableCaches(on = true) {
  enabled = on;
  if (!on) clearCaches();
}

export const cachesEnabled = () => enabled;

export class TtlCache<V> {
  private readonly entries = new Map<string, { value: V; expires: number }>();
  /** Secondary index by leading `<orgId>:` prefix so `deletePrefix` is O(keys in org) instead of O(max). */
  private readonly byPrefix = new Map<string, Set<string>>();
  /** Loads under way by key: a miss while one runs waits for it instead of reading the database again. */
  private readonly loading = new Map<string, Promise<V>>();
  constructor(
    private readonly ttlMs: number,
    private readonly max = 5000,
  ) {}

  private prefixOf(key: string): string | null {
    const colon = key.indexOf(":");
    return colon > 0 ? key.slice(0, colon + 1) : null;
  }

  private indexAdd(key: string) {
    const prefix = this.prefixOf(key);
    if (!prefix) return;
    let bucket = this.byPrefix.get(prefix);
    if (!bucket) {
      bucket = new Set();
      this.byPrefix.set(prefix, bucket);
    }
    bucket.add(key);
  }

  private indexRemove(key: string) {
    const prefix = this.prefixOf(key);
    if (!prefix) return;
    const bucket = this.byPrefix.get(prefix);
    if (!bucket) return;
    bucket.delete(key);
    if (bucket.size === 0) this.byPrefix.delete(prefix);
  }

  private entry(key: string) {
    const e = this.entries.get(key);
    if (!e) return undefined;
    if (e.expires < Date.now()) {
      this.entries.delete(key);
      this.indexRemove(key);
      return undefined;
    }
    if (this.entries.size > this.max >> 1) {
      this.entries.delete(key);
      this.entries.set(key, e);
    }
    return e;
  }

  get(key: string): V | undefined {
    return this.entry(key)?.value;
  }

  set(key: string, value: V) {
    this.loading.delete(key);
    const existed = this.entries.has(key);
    if (existed) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.max) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) {
        this.entries.delete(oldest);
        this.indexRemove(oldest);
      }
    }
    this.entries.set(key, { value, expires: Date.now() + this.ttlMs });
    if (!existed) this.indexAdd(key);
  }

  /** Told of each invalidation made in this process (`shareCacheInvalidations`). */
  onInvalidate?: (op: CacheOp, key: string) => void;

  delete(key: string) {
    this.apply("delete", key);
    this.onInvalidate?.("delete", key);
  }

  /** Updates this process's cached entry in place and notifies other processes to invalidate `key`. */
  updateAndNotify(key: string, value: V) {
    this.set(key, value);
    this.onInvalidate?.("delete", key);
  }

  /** Drops every key starting with `prefix` (e.g. everything of one org). */
  deletePrefix(prefix: string) {
    this.apply("deletePrefix", prefix);
    this.onInvalidate?.("deletePrefix", prefix);
  }

  clear() {
    this.apply("clear", "");
    this.onInvalidate?.("clear", "");
  }

  /** An invalidation, here only: another process's, which it already told everyone. */
  apply(op: CacheOp, key: string) {
    if (op === "clear") {
      this.entries.clear();
      this.byPrefix.clear();
      this.loading.clear();
      return;
    }
    if (op === "delete") {
      if (this.entries.delete(key)) this.indexRemove(key);
      this.loading.delete(key);
      return;
    }
    const root = this.prefixOf(key);
    const candidates = root ? (this.byPrefix.get(root) ?? []) : this.entries.keys();
    for (const k of candidates) {
      if (k.startsWith(key)) {
        this.entries.delete(k);
        this.indexRemove(k);
      }
    }
    for (const k of this.loading.keys()) if (k.startsWith(key)) this.loading.delete(k);
  }

  /**
   * Returns the cached value or loads, caches and returns it (`undefined`/null results are cached too, unless `keep`
   * refuses them). A load an invalidation overtook (here or from another process) is returned but not kept: its read
   * may predate the write. Misses while a load of the key runs share it, unless an invalidation came after it began;
   * a value `keep` refuses isn't shared either (each of them loads again), as it wouldn't be cached.
   */
  async getOrLoad(key: string, load: () => Promise<V>, keep?: (value: V) => boolean): Promise<V> {
    if (!enabled) return load();
    const hit = this.entry(key);
    if (hit) return hit.value;
    const running = this.loading.get(key);
    if (running) {
      const value = await running;
      return (keep?.(value) ?? true) ? value : load();
    }
    // Register before invoking user code. A write, including one in load or keep, retires this exact read.
    const { promise: mine, resolve, reject } = Promise.withResolvers<V>();
    this.loading.set(key, mine);
    try {
      resolve(load());
    } catch (error) {
      reject(error);
    }
    try {
      const value = await mine;
      if ((keep?.(value) ?? true) && this.loading.get(key) === mine) this.set(key, value);
      return value;
    } finally {
      if (this.loading.get(key) === mine) this.loading.delete(key);
    }
  }

  /**
   * Batch counterpart to `getOrLoad`: returns cached entries, shares loads already in flight, and fetches the remaining
   * misses in one `load(missing)` call. A key invalidated (here or from another process) or overwritten while `load`
   * runs is retired from `this.loading`, so its result is returned to this caller without being cached.
   */
  async getOrLoadMany(
    keys: readonly string[],
    load: (missing: string[]) => Promise<Map<string, V>>,
    keep?: (value: V) => boolean,
  ): Promise<Map<string, V>> {
    const unique = [...new Set(keys)];
    if (unique.length === 0) return new Map();
    if (!enabled) return load(unique);

    const out = new Map<string, V>();
    const waiting: [string, Promise<V>][] = [];
    const missing: string[] = [];
    for (const key of unique) {
      const hit = this.entry(key);
      if (hit) {
        out.set(key, hit.value);
        continue;
      }
      const running = this.loading.get(key);
      if (running) {
        waiting.push([key, running]);
        continue;
      }
      missing.push(key);
    }

    const loadMissing = async () => {
      if (missing.length === 0) return;
      const resolvers = new Map<
        string,
        { promise: Promise<V>; resolve: (value: V | PromiseLike<V>) => void; reject: (reason?: unknown) => void }
      >();
      for (const key of missing) {
        const r = Promise.withResolvers<V>();
        // Prevent unhandled-rejection noise when `load` fails and no concurrent waiter observed this key's promise.
        r.promise.catch(() => {});
        resolvers.set(key, r);
        this.loading.set(key, r.promise);
      }
      try {
        const loaded = await load(missing);
        for (const [key, r] of resolvers) {
          if (!loaded.has(key)) {
            if (this.loading.get(key) === r.promise) this.loading.delete(key);
            r.reject(new Error(`Cache batch load omitted key: ${key}`));
            continue;
          }
          const value = loaded.get(key) as V;
          if (enabled && (keep?.(value) ?? true) && this.loading.get(key) === r.promise) this.set(key, value);
          else if (this.loading.get(key) === r.promise) this.loading.delete(key);
          out.set(key, value);
          r.resolve(value);
        }
      } catch (error) {
        for (const [key, r] of resolvers) {
          if (this.loading.get(key) === r.promise) this.loading.delete(key);
          r.reject(error);
        }
        throw error;
      }
    };

    const awaitWaiting = async () => {
      if (waiting.length === 0) return;
      const settled = await Promise.all(waiting.map(async ([key, promise]) => [key, await promise] as const));
      const reload: string[] = [];
      for (const [key, value] of settled) {
        if (keep && !keep(value)) reload.push(key);
        else out.set(key, value);
      }
      if (reload.length > 0) {
        const fresh = await load(reload);
        for (const key of reload) if (fresh.has(key)) out.set(key, fresh.get(key) as V);
      }
    };

    await Promise.all([loadMissing(), awaitWaiting()]);
    return out;
  }
}

const TTL_MS = 30_000;

/** The engine's caches, keyed `orgId:id`. Invalidated by the functions that write them. */
export const caches = {
  agents: new TtlCache<unknown>(TTL_MS),
  orgs: new TtlCache<unknown>(TTL_MS),
  channels: new TtlCache<unknown>(TTL_MS),
  channelMembers: new TtlCache<unknown>(TTL_MS),
  /** Per-channel read receipts (`orgId:channelId` -> Map<userId, iso>), updated on `markChannelRead`. */
  channelReads: new TtlCache<Map<string, string>>(120_000),
  /** Per-channel latest top-level message page (`orgId:channelId`), write-through on plain posts. */
  channelLatest: new TtlCache<unknown>(120_000, 500),
  /** Recently inserted/read messages (`orgId:messageId`), invalidated on edits/deletes/meta updates. */
  recentMessages: new TtlCache<unknown>(30_000, 4000),
  /** User display names (`userId` -> name | null), invalidated on user profile updates. */
  userNames: new TtlCache<string | null>(60_000, 4000),
  /** User app locales (`userId` -> locale | null), invalidated on `setMyLocale`. */
  userLocales: new TtlCache<string | null>(60_000, 4000),
  /** Per-channel pinned message IDs (`orgId:channelId` -> Set<messageId>), invalidated on pin/unpin. */
  channelPins: new TtlCache<Set<string>>(TTL_MS),
  /** Per-channel permission overrides (`orgId:channelId` and `orgId:all`), invalidated on override/role/channel edits. */
  channelOverrides: new TtlCache<unknown>(TTL_MS),
  /** Per-org settings rows (`orgId:settings`), invalidated on settings writes. */
  orgSettings: new TtlCache<unknown>(TTL_MS),
  /** Per-org / per-agent resource presence & config (whatsapp accounts, sandbox, skills, profiles, etc.). */
  orgResources: new TtlCache<unknown>(TTL_MS),
  /** Immutable run header fields (`orgId:runId`: agentId, channelId, threadRootId, triggerMessageId, background). */
  runHeaders: new TtlCache<unknown>(24 * 3600_000, 10_000),
  /** Pinned installation owner userId (rarely changes; invalidated on signup/account deletion). */
  pinnedOwner: new TtlCache<unknown>(60_000, 10),
  scopes: new TtlCache<unknown>(TTL_MS),
  connections: new TtlCache<unknown>(TTL_MS),
  credentials: new TtlCache<unknown>(TTL_MS),
  /** Whether an org has any active context item (skips memory retrieval for empty orgs). */
  contextPresence: new TtlCache<unknown>(TTL_MS),
  /** Whether a thread's context range from another channel is still visible to everyone in the thread. */
  rangeVisible: new TtlCache<unknown>(TTL_MS),
  /** A person's time zone in an org, else the org's (`orgId:userId`): the "Now" block of every run. */
  zones: new TtlCache<unknown>(TTL_MS),
  /** A conversation's session boundaries (docs/adr/doug-0056-conversation-sessions.md), read on every run there. */
  sessions: new TtlCache<unknown>(TTL_MS),
  /**
   * A person's membership (`getMembership`, `orgId:userId`), read by nearly every request and socket check. Only a
   * membership is kept, never its absence, so someone who just joined is let in at once.
   */
  membership: new TtlCache<unknown>(5_000),
  /** An org's standing (`standing.ts`), read before every model and computer call: a hold bites within 5 s everywhere. */
  standing: new TtlCache<unknown>(5_000),
  /** Whether an org spent its platform AI for the month (`limits.ts`), read before every Jev call and route. */
  platformSpend: new TtlCache<unknown>(60_000),
  /**
   * What a message's chain roots in (`messageRoot`). Its links never change, so it is kept a day: a wake after a wait
   * (a follow-up, CI, an approval) walks only its newest links, never the whole chain again (2 queries a link).
   */
  messageRoots: new TtlCache<unknown>(24 * 3600_000, 20_000),
  /** Runs that read outside content (`runReadOutside`): only `true` is kept, since it never turns false. */
  readOutsideRuns: new TtlCache<true>(3600_000, 20_000),
  /** The workspace's devices by name (`deviceRoster`): a run's prompt and its tool lists read it once. */
  deviceRoster: new TtlCache<unknown>(5_000),
  /** A week of usage per routine (`orgId:routineIds`), summed for the routines list. */
  routineWeekUsage: new TtlCache<unknown>(60_000, 1000),
  /** Workspace-wide common instructions and group instructions (`${orgId}:org` / `${orgId}:groups`). */
  commonInstructions: new TtlCache<unknown>(TTL_MS),
  /**
   * Whether a workspace uses the board or the client portal (`portalNamesBlock`, `${orgId}:portal`), read on every run. It
   * turns true once a first client or card exists, where a minute late is harmless, so a TTL covers it; turning Gestão
   * off or on drops it (`projectManagementChanged`).
   */
  portalInUse: new TtlCache<boolean>(60_000),
  /**
   * A search query's vector (`gateway.embed`, `orgId:hash` of the provider, model and text): the same text always has
   * the same vector, so nothing invalidates it: a day, so an hourly or daily routine's brief is embedded once. Capped,
   * as each is about 8 KB.
   */
  queryVectors: new TtlCache<unknown>(24 * 3600_000, 1000),
  /** Light previews of design review slides (`orgId:config:previewKey`), avoiding repeated bucket reads. */
  designPreviews: new TtlCache<{ body: Uint8Array; contentType: string }>(3600_000, 200),
  /** Active artifact rows (`orgId:artifactId`), invalidated on every artifact write/share/delete/restore. */
  artifacts: new TtlCache<unknown>(TTL_MS, 5000),
  /** Immutable artifact version rows (`orgId:artifactId:version`), invalidated on storage migration or purge. */
  artifactVersions: new TtlCache<unknown>(300_000, 10_000),
  /** Active storage config DB row per org (`orgId:active`, never decrypted secrets), invalidated on storage switch. */
  storageConfig: new TtlCache<unknown>(TTL_MS, 1000),
  /** Workspace limits row (`orgId:limits`), invalidated on `setOrgLimits`. */
  orgLimits: new TtlCache<unknown>(TTL_MS, 1000),
};

/** `caches.contextPresence`'s key for whether an agent holds a rule people gave (`rulesForRun`). */
export const rulesPresenceKey = (orgId: string, agentId: string) => `${orgId}:rules:${agentId}`;

/** `caches.contextPresence`'s key for whether a workspace holds a strategy in force (`strategiesForPrompt`). */
export const strategiesPresenceKey = (orgId: string) => `${orgId}:strategies`;

/** `caches.contextPresence`'s key for whether a workspace holds any team-wide memory (`teamMemoryForPrompt`). */
export const teamMemoryPresenceKey = (orgId: string) => `${orgId}:teamMemory`;

/** `caches.contextPresence`'s key for whether a workspace holds any active how-to note (`injectedHowTos`). */
export const howToPresenceKey = (orgId: string) => `${orgId}:howto`;

/**
 * Whether `orgId` has any row matching `probe` (for tables that are empty in most orgs).
 * Cached in `caches.orgResources` under `${orgId}:${resource}` with single-flight coalescing.
 * Call `markOrgResource(orgId, resource)` after inserting into that table.
 */
export function hasOrgResource(orgId: string, resource: string, probe: () => Promise<boolean>): Promise<boolean> {
  return caches.orgResources.getOrLoad(`${orgId}:${resource}`, probe) as Promise<boolean>;
}

/** Clears an org-resource presence flag so the next check sees newly inserted rows. */
export function markOrgResource(orgId: string, resource: string): void {
  caches.orgResources.delete(`${orgId}:${resource}`);
}

/**
 * Per-run read memoization for repeated lookups within the same pre-model preparation (e.g. `machines`,
 * `machine_accounts`, and the CLI session binding just upserted). Strictly scoped to one `executeRun` invocation
 * and cleared before calling the brain so retries and subsequent turns always read fresh database state.
 */
const runReadMemo = new AsyncLocalStorage<Map<string, Promise<unknown>>>();

export function withRunReadMemo<T>(fn: () => Promise<T>): Promise<T> {
  return runReadMemo.run(new Map(), fn);
}

export function memoizedRunRead<T>(key: string, load: () => Promise<T>): Promise<T> {
  const store = runReadMemo.getStore();
  if (!store) return load();
  const hit = store.get(key);
  if (hit) return hit as Promise<T>;
  const pending = load().catch((err) => {
    if (store.get(key) === pending) store.delete(key);
    throw err;
  });
  store.set(key, pending);
  return pending;
}

export function seedRunReadMemo<T>(key: string, value: T): void {
  const store = runReadMemo.getStore();
  if (store) store.set(key, Promise.resolve(value));
}

export function peekRunReadMemo<T>(key: string): Promise<T> | undefined {
  return runReadMemo.getStore()?.get(key) as Promise<T> | undefined;
}

export function clearRunReadMemo(): void {
  runReadMemo.getStore()?.clear();
}

const channelLatestOrg = new Map<string, string>();
const MAX_CHANNEL_LATEST_ORG = 10_000;

const startedRunMessages = new Set<string>();
const MAX_STARTED_RUN_MESSAGES = 8_192;

/** Notes that `messageId`'s runs were already started atomically by `insertMessageWithRuns`, avoiding redundant outbox work. */
export function markRunsStarted(messageId: string): void {
  if (!enabled) return;
  if (startedRunMessages.size >= MAX_STARTED_RUN_MESSAGES && !startedRunMessages.has(messageId)) {
    startedRunMessages.clear();
  }
  startedRunMessages.add(messageId);
}

/** Returns whether this process already started runs atomically for `messageId`, consuming the one-shot marker. */
export function consumeRunsStarted(messageId: string): boolean {
  return startedRunMessages.delete(messageId);
}

/** Records `orgId` for a channel cached in `caches.channelLatest` so channel-only events can evict it in O(1). */
export function rememberChannelLatestOrg(orgId: string, channelId: string): void {
  if (channelLatestOrg.size >= MAX_CHANNEL_LATEST_ORG && !channelLatestOrg.has(channelId)) channelLatestOrg.clear();
  channelLatestOrg.set(channelId, orgId);
}

/** Evicts a channel's cached latest-message page. */
export function invalidateChannelLatest(orgId: string, channelId: string): void {
  caches.channelLatest.delete(`${orgId}:${channelId}`);
}

/** Evicts a cached message row when only `channelId` + `messageId` are known (e.g. from a channel pub/sub event). */
export function invalidateRecentMessageByChannel(channelId: string, messageId?: string): void {
  const orgId = channelLatestOrg.get(channelId);
  if (!orgId) return;
  caches.channelLatest.delete(`${orgId}:${channelId}`);
  if (messageId) caches.recentMessages.delete(`${orgId}:${messageId}`);
}

/**
 * A message was posted in `channelId`: its kept page goes, unless whoever posted it already put it there
 * (`appendChannelLatestView`). Every post is announced, so none is missing for someone who opens the conversation.
 */
export function evictLatestWithout(channelId: string, messageId: string): void {
  const orgId = channelLatestOrg.get(channelId);
  if (!orgId) return;
  const key = `${orgId}:${channelId}`;
  const kept = caches.channelLatest.get(key) as { views?: { id: string }[] } | undefined;
  if (kept?.views?.at(-1)?.id !== messageId) caches.channelLatest.delete(key);
}

/** Forgets everything about an org (used after broad changes and in tests). */
export function invalidateOrg(orgId: string) {
  for (const c of Object.values(caches)) c.deletePrefix(`${orgId}:`);
}

export function clearCaches() {
  channelLatestOrg.clear();
  startedRunMessages.clear();
  for (const c of Object.values(caches)) c.clear();
}

export type CacheOp = "delete" | "deletePrefix" | "clear";

/** Pub/sub topic that carries every process's cache invalidations to the others (Postgres LISTEN/NOTIFY). */
export const CACHE_TOPIC = "system:cache-invalidate";

/**
 * Every process forgets what any process changed (ADR 0163): an invalidation of `caches` made here is published,
 * and one received is applied here without being published again. Without it, a worker would go on reading a revoked
 * scope, a removed member or a changed credential until its entry's TTL ran out. A process whose LISTEN came back after
 * a gap (`listenResumedTopic`) missed the invalidations sent meanwhile: it forgets everything. Returns the way to stop.
 */
export function shareCacheInvalidations(pubsub: Pick<PubSub, "publish" | "subscribe">) {
  const named: Record<string, TtlCache<unknown>> = caches;
  // Track self-published invalidation counts by signature so in-process pub/sub (which structuredClone's events) and
  // Postgres LISTEN/NOTIFY echoes don't delete entries just updated locally via `updateAndNotify`, while preserving the
  // exact wire event shape. Commutative with concurrent remote invalidations: if a remote delete consumes our count,
  // our own echo arrives next and still evicts the local entry.
  const selfSent = new Map<string, number>();
  const sigOf = (cache: string, op: string, key: string) => `${cache}\0${op}\0${key}`;
  for (const [cache, c] of Object.entries(named))
    c.onInvalidate = (op, key) => {
      const event = { type: "cache.invalidate", cache, op, key };
      const sig = sigOf(cache, op, key);
      if (selfSent.size >= 10_000 && !selfSent.has(sig)) selfSent.clear();
      selfSent.set(sig, (selfSent.get(sig) ?? 0) + 1);
      void pubsub.publish(CACHE_TOPIC, event).catch(() => {
        const n = selfSent.get(sig);
        if (n && n > 1) selfSent.set(sig, n - 1);
        else selfSent.delete(sig);
      });
    };
  const off = pubsub.subscribe(CACHE_TOPIC, (event) => {
    const cache = typeof event.cache === "string" ? event.cache : "";
    const op = typeof event.op === "string" ? event.op : "";
    const key = typeof event.key === "string" ? event.key : "";
    if (cache && op) {
      const sig = sigOf(cache, op, key);
      const n = selfSent.get(sig);
      if (n && n > 0) {
        if (n === 1) selfSent.delete(sig);
        else selfSent.set(sig, n - 1);
        return;
      }
    }
    const target = named[cache];
    if (target && (op === "delete" || op === "deletePrefix" || op === "clear")) target.apply(op, key);
  });
  const offResumed = pubsub.subscribe(listenResumedTopic, () => {
    selfSent.clear();
    for (const c of Object.values(named)) c.apply("clear", "");
  });
  return () => {
    off();
    offResumed();
    selfSent.clear();
    for (const c of Object.values(named)) c.onInvalidate = undefined;
  };
}
