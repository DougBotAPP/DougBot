import { seenList } from "@dougbot/client/lib/seen-list";
import * as SecureStore from "expo-secure-store";
import { STORAGE_PREFIX } from "@/config";

/**
 * Small values the app remembers (theme, current organization, push token, collapsed sections), in SecureStore.
 * Reads never throw: a missing or unreadable value is `null`.
 *
 * Every SecureStore call is a trip to the system's keystore (on Android a Binder call, the keystore's crypto and a
 * disk commit), and the synchronous ones hold the JS thread for all of it. So each value is read from the store once
 * and kept in memory, every write lands in memory at once (a `readValueSync` in the same render sees it) and reaches
 * the store later, off the hot path, one write after another per key so a later write never lands before an earlier.
 */
const key = (name: string) => `${STORAGE_PREFIX}.${name}`;

/** What `createCachedStorage` needs from a store: SecureStore's calls of the same names. */
export interface StorageBackend {
  getItem: (key: string) => string | null;
  getItemAsync: (key: string) => Promise<string | null>;
  setItemAsync: (key: string, value: string) => Promise<void>;
  deleteItemAsync: (key: string) => Promise<void>;
}

export interface CachedStorage {
  readSync: (key: string) => string | null;
  read: (key: string) => Promise<string | null>;
  /** Kept in memory at once; reaches the store in the background. */
  writeSync: (key: string, value: string) => void;
  /** Kept in memory at once; resolves once this write (and every earlier one of the key) reached the store. */
  write: (key: string, value: string | null) => Promise<void>;
  /** Every write still on its way. */
  flush: () => Promise<void>;
}

/** A store read once per key and written behind, in order per key. Never throws: a failing store is a missing value. */
export function createCachedStorage(backend: StorageBackend): CachedStorage {
  const memory = new Map<string, string | null>();
  const pending = new Map<string, Promise<void>>();
  const inFlight = new Map<string, Promise<string | null>>();
  const failed = new Set<string>();

  const persist = (k: string, value: string | null): Promise<void> => {
    const before = pending.get(k) ?? Promise.resolve();
    const next = before
      .then(() => (value === null ? backend.deleteItemAsync(k) : backend.setItemAsync(k, value)))
      .then(
        () => {
          failed.delete(k);
        },
        () => {
          // Storage unavailable: the app works without remembering; allow retry on a subsequent write.
          failed.add(k);
        },
      );
    pending.set(k, next);
    void next.then(() => {
      if (pending.get(k) === next) pending.delete(k);
    });
    return next;
  };

  return {
    readSync(k) {
      if (memory.has(k)) return memory.get(k) ?? null;
      try {
        const value = backend.getItem(k);
        memory.set(k, value);
        return value;
      } catch {
        return null;
      }
    },
    read(k) {
      if (memory.has(k)) return Promise.resolve(memory.get(k) ?? null);
      const running = inFlight.get(k);
      if (running) return running;
      let promise: Promise<string | null> | undefined;
      promise = (async () => {
        try {
          const value = await backend.getItemAsync(k);
          // A write while the store answered is newer than what it read.
          if (!memory.has(k)) memory.set(k, value);
          return memory.get(k) ?? null;
        } catch {
          return null;
        } finally {
          if (inFlight.get(k) === promise) inFlight.delete(k);
        }
      })();
      inFlight.set(k, promise);
      return promise;
    },
    writeSync(k, value) {
      if (memory.has(k) && memory.get(k) === value && !pending.has(k) && !failed.has(k)) return;
      memory.set(k, value);
      void persist(k, value);
    },
    write(k, value) {
      // Keys already matching the keystore value with no in-flight or failed writes need no redundant IPC.
      if (memory.has(k) && memory.get(k) === value && !pending.has(k) && !failed.has(k)) {
        return Promise.resolve();
      }
      memory.set(k, value);
      return persist(k, value);
    },
    async flush() {
      while (pending.size > 0) await Promise.all([...pending.values()]);
    },
  };
}

const stored = createCachedStorage(SecureStore);
const authStored = createCachedStorage(SecureStore);

/**
 * In-memory cached SecureStore adapter for Better Auth (`authClient`): reads hit memory after the first access and
 * writes flush off the render thread in per-key order.
 */
export const cachedSecureStore = {
  getItem: (storeKey: string) => authStored.readSync(storeKey),
  getItemAsync: (storeKey: string) => authStored.read(storeKey),
  setItem: (storeKey: string, value: string) => {
    authStored.writeSync(storeKey, value);
  },
  setItemAsync: (storeKey: string, value: string) => authStored.write(storeKey, value),
};

export function readValue(name: string): Promise<string | null> {
  return stored.read(key(name));
}

export function readValueSync(name: string): string | null {
  return stored.readSync(key(name));
}

/** `writeValue` at once, for a value read back in the same render (`readValueSync`). */
export function writeValueSync(name: string, value: string): void {
  stored.writeSync(key(name), value);
}

export function writeValue(name: string, value: string | null): Promise<void> {
  return stored.write(key(name), value);
}

/** Names of the remembered values (one place, so sign-out can clear them all). */
export const STORED = {
  theme: "theme",
  org: "org",
  pushToken: "push-token",
  pushAsked: "push-asked",
  /** The person turned notifications off in the app (no silent re-registration). */
  pushOff: "push-off",
  /** How many times our notifications sheet opened by itself (@dougbot/client/lib/push-offer). */
  pushOffers: "push-offers",
  /** The wiki pages last opened on this phone, per workspace (JSON: org id → slugs, newest first). */
  wikiRecent: "wiki-recent",
  /** When each workspace was last opened (JSON: org id → ms), for the channel's greeting of a new day (ADR 0090). */
  channelVisits: "channel-visits",
  /** The newcomers who closed their #general welcome (JSON list of "user:org"). */
  arrivalClosed: "arrival-closed",
  /** Conversas' sections the person collapsed (JSON list). */
  homeCollapsed: "home-collapsed",
  /** The home's widgets in each workspace while the server can't keep them (JSON by workspace id; features/home). */
  homeWidgets: "home-widgets",
  /** Conversas' "Hoje" left open ("1") or closed (anything else) on this phone (features/chats/TodayStrip). */
  todayOpen: "today-open",
  /** The person's own number for "Me ligue", while the server can't keep it (features/phone-call). */
  myPhone: "my-phone",
  /** The Threads tab's sections the person collapsed (JSON list). */
  threadsCollapsed: "threads-collapsed",
  /**
   * Conversas' parts by sector (and "Outras conversas") the person closed, or opened where they start closed (JSON
   * list: `group:<id>`, `+group:<id>`, `lab:rest`; features/chats/sectors.ts).
   */
  sectorParts: "sector-parts",
  /** An iPad's conversations put away beside the page ("1"; features/wide). */
  listHidden: "list-hidden",
  /** How Conversas' Todas stands on this phone: "category" (default), "kind" or "none" (features/chats/sectors.ts). */
  listGrouping: "list-grouping",
  /** Agentes' groups the person collapsed, in every workspace (JSON list of group ids). */
  agentGroupsCollapsed: "agent-groups-collapsed",
  /** The agent profile's tab last chosen (Hoje, Acesso, Memória): every profile opens on it (features/agents). */
  agentProfileTab: "agent-profile-tab",
  /** An invitation opened before signing in: dealt with once the person is in (features/auth/invite.ts). */
  invite: "invite",
  /** The request this phone made through a link, with the key that signs in once approved (features/auth/invite.ts). */
  joinAsked: "join-asked",
  /** The app's sounds on this phone: a style of `@dougbot/ui/sfx` or "off" (lib/sounds.ts). */
  sounds: "sounds",
  /** Pulling a conversation past its end opens its agent's or group's information: "off" turns it off (features/chat). */
  pullInfo: "pull-info",
  /** Offline-computer notices the person closed, by outage (JSON list; features/outages). */
  outagesDismissed: "outages-dismissed",
  /** AI-limit alerts the person closed, by episode id (JSON list; features/ai/AiLimitNotices). */
  aiLimitsDismissed: "ai-limits-dismissed",
  /** The last conversation opened in each workspace (JSON by workspace id): "Onde você parou" (ADR 0108). */
  lastPlace: "last-place",
  /** Recent searches, newest first, per workspace (JSON by workspace id; ADR 0123). */
  searchRecent: "search-recent",
  /** The Vault items starred on this phone, per workspace (JSON by workspace id: item ids; features/vault). */
  vaultFavorites: "vault-favorites",
  /** Recent searches inside one conversation, newest first (JSON by `<workspace id>:<channel id>`). */
  conversationSearchRecent: "conversation-search-recent",
  /** The person has touched the trackpad: its lesson is over ("1"). */
  trackpadTaught: "trackpad-taught",
  /** The "Double tap = 👍" line under a message was shown once, or the person double tapped already ("1"). */
  doubleTapTaught: "double-tap-taught",
  /** `<user id>.<org id>` entries (JSON list): the right hand's DM was opened there, so its "Novo" is gone. */
  rightHandSeen: "right-hand-seen",
  /** The speed voice messages play at on this phone: "1", "1.5" or "2" (features/voice/speed.ts). */
  voiceSpeed: "voice-speed",
  /** The person held the send button to stop an agent and send once: the composer's hint is over ("1"). */
  stopSendTaught: "stop-send-taught",
  /** The tools pinned to Início's front row, per workspace (JSON by workspace id: tool keys; features/chats/all-tools). */
  homePins: "home-pins",
  /**
   * Nova sessão's local boundaries while the server has no sessions (docs/adr/doug-0057-redesign-vidro-celular.md), per
   * conversation (JSON by `<workspace id>:<channel id>`; features/chat/sessions.ts).
   */
  chatSessions: "chat-sessions",
  /** Atalhos: on or off, voice or dictation, which agent (JSON; features/shortcuts). */
  talk: "talk",
  /** The agents the system's pickers offer, per workspace opened on this phone (JSON list; features/shortcuts). */
  talkAgents: "talk-agents",
  /** The Apple Watch: its default agent and whether approvals show on it (JSON; features/watch). */
  watch: "watch",
  /** Local app lock settings: enabled, biometrics, auto-lock timeout and app-switcher privacy (JSON; features/app-lock). */
  appLock: "app-lock",
  /** Salted PBKDF2 hash and lockout state for the optional in-app PIN (JSON; features/app-lock). */
  appLockPin: "app-lock-pin",
} as const;

/** Per-device preferences kept even after signing out of an account. */
const DEVICE_PREFS = new Set<string>([STORED.theme]);

export async function clearStoredValues(): Promise<void> {
  await Promise.all(
    Object.values(STORED)
      .filter((name) => !DEVICE_PREFS.has(name))
      .map((name) => writeValue(name, null)),
  );
}

/** The right hand's DM opened, from its row or any other way in (`rightHandSeenKey`): its row's "Novo" is gone. */
export const rightHandSeen = seenList(
  () => readValueSync(STORED.rightHandSeen),
  (value) => writeValueSync(STORED.rightHandSeen, value),
);
