import {
  type Agent,
  type Edition,
  keys,
  type Member,
  onQueryEvent,
  type RealtimeConnection,
  unlessBooting,
  useAllAgents,
  useAuthConfig,
  useComputerSetup,
  useFormerAgents,
  useMachines,
  useMe,
  useMembers,
} from "@dougbot/client";
import { computerEdition } from "@dougbot/client/lib/computer";
import { formerById } from "@dougbot/client/lib/directory";
import { errorText } from "@dougbot/client/lib/errors";
import { clockHour } from "@dougbot/client/lib/format";
import { namesComputers } from "@dougbot/client/lib/machines";
import { hashKey, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { AppState, type AppStateStatus } from "react-native";
import { useOrg } from "@/providers/org";
import { useRealtime } from "@/providers/realtime";
import { haptics, rememberAgentLooks, useTheme, useToast } from "@/ui";
import { agentLook, daysAgo, displayCase, type PacedClock, pacedClock, whenKind } from "./logic";

/** The current organization's id. */
export function useOrgId(): string {
  return useOrg().orgId;
}

/** Safety ceiling before secondary queries release if `GET …/boot` takes unusually long or fails silently. */
const BOOT_SETTLE_FALLBACK_MS = 2_000;

/**
 * Whether the workspace's single `GET …/boot` request has settled for `orgId`. Secondary T=0 queries gate on this so
 * cold start prioritizes the boot payload while still rendering snapshot-hydrated cache data immediately at Frame 0.
 * Releases immediately once `keys.boot(orgId)` lands, on boot fallback/error, or when no boot request is in flight.
 */
export function useBootSettled(orgId: string): boolean {
  const qc = useQueryClient();
  const cache = qc.getQueryCache();
  const bootHash = useMemo(() => (orgId ? hashKey(keys.boot(orgId)) : ""), [orgId]);
  const readBooted = useCallback(() => Boolean(orgId && qc.getQueryData(keys.boot(orgId)) !== undefined), [qc, orgId]);
  const subscribeBoot = useCallback(
    (notify: () => void) => (bootHash ? onQueryEvent(cache, bootHash, ["added", "updated"], notify) : () => {}),
    [cache, bootHash],
  );
  const bootLanded = useSyncExternalStore(subscribeBoot, readBooted, readBooted);
  const [fallbackOrg, setFallbackOrg] = useState<string | null>(null);

  useEffect(() => {
    if (!orgId || bootLanded) return;
    if (unlessBooting({ queryKey: keys.boot(orgId) })) {
      setFallbackOrg(orgId);
      return;
    }
    const channelsHash = hashKey(keys.channels(orgId));
    const stopChannels = onQueryEvent(cache, channelsHash, ["updated"], () => {
      queueMicrotask(() => {
        if (unlessBooting({ queryKey: keys.boot(orgId) })) setFallbackOrg(orgId);
      });
    });
    const timer = setTimeout(() => setFallbackOrg(orgId), BOOT_SETTLE_FALLBACK_MS);
    return () => {
      stopChannels();
      clearTimeout(timer);
    };
  }, [cache, orgId, bootLanded]);

  return Boolean(orgId) && (bootLanded || fallbackOrg === orgId);
}

/**
 * Which words the computers get here: the Cloud's or self-host's (`computerEdition`). The server's
 * `workspaceComputer` until the workspace's setup answers, so it is known from boot; null while neither has said.
 */
export function useEdition(): Edition | null {
  const orgId = useOrgId();
  const booted = useBootSettled(orgId);
  return computerEdition(useComputerSetup(orgId, booted).data, useAuthConfig().data?.workspaceComputer);
}

/** Whether lines about where things run name the computer here (`namesComputers`); false while the list loads. */
export function useNamesComputers(): boolean {
  const orgId = useOrgId();
  const booted = useBootSettled(orgId);
  return namesComputers(useMachines(orgId, booted).data);
}

/** The signed-in person's id (null while it loads). */
export function useMeId(): string | null {
  return useMe().data?.user.id ?? null;
}

/** The signed-in person's @handle in this organization, lower-cased (null while it loads). */
export function useMyHandle(): string | null {
  const meId = useMeId();
  const members = useMembers(useOrgId());
  return members.data?.find((m) => m.userId === meId)?.handle?.toLowerCase() || null;
}

export interface Directory {
  agents: Agent[];
  agentById: Map<string, Agent>;
  /** The team's agent, or one no longer in it (archived or deleted): what it left still names it. */
  anyAgent: (id: string) => Agent | undefined;
  memberById: Map<string, Member>;
  /** People by lower-cased @handle. */
  memberByHandle: Map<string, Member>;
  loading: boolean;
  /** A person's or an agent's name ("" when unknown). */
  nameOf: (who: { type: string; id: string | null } | null | undefined) => string;
}

type DirectoryInputs = [
  orgId: string,
  agents: Agent[] | undefined,
  former: Parameters<typeof formerById>[0],
  members: Member[] | undefined,
  agentsLoading: boolean,
  membersLoading: boolean,
];

/** The last directory made per workspace, with what it was made from. */
const directories = new Map<string, { inputs: DirectoryInputs; directory: Directory }>();

function buildDirectory([, agents, former, members, agentsLoading, membersLoading]: DirectoryInputs): Directory {
  // Every name in display case where it shows ("junin", "JUNIN" → "Junin"); what is stored stays as typed.
  const shown = (agents ?? []).map((a) => {
    const name = displayCase(a.name);
    return name === a.name ? a : { ...a, name };
  });
  const agentById = new Map(shown.map((a) => [a.id, a]));
  const gone = formerById(former);
  const anyAgent = (id: string) => agentById.get(id) ?? gone.get(id);
  const memberById = new Map((members ?? []).map((m) => [m.userId, m]));
  const memberByHandle = new Map((members ?? []).filter((m) => m.handle).map((m) => [m.handle.toLowerCase(), m]));
  return {
    agents: shown.filter((a) => a.listed !== false),
    agentById,
    anyAgent,
    memberById,
    memberByHandle,
    loading: agentsLoading || membersLoading,
    nameOf: (who) => {
      if (!who?.id) return "";
      return who.type === "agent" ? (anyAgent(who.id)?.name ?? "") : (memberById.get(who.id)?.name ?? "");
    },
  };
}

/**
 * One `Directory` per workspace and data: every row and face of a long list asks for it, and each used to build its
 * own maps. The same lists (the query cache keeps their identity) give back the very same object.
 */
export function directoryOf(...inputs: DirectoryInputs): Directory {
  const kept = directories.get(inputs[0]);
  if (kept?.inputs.every((value, i) => value === inputs[i])) return kept.directory;
  const directory = buildDirectory(inputs);
  directories.set(inputs[0], { inputs, directory });
  return directory;
}

/** Agents and people of the organization, by id. `agents` is what lists and pickers offer (`listed`); the lookups
 * also resolve an agent unlisted to me, whose messages and public card still show. */
export function useDirectory(): Directory {
  const orgId = useOrgId();
  const agents = useAllAgents(orgId);
  const former = useFormerAgents(orgId);
  const members = useMembers(orgId);
  return useMemo(
    () => directoryOf(orgId, agents.data, former.data, members.data, agents.isLoading, members.isLoading),
    [orgId, agents.data, former.data, members.data, agents.isLoading, members.isLoading],
  );
}

/** Toasts and other places that only know an agent's id draw it from these looks (once, at the app's root). */
export function useRememberAgentLooks() {
  const agents = useAllAgents(useOrgId());
  useEffect(() => {
    if (agents.data) rememberAgentLooks(agents.data.map((a) => ({ id: a.id, ...agentLook(a) })));
  }, [agents.data]);
}

/** The organization's WebSocket (null until it opens). */
export function useConnection(): RealtimeConnection | null {
  return useRealtime().connection;
}

/** Theme colors by token name (`bg`, `raised`, `sunken`, `line`, `ink`, `muted`, `faint`, `agent`, `danger`…). */
export function useColors() {
  return useTheme().colors;
}

/** The formats `useWhen` writes times in, for one language. */
interface WhenFormats {
  time: Intl.DateTimeFormat;
  weekday: Intl.DateTimeFormat;
  date: Intl.DateTimeFormat;
  day: Intl.DateTimeFormat;
}

/**
 * Made once per language and kept: a format is costly to build (it reads the language's data), and every row of a
 * list asks for its time through `useWhen`.
 */
const whenFormats = new Map<string, WhenFormats>();

function whenFormatsOf(locale: string): WhenFormats {
  let formats = whenFormats.get(locale);
  if (!formats) {
    formats = {
      time: new Intl.DateTimeFormat(locale, { hour: clockHour(locale), minute: "2-digit" }),
      weekday: new Intl.DateTimeFormat(locale, { weekday: "short" }),
      date: new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }),
      day: new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long" }),
    };
    whenFormats.set(locale, formats);
  }
  return formats;
}

/** Times as the lists say them: "9:41" today, "Ontem", "seg", "12 out". */
export function useWhen() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language || "en";
  return useMemo(() => {
    const formats = whenFormatsOf(locale);
    const time = (iso: string) => formats.time.format(new Date(iso));
    let cachedDay = -1;
    const shortCache = new Map<string, string>();
    const short = (iso: string) => {
      if (!iso) return "";
      const bucket = Math.floor(Date.now() / 86_400_000);
      if (bucket !== cachedDay) {
        cachedDay = bucket;
        shortCache.clear();
      }
      const hit = shortCache.get(iso);
      if (hit !== undefined) return hit;
      let formatted: string;
      switch (whenKind(iso)) {
        case "time":
          formatted = time(iso);
          break;
        case "yesterday":
          formatted = t("mobile.time.yesterday");
          break;
        case "weekday":
          formatted = formats.weekday.format(new Date(iso)).replace(".", "");
          break;
        case "date":
          formatted = formats.date.format(new Date(iso)).replace(".", "");
          break;
      }
      if (shortCache.size >= 512) shortCache.clear();
      shortCache.set(iso, formatted);
      return formatted;
    };
    const day = (iso: string) => {
      const d = daysAgo(iso);
      if (d <= 0) return t("mobile.time.today");
      if (d === 1) return t("mobile.time.yesterday");
      return formats.day.format(new Date(iso));
    };
    return { time, short, day, locale };
  }, [t, locale]);
}

/** What `createClockHub` needs: timers, the time, and whether the app is in front. */
export interface ClockHubDeps {
  now: () => number;
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (timer: unknown) => void;
  /** Whether the app is in front now. */
  active: () => boolean;
  /** Hears the app coming to the front or leaving it; called once, on the first listener. */
  watchActive: (listener: (active: boolean) => void) => void;
}

const DEFAULT_PACE = 30_000;

const paceOf = (ms: number) => (Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_PACE);

/**
 * The time at each pace, shared by the whole app: one interval per pace however many rows read it (a hundred rows
 * with "há 5 min" are one timer, not a hundred), none while the app is in the background, and the time read afresh
 * when it comes back. A pace read by nobody keeps its last time; read again after a whole interval, it reads afresh,
 * so the time a pace gives is never older than the pace (`pacedClock`).
 */
export function createClockHub(deps: ClockHubDeps) {
  interface Pace {
    clock: PacedClock;
    listeners: Set<() => void>;
    timer: unknown;
  }
  const paces = new Map<number, Pace>();
  let watching = false;
  let active = true;

  const paceFor = (every: number): Pace => {
    let pace = paces.get(every);
    if (!pace) {
      pace = { clock: pacedClock({ every: Number.NaN, now: 0 }, every, deps.now()), listeners: new Set(), timer: null };
      paces.set(every, pace);
    }
    return pace;
  };
  const tell = (pace: Pace) => {
    for (const listener of [...pace.listeners]) listener();
  };
  const stop = (pace: Pace) => {
    if (pace.timer !== null) deps.clearInterval(pace.timer);
    pace.timer = null;
  };
  const start = (every: number, pace: Pace) => {
    if (pace.timer !== null || !active || pace.listeners.size === 0) return;
    pace.timer = deps.setInterval(() => {
      pace.clock = { every, now: deps.now() };
      tell(pace);
    }, every);
  };
  const setActive = (now: boolean) => {
    if (now === active) return;
    active = now;
    for (const [every, pace] of paces) {
      if (!active) stop(pace);
      else if (pace.listeners.size > 0) {
        pace.clock = { every, now: deps.now() };
        start(every, pace);
        tell(pace);
      }
    }
  };

  return {
    read(ms: number): number {
      const every = paceOf(ms);
      const pace = paceFor(every);
      const at = deps.now();
      if (pace.listeners.size === 0 && (at - pace.clock.now >= every || at < pace.clock.now)) {
        pace.clock = { every, now: at };
      }
      return pace.clock.now;
    },
    subscribe(ms: number, listener: () => void): () => void {
      if (!watching) {
        watching = true;
        active = deps.active();
        deps.watchActive(setActive);
      }
      const every = paceOf(ms);
      const pace = paceFor(every);
      // A pace idle for an interval refreshes before its new reader reads it.
      if (pace.listeners.size === 0 && active) {
        const at = deps.now();
        if (at - pace.clock.now >= every || at < pace.clock.now) pace.clock = { every, now: at };
      }
      pace.listeners.add(listener);
      start(every, pace);
      return () => {
        pace.listeners.delete(listener);
        if (pace.listeners.size === 0) stop(pace);
      };
    },
    /** Intervals running now (for tests). */
    running: () => [...paces.values()].filter((pace) => pace.timer !== null).length,
  };
}

/**
 * Maps React Native `AppState` changes to foreground/background transitions while ignoring transient iOS `"inactive"`
 * overlays (Control Center, Face ID, Notification Center, alerts, share sheets).
 */
export function createAppStateActiveBridge(
  initialState: AppStateStatus | string | null | undefined,
  listener: (active: boolean) => void,
): (state: AppStateStatus) => void {
  let inBackground = initialState === "background";
  return (state) => {
    if (state === "background") {
      if (inBackground) return;
      inBackground = true;
      listener(false);
    } else if (state === "active" && inBackground) {
      inBackground = false;
      listener(true);
    }
  };
}

const clockHub = createClockHub({
  now: () => Date.now(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (timer) => clearInterval(timer as ReturnType<typeof setInterval>),
  active: () => AppState.currentState !== "background",
  watchActive: (listener) => {
    AppState.addEventListener("change", createAppStateActiveBridge(AppState.currentState, listener));
  },
});

const noopUnsubscribe = () => {};

/**
 * The current time, refreshed every `ms` (fuses, "expira em", clocks), from the app's shared clock (`createClockHub`).
 * A new `ms` reads that pace's time in the render that asks for it, never older than the pace (`pacedClock`).
 * Passing `enabled = false` skips subscribing to the shared clock so idle components never re-render on timer ticks.
 */
export function useNow(ms = 30_000, enabled = true): number {
  const subscribe = useCallback(
    (listener: () => void) => (enabled ? clockHub.subscribe(ms, listener) : noopUnsubscribe),
    [ms, enabled],
  );
  const read = useCallback(() => (enabled ? clockHub.read(ms) : 0), [ms, enabled]);
  return useSyncExternalStore(subscribe, read, read);
}

/**
 * Pull to refresh that spins only for the person's own pull. Driving `RefreshControl` from a query's
 * `isRefetching` made every background refetch (realtime, polling, focus) start the spinner from code,
 * and on iOS that moves the scroll view by the spinner's height without counting the native header's
 * inset: the content slid up under the large title.
 */
export function usePullRefresh(refetch: () => Promise<unknown>): { refreshing: boolean; onRefresh: () => void } {
  const [refreshing, setRefreshing] = useState(false);
  const latest = useRef(refetch);
  useEffect(() => {
    latest.current = refetch;
  });
  const onRefresh = useCallback(() => {
    // One light tap on the frame the pull catches (the spinner locks in), as the system's own lists do: the release
    // is felt as well as seen.
    haptics.light();
    setRefreshing(true);
    void Promise.resolve()
      .then(() => latest.current())
      .catch(() => undefined)
      .finally(() => setRefreshing(false));
  }, []);
  return { refreshing, onRefresh };
}

/** A failed request's toast: its reason in the person's words (`errorText`), never a bare "try again". */
export function useErrorToast() {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  return useCallback(
    (error: unknown) => toast({ title: errorText(t, error, i18n.language), icon: "x" }),
    [t, i18n.language, toast],
  );
}
