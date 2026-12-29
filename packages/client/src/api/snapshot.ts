import { type DehydratedState, dehydrate, hashKey, hydrate, type Query, type QueryClient } from "@tanstack/react-query";
import { artifactRefs } from "../lib/artifacts";
import { ME_HASH } from "./keys";
import { MISSIONS_WAITING_COUNT } from "./mission-keys";
import type { Artifact, Me, Message } from "./types";

/**
 * A snapshot of the conversations on this device: opening the app shows the
 * last lists and recent chats at once, then they revalidate (the server stays
 * the source of truth; `SnapshotOptions.revalidate` controls when). Each app
 * brings its own storage (IndexedDB on the web, a synchronous key-value file on mobile).
 *
 * Only an allow-list is kept: the signed-in person, the conversation lists,
 * agents and people, the sidebar's tools and counts, and the latest messages
 * of the most recent chats. It belongs to one person: dropped when `me` leaves
 * the cache (`qc.clear()` on sign-out, sign-in or a 401), comes back as
 * someone else, or waits for its deletion.
 */
export interface SnapshotStorage {
  read(): Promise<string | null>;
  /** Synchronously reads the saved snapshot string when the storage supports it. */
  readNow?(): string | null;
  /** A non-throwing store reports a failed write with false. */
  write(value: string): Promise<void> | Promise<false | undefined>;
  remove(): Promise<void>;
}

/** Bump when a cached shape changes: older snapshots are ignored. */
export const SNAPSHOT_VERSION = 1;
/** Conversations kept, most recently updated first. */
export const SNAPSHOT_CHATS = 10;
/** Messages kept per conversation (the newest). */
export const SNAPSHOT_MESSAGES = 50;
/** Card/state queries retained for snapshot chats. */
const SNAPSHOT_CARDS = 40;
/** Older snapshots are ignored (the app loads from the server). */
export const SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** How long a conversation nobody shows stays in memory (`messagesQuery`, and what a snapshot brought back). */
export const CHAT_KEPT_MS = SNAPSHOT_MAX_AGE_MS;
/** A change's longest wait to be saved, unless the app asks for another (`SnapshotOptions.saveAfterMs`). */
const SAVE_DELAY_MS = 2_000;
/** A save that is due waits for a quiet moment of the thread, never longer than this. */
const IDLE_WAIT_MS = 5_000;

export interface SnapshotOptions {
  /**
   * How long after a change the next save runs; the changes in between ride along with it. A save serializes only
   * queries whose state changed since the last write (`written` cache), and runs at an idle moment or on `flush`.
   */
  saveAfterMs?: number;
  /**
   * How restored queries revalidate: `"all"` (default) marks every restored query invalidated on mount; `"stale"`
   * preserves timestamps so `staleTime` applies and `revalidateRestored()` invalidates the remainder once in view.
   */
  revalidate?: "all" | "stale";
}

type IdleCallbacks = {
  requestIdleCallback?: (run: () => void, options: { timeout: number }) => unknown;
  cancelIdleCallback?: (handle: unknown) => void;
};

/**
 * Runs `run` once the thread is idle (at the latest after `IDLE_WAIT_MS`) where the platform says when (a browser, the
 * phone), else on the next turn. Never at once, so the caller holds the returned cancel before `run` can start.
 */
function whenIdle(run: () => void): () => void {
  const idle = globalThis as unknown as IdleCallbacks;
  if (typeof idle.requestIdleCallback === "function") {
    try {
      const handle = idle.requestIdleCallback(run, { timeout: IDLE_WAIT_MS });
      return () => idle.cancelIdleCallback?.(handle);
    } catch {
      // A platform that has the call but can't serve it: the next turn instead.
    }
  }
  const timer = setTimeout(run, 0);
  return () => clearTimeout(timer);
}

/** Validated snapshot parsed from persisted storage (`readSnapshot`). */
export interface SavedSnapshot {
  v: number;
  savedAt: number;
  owner: string;
  state: DehydratedState;
}

/**
 * Parses and validates a saved snapshot string; returns `null` if missing, malformed, stale past `SNAPSHOT_MAX_AGE_MS`,
 * or belonging to an account pending deletion.
 */
export function readSnapshot(raw: string | null, now = Date.now()): SavedSnapshot | null {
  if (!raw) return null;
  let snapshot: SavedSnapshot;
  try {
    snapshot = JSON.parse(raw) as SavedSnapshot;
  } catch {
    return null;
  }
  if (
    !snapshot ||
    snapshot.v !== SNAPSHOT_VERSION ||
    !Number.isFinite(snapshot.savedAt) ||
    now - snapshot.savedAt > SNAPSHOT_MAX_AGE_MS
  )
    return null;
  const state = snapshot.state;
  if (
    !Array.isArray(state?.queries) ||
    !Array.isArray(state.mutations) ||
    state.mutations.length ||
    typeof snapshot.owner !== "string" ||
    !snapshot.owner
  )
    return null;
  let found = false;
  for (const q of state.queries) {
    if (!Array.isArray(q?.queryKey) || q.state?.status !== "success" || q.queryHash !== hashKey(q.queryKey))
      return null;
    if (q.queryHash !== ME_HASH) continue;
    const user = (q.state.data as Me | null)?.user;
    if (found || user?.id !== snapshot.owner || user.deletion) return null;
    found = true;
  }
  return found ? snapshot : null;
}

/**
 * `["org", orgId, <list>]`: the lists the shell and the chat need right away. Where I put the sidebar's tools too, and
 * the overview with its count of the approvals waiting for me, so no tool moves in once the server answers; and how I
 * look at Tarefas, so the board doesn't open as the default and then turn into my list.
 */
const ORG_LISTS = new Set([
  "channels",
  "channel-categories",
  "dms",
  // The phone's agent picker opens on the agents the person talks to most, from its first pull.
  "most-talked-agents",
  "agents",
  "members",
  "roles",
  "team",
  "detail",
  "sidebar-items",
  // The person's pins and categories: without them the list opened in its default order and then jumped to theirs.
  "sidebar-view",
  // What the day-one pins read (the agents' groups), so the same order shows before and after the server answers.
  "agent-groups",
  "overview",
  "issues-view",
  // The rail's pages and counts: Revisão's materials and the AI accounts' ring, so nothing pops in on the rail.
  "video-reviews",
  "ai-accounts",
]);
/**
 * `["org", orgId, <list>, <part>]`: the rail's other first-screen reads (the wallet's balance, the bell's count, the
 * WhatsApp numbers' count). Kept for the same reason as the lists above: they would pop in seconds after the rest.
 */
const ORG_PARTS = new Set(["wallet/view", "notifications/count", "whatsapp/overview"]);
/** `["org", orgId, "channel", channelId, <part>]`: kept for the chats in the snapshot. */
const CHAT_PARTS = new Set(["messages", "roster", "members"]);

const isCardKind = (kind: string) => kind === "block" || kind === "poll" || kind === "choices";
const isMe = (key: readonly unknown[]) => key.length === 1 && key[0] === "me";
const chatPart = (key: readonly unknown[]) =>
  key.length === 5 && key[0] === "org" && key[2] === "channel" && CHAT_PARTS.has(key[4] as string)
    ? { chat: `${key[1]}/${key[3]}`, part: key[4] as string }
    : null;
const isOrgList = (key: readonly unknown[]) =>
  key[0] === "org" &&
  typeof key[1] === "string" &&
  ((key.length === 3 && ORG_LISTS.has(key[2] as string)) ||
    (key.length === 4 && ORG_PARTS.has(`${key[2] as string}/${key[3] as string}`)));
/** `["org", orgId, "missions", "list", <query>]`: only the sidebar's count of the missions waiting for me. */
const WAITING_COUNT = JSON.stringify(MISSIONS_WAITING_COUNT);
const isWaitingCount = (key: readonly unknown[]) =>
  key.length === 5 && key[0] === "org" && key[2] === "missions" && key[3] === "list" && key[4] === WAITING_COUNT;
/** `["org", orgId, "dm", "agent" | "person", id]`: resolved DM channel IDs so reopening a DM skips the round-trip. */
const isDmLookup = (key: readonly unknown[]) =>
  key.length === 5 && key[0] === "org" && key[2] === "dm" && (key[3] === "agent" || key[3] === "person");
/** Always kept (a chat's parts only for the most recent chats). */
const isKept = (key: readonly unknown[]) => isMe(key) || isOrgList(key) || isWaitingCount(key) || isDmLookup(key);

function cardQueries(loaded: Query[], chats: Query[]): Query[] {
  const ids = new Map<unknown, Set<string>>();
  for (const q of chats) {
    if (chatPart(q.queryKey)?.part !== "messages" || !Array.isArray(q.state.data)) continue;
    const org = q.queryKey[1];
    for (const m of trimMessages(q.state.data as Message[]))
      for (const ref of artifactRefs(m.meta)) {
        const refs = ids.get(org);
        if (refs) refs.add(ref.id);
        else ids.set(org, new Set([ref.id]));
      }
  }
  if (!ids.size) return [];
  return loaded
    .filter(({ queryKey: [org, orgId, list, a, b], state }) => {
      const refs = ids.get(orgId);
      if (org !== "org" || !refs) return false;
      if (list === "artifacts")
        return a === "one" && refs.has(b as string) && isCardKind((state.data as Artifact).kind);
      return (list === "polls" || list === "choices" || list === "blocks") && refs.has(a as string);
    })
    .slice(0, SNAPSHOT_CARDS * 2);
}

/** The queries worth keeping: the allow-list, loaded, and only the chats most recently updated, plus their card states. */
export function pickSnapshotQueries(queries: Query[], chats = SNAPSHOT_CHATS): Query[] {
  const loaded = queries.filter((q) => q.state.status === "success" && q.state.data != null);
  const recent = loaded
    .filter((q) => chatPart(q.queryKey)?.part === "messages")
    .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)
    .slice(0, chats)
    .map((q) => chatPart(q.queryKey)?.chat);
  const kept = new Set(recent);
  const picked = loaded.filter((q) => {
    if (isKept(q.queryKey)) return true;
    const c = chatPart(q.queryKey);
    return c !== null && kept.has(c.chat);
  });
  return [...picked, ...cardQueries(loaded, picked)];
}

/** A conversation's newest messages, without the ones still sending or that failed (they live in memory only). */
export function trimMessages(list: Message[], max = SNAPSHOT_MESSAGES): Message[] {
  const kept: Message[] = [];
  for (let i = list.length - 1; i >= 0 && kept.length < max; i--) {
    const m = list[i] as Message;
    if (!m.local) kept.push(m);
  }
  return kept.reverse();
}

function trimmed(q: DehydratedState["queries"][number]): DehydratedState["queries"][number] {
  if (chatPart(q.queryKey)?.part === "messages" && Array.isArray(q.state.data))
    return { ...q, state: { ...q.state, data: trimMessages(q.state.data as Message[]) } };
  return q;
}

export function createSnapshot(qc: QueryClient, storage: SnapshotStorage, options: SnapshotOptions = {}) {
  const saveAfterMs = options.saveAfterMs ?? SAVE_DELAY_MS;
  const keepAges = options.revalidate === "stale";
  const currentMe = () => qc.getQueryData<Me | null>(["me"]);
  let owner = currentMe()?.user.id ?? null;
  /** A save waiting for its time, then for a quiet moment (`whenIdle`). */
  let timer: ReturnType<typeof setTimeout> | null = null;
  let idle: (() => void) | null = null;
  /** Counts the wipes: a write that was on its way while one ran is taken back. */
  let wipes = 0;
  let dirty = true;
  let pending: Promise<void> | undefined;
  let following = false;
  let written = new Map<string, { state: unknown; json: string }>();
  let restored = new Set<string>();

  const cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    idle?.();
    idle = null;
  };

  /** Serializes only queries whose state object changed since the last snapshot write. Returns null when unchanged. */
  const serialize = (who: string): string | null => {
    const picked = pickSnapshotQueries(qc.getQueryCache().getAll());
    const parts: string[] = [];
    const next = new Map<string, { state: unknown; json: string }>();
    const changed = new Map<string, unknown>();
    for (const q of picked) {
      if (next.has(q.queryHash) || changed.has(q.queryHash)) continue;
      const last = written.get(q.queryHash);
      if (last && last.state === q.state) {
        parts.push(last.json);
        next.set(q.queryHash, last);
      } else {
        changed.set(q.queryHash, q.state);
      }
    }
    if (changed.size === 0 && next.size === written.size && written.size > 0 && owner === who) return null;
    if (changed.size > 0) {
      const state = dehydrate(qc, {
        shouldDehydrateQuery: (q) => changed.has(q.queryHash),
        // A request that waits for the network holds what it carries (a typed key, a header's value): never written.
        shouldDehydrateMutation: () => false,
      });
      for (const q of state.queries) {
        const json = JSON.stringify(trimmed(q));
        parts.push(json);
        next.set(q.queryHash, { state: changed.get(q.queryHash), json });
      }
    }
    written = next;
    return `{"v":${SNAPSHOT_VERSION},"savedAt":${Date.now()},"owner":${JSON.stringify(who)},"state":{"mutations":[],"queries":[${parts.join(",")}]}}`;
  };

  const save = async () => {
    dirty = false;
    const me = currentMe();
    if (!me || qc.getQueryState(["me"])?.status !== "success") return;
    // Waiting for its deletion: the server alone says so at every opening, never a copy from disk whose session may
    // have ended since.
    if (me.user.deletion) return wipe();
    const who = me.user.id;
    const text = serialize(who);
    owner = who;
    if (text === null) return;
    const at = wipes;
    if ((await storage.write(text).catch(() => false)) === false) {
      // The serialized cache describes only a successful write. Retry even without another query change.
      written.clear();
      dirty = true;
    }
    // Signed out while it was being written: nothing of that person stays.
    if (wipes !== at) await storage.remove().catch(() => {});
  };

  // Serialize writes so a slow previous flush cannot replace the newest state. Wipes still run immediately.
  const flush = () => {
    cancel();
    if (!dirty && following) return pending ?? Promise.resolve();
    const at = wipes;
    const next = pending
      ? pending.then(() => {
          if (wipes === at) return save();
        })
      : save();
    pending = next;
    return next.finally(() => {
      if (pending === next) pending = undefined;
    });
  };

  /** Time for the save that waited: it runs at the thread's next quiet moment. */
  const due = () => {
    timer = null;
    idle = whenIdle(() => {
      idle = null;
      void flush();
    });
  };

  const wipe = async () => {
    owner = null;
    wipes += 1;
    written = new Map();
    restored = new Set();
    cancel();
    // Start the removal now. The next owner's writes must wait for it and any older write still winding down.
    const removed = storage.remove().catch(() => {});
    pending = pending ? Promise.all([pending, removed]).then(() => {}) : removed;
    await removed;
  };

  const put = (snapshot: SavedSnapshot) => {
    const me = currentMe();
    if (me !== undefined && (me?.user.id !== snapshot.owner || me.user.deletion)) return false;
    owner = snapshot.owner;
    // The phone defers invalidation. The web revalidates even a fresh-looking copy on mount.
    const queries = snapshot.state.queries;
    if (keepAges) for (const q of queries) restored.add(q.queryHash);
    hydrate(
      qc,
      {
        mutations: [],
        queries: keepAges ? queries : queries.map((q) => ({ ...q, state: { ...q.state, isInvalidated: true } })),
      },
      { defaultOptions: { queries: { gcTime: CHAT_KEPT_MS } } },
    );
    return true;
  };

  return {
    /** Puts the saved snapshot in the cache; false when there was none (or it was too old, or another version). */
    async restore(): Promise<boolean> {
      const at = wipes;
      if (pending) await pending;
      const raw = await storage.read().catch(() => null);
      if (wipes !== at) return false;
      const snapshot = readSnapshot(raw);
      if (!snapshot) {
        if (raw) await wipe();
        return false;
      }
      return put(snapshot);
    },

    /** Synchronously hydrates a snapshot parsed by `readSnapshot` before the first frame. */
    restoreSaved(snapshot: SavedSnapshot): void {
      put(snapshot);
    },

    /** Invalidates queries hydrated under `revalidate: "stale"` that have not been refetched since restore. */
    revalidateRestored(): Promise<void> {
      const hashes = restored;
      restored = new Set();
      if (hashes.size === 0) return Promise.resolve();
      return qc.invalidateQueries({ predicate: (q) => hashes.has(q.queryHash) }, { cancelRefetch: false });
    },

    /**
     * Saves after changes (`saveAfterMs` after the first one, at a quiet moment) and drops the snapshot with its owner.
     * Returns the stop.
     */
    start(): () => void {
      following = true;
      owner ??= currentMe()?.user.id ?? null;
      const off = qc.getQueryCache().subscribe((event) => {
        const q = event.query;
        if (q.queryHash === ME_HASH) {
          if (event.type === "removed") return void wipe();
          if (event.type === "updated" && q.state.status === "success") {
            const who = currentMe()?.user.id ?? null;
            if (owner !== null && who !== owner) {
              void wipe();
              if (who) void qc.resetQueries({ queryKey: ["org"] });
            }
            owner = who;
          }
        }
        if (event.type === "removed") restored.delete(q.queryHash);
        // Only new data is worth a save: a request starting, failing or marked stale changes nothing kept.
        if (event.type !== "updated" || (event.action.type !== "success" && event.action.type !== "setState")) return;
        if (event.action.type === "success" && !event.action.manual) restored.delete(q.queryHash);
        if (!isKept(q.queryKey) && !chatPart(q.queryKey)) return;
        dirty = true;
        if (!timer && !idle) timer = setTimeout(due, saveAfterMs);
      });
      return () => {
        following = false;
        off();
      };
    },

    /** Saves now (the page is being hidden or the app goes to the background) if anything kept changed. */
    flush,

    wipe,
  };
}
