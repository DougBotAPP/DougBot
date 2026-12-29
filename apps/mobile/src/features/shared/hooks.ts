import {
  type Edition,
  type RealtimeConnection,
  useAllAgents,
  useAuthConfig,
  useComputerSetup,
  useMachines,
  useMe,
  useMembers,
} from "@dougbot/client";
import { computerEdition } from "@dougbot/client/lib/computer";
import { errorText } from "@dougbot/client/lib/errors";
import { namesComputers } from "@dougbot/client/lib/machines";
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { AppState } from "react-native";
import { useOrg } from "@/providers/org";
import { useRealtime } from "@/providers/realtime";
import { haptics, rememberAgentLooks, useTheme, useToast } from "@/ui";
import { type Directory, DirectoryContext } from "./directory";
import { agentLook, daysAgo, type PacedClock, pacedClock } from "./logic";
import { shortCache, whenFormatsOf } from "./time-labels";

/** The current organization's id. */
export function useOrgId(): string {
  return useOrg().orgId;
}

/**
 * Which words the computers get here: the Cloud's or self-host's (`computerEdition`). The server's
 * `workspaceComputer` until the workspace's setup answers, so it is known from boot; null while neither has said.
 */
export function useEdition(): Edition | null {
  return computerEdition(useComputerSetup(useOrgId()).data, useAuthConfig().data?.workspaceComputer);
}

/** Whether lines about where things run name the computer here (`namesComputers`); false while the list loads. */
export function useNamesComputers(): boolean {
  return namesComputers(useMachines(useOrgId()).data);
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

export type { Directory } from "./directory";
export { directoryOf } from "./directory";

/** Agents and people of the organization, by id. `agents` is what lists and pickers offer (`listed`); the lookups
 * also resolve an agent unlisted to me, whose messages and public card still show. */
export function useDirectory(): Directory {
  const store = useContext(DirectoryContext);
  if (!store) throw new Error("useDirectory must be used inside an organization route");
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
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

/** Times as the lists say them: "9:41" today, "Ontem", "seg", "12 out". */
export function useWhen() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language || "en";
  return useMemo(() => {
    const formats = whenFormatsOf(locale);
    const time = (iso: string) => formats.time.format(new Date(iso));
    const short = shortCache(formats, t("mobile.time.yesterday"));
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

const clockHub = createClockHub({
  now: () => Date.now(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (timer) => clearInterval(timer as ReturnType<typeof setInterval>),
  active: () => AppState.currentState === "active",
  watchActive: (listener) => {
    AppState.addEventListener("change", (state) => listener(state === "active"));
  },
});

/**
 * The current time, refreshed every `ms` (fuses, "expira em", clocks), from the app's shared clock (`createClockHub`).
 * A new `ms` reads that pace's time in the render that asks for it, never older than the pace (`pacedClock`).
 */
export function useNow(ms = 30_000): number {
  const subscribe = useCallback((listener: () => void) => clockHub.subscribe(ms, listener), [ms]);
  const read = useCallback(() => clockHub.read(ms), [ms]);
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
