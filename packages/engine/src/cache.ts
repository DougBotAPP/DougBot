import { AsyncLocalStorage } from "node:async_hooks";
import { listenResumedTopic, type PubSub } from "@dougbot/adapters";
import type { Database, Executor } from "@dougbot/db";
import type { MessageView } from "./messages";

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

export const cachesEnabled = (db?: Executor) => enabled && (!db || !("rollback" in db));

// Transactions read their own writes and never fill a process cache with rows that might roll back.
export function cached<T>(
  db: Executor,
  cache: TtlCache<unknown>,
  key: string,
  load: () => Promise<T>,
  keep?: (value: unknown) => boolean,
): Promise<T> {
  return cachesEnabled(db) ? (cache.getOrLoad(key, load, keep) as Promise<T>) : load();
}

/** Reuse a prepared statement per pool. Only the statement is shared, each execution reads fresh rows. */
export function preparedFor<T extends object>(prepare: (db: Database) => T) {
  const statements = new WeakMap<Database, T>();
  return (db: Database) => {
    let query = statements.get(db);
    if (!query) {
      query = prepare(db);
      statements.set(db, query);
    }
    return query;
  };
}

export class TtlCache<V> {
  private readonly entries = new Map<string, { value: V; expires: number }>();
  // Both settled and pending keys, grouped by "org:" and optionally by ":id".
  private readonly groups = new Map<string, Set<string>>();
  /** Loads under way by key: a miss while one runs waits for it instead of reading the database again. */
  private readonly loading = new Map<string, { promise: Promise<V>; started: number }>();
  constructor(
    private readonly ttlMs: number,
    private readonly max = 5000,
    private readonly allowUnscopedDelete = false,
    private readonly normalize?: (key: string) => string,
  ) {}

  private prefixOf(key: string): string | null {
    const colon = key.indexOf(":");
    return colon > 0 ? key.slice(0, colon + 1) : null;
  }

  private group(name: string, key: string, add: boolean) {
    const bucket = this.groups.get(name);
    if (add) {
      if (bucket) bucket.add(key);
      else this.groups.set(name, new Set([key]));
    } else if (bucket?.delete(key) && !bucket.size) this.groups.delete(name);
  }

  private index(key: string, add: boolean) {
    const prefix = this.prefixOf(key);
    if (!prefix) return;
    this.group(prefix, key, add);
    if (this.allowUnscopedDelete) this.group(key.slice(prefix.length - 1), key, add);
  }

  private drop(key: string) {
    if (this.entries.delete(key) || this.loading.delete(key)) this.index(key, false);
  }

  private entry(key: string) {
    const e = this.entries.get(key);
    if (!e) return undefined;
    if (e.expires < Date.now()) {
      this.drop(key);
      return undefined;
    }
    if (this.entries.size > this.max >> 1) {
      this.entries.delete(key);
      this.entries.set(key, e);
    }
    return e;
  }

  get(key: string): V | undefined {
    return this.entry(this.normalize?.(key) ?? key)?.value;
  }

  set(key: string, value: V, loadedAt = Date.now()) {
    if (this.normalize) key = this.normalize(key);
    const pending = this.loading.delete(key);
    const existed = this.entries.has(key);
    if (existed) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.max) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.drop(oldest);
    }
    this.entries.set(key, { value, expires: loadedAt + this.ttlMs });
    if (!existed && !pending) this.index(key, true);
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
      this.groups.clear();
      this.loading.clear();
      return;
    }
    if (this.normalize) key = this.normalize(key);
    if (op === "delete") {
      if (this.allowUnscopedDelete && key.startsWith(":")) {
        for (const scoped of this.groups.get(key) ?? []) this.drop(scoped);
      } else this.drop(key);
      return;
    }
    const root = this.prefixOf(key);
    if (root) {
      for (const k of this.groups.get(root) ?? []) if (k.startsWith(key)) this.drop(k);
    } else {
      for (const k of this.entries.keys()) if (k.startsWith(key)) this.drop(k);
      for (const k of this.loading.keys()) if (k.startsWith(key)) this.drop(k);
    }
  }

  /**
   * Returns the cached value or loads, caches and returns it (`undefined`/null results are cached too, unless `keep`
   * refuses them). A load an invalidation overtook (here or from another process) is returned but not kept: its read
   * may predate the write. Misses while a load of the key runs share it, unless an invalidation came after it began;
   * a value `keep` refuses isn't shared either (each of them loads again), as it wouldn't be cached.
   */
  async getOrLoad(key: string, load: () => Promise<V>, keep?: (value: V) => boolean): Promise<V> {
    if (!enabled) return load();
    if (this.normalize) key = this.normalize(key);
    const hit = this.entry(key);
    if (hit) return hit.value;
    const running = this.loading.get(key);
    // A missed invalidation bounds reuse from the start of the query, even while it is still running.
    const started = Date.now();
    if (running && started <= running.started + this.ttlMs) {
      const value = await running.promise;
      return (keep?.(value) ?? true) ? value : load();
    }
    // Register before invoking user code. A write, including one in load or keep, retires this exact read.
    const { promise, resolve, reject } = Promise.withResolvers<V>();
    const mine = { promise, started };
    this.loading.set(key, mine);
    if (!running) this.index(key, true);
    try {
      resolve(load());
    } catch (error) {
      reject(error);
    }
    try {
      const value = await promise;
      if ((keep?.(value) ?? true) && this.loading.get(key) === mine && Date.now() <= started + this.ttlMs)
        this.set(key, value, started);
      return value;
    } finally {
      if (this.loading.get(key) === mine) this.drop(key);
    }
  }
}

const TTL_MS = 30_000;

// PostgreSQL UUIDs compare without case. User IDs are text and must keep their exact spelling.
const uuidKey = (key: string) => key.toLowerCase();
const membershipKey = (key: string) => {
  const end = key.indexOf(":");
  return end < 0 ? uuidKey(key) : uuidKey(key.slice(0, end)) + key.slice(end);
};

// A receipt snapshot includes membership. A directory change must also retire an outstanding receipt read.
type Receipts = { viewers: Set<string>; byUser: Map<string, string> };
class ReceiptCache extends TtlCache<Receipts> {
  // Overlapping marks of one DM share a token. The first fill or a covering
  // invalidation retires it. Failed or abandoned writes are bounded like pages.
  private readonly writers = new TtlCache<symbol>(TTL_MS, 5000, false, uuidKey);

  reserve(key: string) {
    const pending = this.writers.get(key);
    if (pending) return pending;
    const token = Symbol();
    this.writers.set(key, token);
    return token;
  }

  canSeed(key: string, token: symbol) {
    return this.writers.get(key) === token;
  }

  override set(key: string, value: Receipts, loadedAt?: number) {
    this.writers.apply("delete", key);
    super.set(key, value, loadedAt);
  }

  override apply(op: CacheOp, key: string) {
    this.writers.apply(op, key);
    super.apply(op, key);
  }
}
const channelReads = new ReceiptCache(TTL_MS, 5000, false, uuidKey);
class ChannelCache extends TtlCache<unknown> {
  override apply(op: CacheOp, key: string) {
    super.apply(op, key);
    channelReads.apply(op, key);
  }
}

// A workspace directory and an individual membership never share keys, even for an arbitrary text user id.
const people = new TtlCache<unknown>(5_000, 5000, false, uuidKey);
class MembershipCache extends TtlCache<unknown> {
  override apply(op: CacheOp, key: string) {
    super.apply(op, key);
    if (op === "delete") people.apply("delete", `${key.split(":")[0]}:`);
    else people.apply(op, key);
  }
}

/** The engine's caches, keyed `orgId:id`. Invalidated by the functions that write them. */
export const caches = {
  agents: new TtlCache<unknown>(TTL_MS),
  orgs: new TtlCache<unknown>(TTL_MS),
  channels: new ChannelCache(TTL_MS, 5000, false, uuidKey),
  channelMembers: new ChannelCache(TTL_MS, 5000, false, uuidKey),
  channelReads,
  /** Per-channel latest top-level message page (`orgId:channelId`), write-through on plain posts. */
  channelLatest: new TtlCache<MessageView[]>(120_000, 500, true, uuidKey),
  /** Recently inserted/read messages (`orgId:messageId`), invalidated on edits/deletes/meta updates. */
  recentMessages: new TtlCache<unknown>(30_000, 4000, true, uuidKey),
  /** Body digest of a fully parsed table or field request. Never holds an answer or a decision about guidance. */
  localRequestBodies: new TtlCache<string>(30_000, 4000),
  /** User display names (`userId` -> name | null), invalidated on user profile updates. */
  userNames: new TtlCache<string | null>(60_000, 4000),
  /** User app locales (`userId` -> locale | null), invalidated on `setMyLocale`. */
  userLocales: new TtlCache<string | null>(60_000, 4000),
  /** Per-channel permission overrides (`orgId:channelId` and `orgId:all`), invalidated on override/role/channel edits. */
  channelOverrides: new TtlCache<unknown>(TTL_MS, 5000, false, uuidKey),
  /** Per-org settings rows (`orgId:settings`), invalidated on settings writes. */
  orgSettings: new TtlCache<unknown>(TTL_MS),
  /** Per-org / per-agent resource presence & config (whatsapp accounts, sandbox, skills, profiles, etc.). */
  orgResources: new TtlCache<unknown>(TTL_MS, 5000, false, membershipKey),
  /** Immutable run header fields (`orgId:runId`: agentId, channelId, threadRootId, triggerMessageId, background). */
  runHeaders: new TtlCache<unknown>(24 * 3600_000, 10_000, false, uuidKey),
  /** Pinned installation owner userId (rarely changes; invalidated on signup/account deletion). */
  pinnedOwner: new TtlCache<unknown>(60_000, 10),
  scopes: new TtlCache<unknown>(TTL_MS, 5000, false, uuidKey),
  connections: new TtlCache<unknown>(TTL_MS),
  credentials: new TtlCache<unknown>(TTL_MS),
  /** Whether an org has any active context item (skips memory retrieval for empty orgs). */
  contextPresence: new TtlCache<unknown>(TTL_MS),
  /** Whether a thread's context range from another channel is still visible to everyone in the thread. */
  rangeVisible: new TtlCache<unknown>(TTL_MS),
  /** A person's time zone in an org, else the org's (`orgId:userId`): the "Now" block of every run. */
  zones: new TtlCache<unknown>(TTL_MS, 5000, false, membershipKey),
  /** A conversation's session boundaries (docs/adr/doug-0056-conversation-sessions.md), read on every run there. */
  sessions: new TtlCache<unknown>(TTL_MS, 5000, false, uuidKey),
  /**
   * A person's membership (`getMembership`, `orgId:userId`), read by nearly every request and socket check. Only a
   * membership is kept, never its absence, so someone who just joined is let in at once.
   */
  membership: new MembershipCache(5_000, 5000, false, membershipKey),
  people,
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
  deviceRoster: new TtlCache<unknown>(5_000, 5000, false, uuidKey),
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
  artifacts: new TtlCache<unknown>(TTL_MS, 5000, false, uuidKey),
  /** Immutable artifact version rows (`orgId:artifactId:version`), invalidated on storage migration or purge. */
  artifactVersions: new TtlCache<unknown>(300_000, 10_000, false, uuidKey),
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

/** Evicts a channel's cached latest-message page. */
export function invalidateChannelLatest(orgId: string, channelId: string): void {
  caches.channelLatest.delete(`${orgId}:${channelId}`);
}

/** Evicts a cached message row when only `channelId` + `messageId` are known (e.g. from a channel pub/sub event). */
export function invalidateRecentMessageByChannel(channelId: string, messageId?: string, orgId = ""): void {
  if (!enabled && !orgId) return;
  invalidateChannelLatest(orgId, channelId);
  if (messageId) caches.recentMessages.delete(`${orgId}:${messageId}`);
}

/** Forgets everything about an org (used after broad changes and in tests). */
export function invalidateOrg(orgId: string) {
  for (const c of Object.values(caches)) c.deletePrefix(`${orgId}:`);
}

export function clearCaches() {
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
