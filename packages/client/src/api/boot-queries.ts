import {
  hashKey,
  matchQuery,
  notifyManager,
  type Query,
  type QueryCache,
  type QueryCacheNotifyEvent,
  type QueryClient,
  type QueryKey,
  queryOptions,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import { type ClientLook, clientLookOf } from "../lib/client-custom";
import { noAnswer } from "../lib/error-checks";
import { LiveQueryClient } from "../lib/live-query-client";
import type { ApiClient } from "./client";
import { useApi } from "./context";
import { keys, ME_HASH, queryEntry } from "./keys";
import type { WorkspaceBoot } from "./types";

// ── Shared query options (also used by route guards) ─────────────────────────

/**
 * The lists of who and where. Back to a tab, what went stale is read at once: the socket may have stayed up while
 * events never reached it (a sleeping tab), so no reconnect would catch it up.
 */
export const BACK_TO_TAB = { refetchOnWindowFocus: true } as const;

/**
 * Bundles TanStack Query cache notifications once per animation frame (`maxWaitMs` cap when hidden) so bursts of live
 * events or bulk seeds commit together cleanly instead of once per microtask (ADR 0268).
 */
export function notifyOncePerFrame(
  frame: ((callback: () => void) => unknown) | undefined = (
    globalThis as { requestAnimationFrame?: (callback: () => void) => unknown }
  ).requestAnimationFrame,
  maxWaitMs = 100,
): (callback: () => void) => void {
  let queue: (() => void)[] = [];
  return (callback) => {
    queue.push(callback);
    if (queue.length > 1) return;
    const due = queue;
    const flush = () => {
      if (queue !== due) return;
      clearTimeout(timer);
      queue = [];
      for (const run of due) run();
      due.length = 0;
    };
    const timer = setTimeout(flush, frame ? maxWaitMs : 0);
    frame?.(flush);
  };
}

// ── A workspace's first screen in one read (ADR 0268) ────────────────────────

export type BootPartName =
  | "channels"
  | "dms"
  | "agents"
  | "formerAgents"
  | "members"
  | "roles"
  | "agentStatus"
  | "working"
  | "approvals"
  | "notificationCount"
  | "unreadThreads"
  | "machineOutages"
  | "sidebarView";

const unreadThreadsOf = (b: Record<string, unknown>) => (typeof b.count === "number" ? b.count : undefined);

/** Cache destination and unwrapper matching each part's individual `http-client.ts` route handler. */
export const BOOT_SEEDS: Record<
  BootPartName,
  { key: (orgId: string) => readonly unknown[]; of: (body: Record<string, unknown>) => unknown }
> = {
  channels: { key: keys.channels, of: (b) => b.channels },
  dms: { key: keys.dms, of: (b) => b.dms },
  agents: { key: keys.agents, of: (b) => b.agents },
  formerAgents: { key: keys.formerAgents, of: (b) => b.agents },
  members: { key: keys.members, of: (b) => b.members },
  roles: { key: keys.roles, of: (b) => b },
  agentStatus: { key: keys.agentStatus, of: (b) => b.agents },
  working: { key: keys.working, of: (b) => b.runs },
  approvals: { key: keys.approvals, of: (b) => b.approvals },
  notificationCount: { key: keys.notificationCount, of: (b) => b },
  unreadThreads: { key: keys.unreadThreads, of: unreadThreadsOf },
  machineOutages: { key: keys.machineOutages, of: (b) => b },
  sidebarView: { key: keys.sidebarView, of: (b) => b.view },
};
export const BOOT_PART_NAMES = Object.keys(BOOT_SEEDS) as BootPartName[];
const BOOT_FRESH_MS = 30_000;

const bootReads = new Map<string, Map<QueryCache, Promise<boolean>>>();
export const workspaces = new WeakMap<QueryClient, { api: ApiClient; orgId: string }>();

/** Suppresses duplicate mount refetches on stale snapshot lists while `readBoot` for that workspace is in flight. */
export function unlessBooting(query: Pick<Query, "queryKey">) {
  const reads = bootReads.get(String(query.queryKey[1]));
  if (!reads) return true;
  // A key alone asks about the workspace. A mounted query belongs to one cache.
  if (!("queryHash" in query) || typeof query.queryHash !== "string") return false;
  for (const cache of reads.keys()) if (cache.get(query.queryHash) === query) return false;
  return true;
}

/** Remembers the active workspace and API client so `catchUpWorkspace` can refresh it selectively on reconnect. */
export function rememberWorkspace(qc: QueryClient, api: ApiClient, orgId: string) {
  const current = workspaces.get(qc);
  if (current?.api === api && current.orgId === orgId) return;
  workspaces.set(qc, { api, orgId });
  // Back in front, the first-screen lists due a read come in one `GET …/boot`, not one request each.
  if (qc instanceof LiveQueryClient) {
    const covered = new Set(BOOT_PART_NAMES.map((n) => hashKey(BOOT_SEEDS[n].key(orgId))));
    qc.groupFocusReads({
      has: (query) => covered.has(query.queryHash),
      read: () => readBoot(qc, api, orgId, { force: true }),
    });
  }
}

/** A boot list's cache entry as it stood: how many times it was written (`dataUpdateCount`) and when last. */
export interface BootEntryMark {
  entry?: symbol;
  writes: number;
  at: number;
}

/** Each boot list's entry when a boot request left (`markBoot`): what was written since is newer than its answer. */
export type BootMark = Readonly<Partial<Record<BootPartName, BootEntryMark>>>;

// A removed and recreated list can repeat both the timestamp and the write count.
const entryIds = new WeakMap<Query, symbol>();
function entryMark(qc: QueryClient, queryKey: QueryKey): BootEntryMark {
  const query = queryEntry(qc, queryKey);
  if (!query) return { writes: 0, at: 0 };
  let entry = entryIds.get(query);
  if (!entry) {
    entry = Symbol();
    entryIds.set(query, entry);
  }
  return { entry, writes: query.state.dataUpdateCount, at: query.state.dataUpdatedAt };
}

/** Marks every boot list of `orgId` as it stands now, just before its boot request leaves. */
export function markBoot(qc: QueryClient, orgId: string, asked: readonly BootPartName[] = BOOT_PART_NAMES): BootMark {
  const mark: Partial<Record<BootPartName, BootEntryMark>> = {};
  for (const name of asked) mark[name] = entryMark(qc, BOOT_SEEDS[name].key(orgId));
  return mark;
}

/**
 * Whether a boot answer may overwrite a list's entry: `now` as it stands, `before` as it stood when the request left
 * (none: no request was marked). Decided by the entry's identity and write count, never by the clock: a live event written in
 * the same millisecond the request left is still a write after it and stays, and what was written before it in that
 * millisecond is still older than the answer. With no mark only an entry that holds nothing takes the answer.
 */
export function bootMayOverwrite(now: BootEntryMark | undefined, before: BootEntryMark | undefined): boolean {
  if (!now || now.writes === 0) return true;
  if (!before) return false;
  return now.entry === before.entry && now.writes === before.writes && now.at === before.at;
}

// Most missing parts are reported together. Match the union once, including custom query hashes.
function refreshMissing(qc: QueryClient, missing: QueryKey[]) {
  if (!missing.length) return;
  const hashes = new Set(missing.map(hashKey));
  void qc.invalidateQueries({
    predicate: (query) =>
      query.options.queryKeyHashFn
        ? missing.some((queryKey) => matchQuery({ queryKey, exact: true }, query))
        : hashes.has(query.queryHash),
  });
}

/** Seeds all 13 first-screen queries from a `GET …/boot` payload, invalidating any part that failed or was absent. */
export function seedBoot(
  qc: QueryClient,
  orgId: string,
  boot: WorkspaceBoot,
  mark?: BootMark,
  asked: readonly BootPartName[] = BOOT_PART_NAMES,
  current: () => boolean = () => true,
) {
  notifyManager.batch(() => {
    const missing: QueryKey[] = [];
    for (const name of asked) {
      if (!current()) return;
      const seed = BOOT_SEEDS[name];
      const part = boot.parts[name];
      const key = seed.key(orgId);
      const body = part?.status === 200 && part.body && typeof part.body === "object" ? part.body : null;
      const value = body ? seed.of(body as Record<string, unknown>) : undefined;
      if (value === undefined) missing.push(key);
      else if (bootMayOverwrite(entryMark(qc, key), mark?.[name])) qc.setQueryData(key, value);
    }
    if (current()) refreshMissing(qc, missing);
    if (current()) qc.setQueryData(keys.boot(orgId), Date.now());
  });
}

/**
 * Fetches `GET …/boot` once per workspace and seeds every first-screen cache. Joins any in-flight boot read for the
 * same cache and workspace, ignores answers after sign-out and refreshes the affected lists together on error.
 */
export function readBoot(
  qc: QueryClient,
  api: ApiClient,
  orgId: string,
  { force = false, prefetched }: { force?: boolean; prefetched?: Promise<WorkspaceBoot> } = {},
): Promise<boolean> {
  const boot = api.orgs.boot?.bind(api.orgs);
  if (!boot && !prefetched) return Promise.resolve(false);
  const cache = qc.getQueryCache();
  const reads = bootReads.get(orgId) ?? new Map<QueryCache, Promise<boolean>>();
  const going = reads.get(cache);
  if (going) return going;
  const landed = qc.getQueryState(keys.boot(orgId))?.dataUpdatedAt;
  if (!force && landed !== undefined && Date.now() - landed < BOOT_FRESH_MS) return Promise.resolve(true);
  const mark = markBoot(qc, orgId);
  // Release immediately on sign-out. Neither completion path may touch the next account's read.
  const current = (): boolean => reads.get(cache) === read;
  const release = () => {
    if (!current()) return;
    stopWatching();
    reads.delete(cache);
    if (!reads.size) bootReads.delete(orgId);
  };
  const stopWatching = cache.subscribe(({ type, query }) => {
    if (type === "removed" && query.queryKey[0] === keys.me[0]) release();
  });
  const fetchAndSeed = async () => {
    try {
      const answer = await (prefetched ?? (boot as NonNullable<typeof boot>)(orgId));
      seedBoot(qc, orgId, answer, mark, BOOT_PART_NAMES, current);
      return current();
    } catch {
      if (current())
        refreshMissing(
          qc,
          BOOT_PART_NAMES.map((name) => BOOT_SEEDS[name].key(orgId)),
        );
      return false;
    } finally {
      release();
    }
  };
  // Publish before invoking the service. It can synchronously reenter or end the session.
  let start!: () => void;
  const read = new Promise<boolean>((resolve) => {
    start = () => resolve(fetchAndSeed());
  });
  reads.set(cache, read);
  bootReads.set(orgId, reads);
  start();
  return read;
}

/**
 * Starts the workspace's single `GET …/boot` read during the layout's render so child routes mounting with saved
 * snapshot data wait for it (`unlessBooting`) instead of issuing individual list requests.
 */
export function useBoot(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const started = useRef<string | null>(null);
  if (orgId && started.current !== orgId) {
    started.current = orgId;
    rememberWorkspace(qc, api, orgId);
    void readBoot(qc, api, orgId);
  }
}

export const meQuery = (api: ApiClient) =>
  // Kept for good: the device snapshot (`snapshot.ts`) is dropped when `me` leaves the cache.
  queryOptions({
    queryKey: keys.me,
    queryFn: () => api.account.me(),
    staleTime: 30_000,
    gcTime: Number.POSITIVE_INFINITY,
  });
export const authConfigQuery = (api: ApiClient) =>
  queryOptions({ queryKey: keys.authConfig, queryFn: () => api.account.authConfig(), staleTime: 60_000 });
export const useAuthConfig = () => useQuery(authConfigQuery(useApi()));
export const instanceQuery = (api: ApiClient) =>
  queryOptions({ queryKey: keys.instance, queryFn: () => api.system.instance(), staleTime: 60_000 });
/** The company details the legal pages fill in (`LEGAL_*`): they change only with the installation's settings. */
export const legalFactsQuery = (api: ApiClient) =>
  queryOptions({ queryKey: keys.legal, queryFn: () => api.system.legal(), staleTime: 60_000 });

/**
 * This server's client customizations (ADR doug-0032): its name and color (from `me`, with `/api/instance` as the
 * fallback) and, once signed in, the tools it turns off and the onboarding's words. NO_CLIENT for a server with none,
 * so every screen that reads it paints the product's own. `me` may be dropped from the cache by a sign-out: the hook
 * then reads `null` and the instance again, which is public.
 */
export function useClientLook(): ClientLook {
  const api = useApi();
  const me = useQuery(meQuery(api)).data;
  const instance = useQuery(instanceQuery(api)).data;
  return useMemo(() => clientLookOf(me, instance), [me, instance]);
}

export const channelsQuery = (api: ApiClient, orgId: string) =>
  queryOptions({
    queryKey: keys.channels(orgId),
    queryFn: () => api.chat.channels(orgId),
    staleTime: 30_000,
    refetchOnMount: unlessBooting,
    ...BACK_TO_TAB,
  });
/**
 * An invitation's preview (its page, and the sign-in that leads to it). One that got no answer is asked twice more:
 * the server may be restarting, and it's no expired link.
 */
export const invitationQuery = (api: ApiClient, token: string) =>
  queryOptions({
    queryKey: keys.invitation(token),
    queryFn: () => api.orgs.previewInvitation(token),
    retry: (count, error) => count < 2 && noAnswer(error),
  });
/** An email invitation that no longer opens: accepted or expired (ADR 0090). */
export const invitationStateQuery = (api: ApiClient, token: string) =>
  queryOptions({
    queryKey: keys.invitationState(token),
    queryFn: () => api.orgs.invitationState(token),
    retry: false,
  });

// ── Account ─────────────────────────────────────────────────────────────────

/**
 * The signed-in person. `qc.clear()` (a sign-in, a sign-out, a session that ended) takes `me` out of the cache without
 * telling who reads it, so a reader renders again whenever the cache's `me` is removed or made anew: `useQuery` reads
 * the one in the cache on that render. Without it, a screen drawn from `me` outlasts its session.
 */
export function useMe() {
  const result = useQuery(meQuery(useApi()));
  const cache = useQueryClient().getQueryCache();
  const current = () => cache.get(ME_HASH);
  useSyncExternalStore(
    useCallback((changed: () => void) => onQueryEvent(cache, ME_HASH, ["added", "removed"], changed), [cache]),
    current,
    current,
  );
  return result;
}

type QueryEventType = QueryCacheNotifyEvent["type"];
type QueryReader = { types: readonly QueryEventType[]; changed: () => void };

/**
 * One cache listener for every reader of one query (`useMe`, `useCachedMessages`): the cache calls each listener on
 * each of its events (every observer a row adds included), and a long conversation has hundreds of readers.
 */
const queryReaders = new WeakMap<QueryCache, { byHash: Map<string, Set<QueryReader>>; stop: () => void }>();
export function onQueryEvent(cache: QueryCache, hash: string, types: readonly QueryEventType[], changed: () => void) {
  let entry = queryReaders.get(cache);
  if (!entry) {
    const byHash = new Map<string, Set<QueryReader>>();
    const stop = cache.subscribe((e) => {
      for (const r of byHash.get(e.query.queryHash) ?? []) if (r.types.includes(e.type)) r.changed();
    });
    entry = { byHash, stop };
    queryReaders.set(cache, entry);
  }
  const { byHash, stop } = entry;
  const readers = byHash.get(hash) ?? new Set<QueryReader>();
  byHash.set(hash, readers);
  // After the render in course, never during it: the first reader to render makes the query, which says `added`.
  let pending = false;
  const deliver = () => {
    pending = false;
    if (readers.has(reader)) changed();
  };
  const reader = {
    types,
    changed: () => {
      if (pending) return;
      pending = true;
      notifyManager.schedule(deliver);
    },
  };
  readers.add(reader);
  return () => {
    if (!readers.delete(reader)) return;
    if (readers.size > 0) return;
    if (byHash.get(hash) === readers) byHash.delete(hash);
    if (byHash.size > 0) return;
    stop();
    queryReaders.delete(cache);
  };
}

// ── Routines query key/options shared with agent cache refresh ───────────────
export const routinesQuery = (api: ApiClient, orgId: string) =>
  queryOptions({ queryKey: keys.routines(orgId), queryFn: () => api.routines.list(orgId), staleTime: 10_000 });

/** The optional parts of the client (`ApiClient.pins`…): throws when this client lacks one. */
export function part<
  K extends
    | "pins"
    | "safety"
    | "threadFollows"
    | "reads"
    | "working"
    | "reminders"
    | "actions"
    | "actionCards"
    | "agentForYou"
    | "gifs",
>(api: ApiClient, name: K): NonNullable<ApiClient[K]> {
  const value = api[name];
  if (!value) throw new Error(`This API client has no ${name}`);
  return value as NonNullable<ApiClient[K]>;
}
