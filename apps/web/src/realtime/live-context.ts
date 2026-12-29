import type {
  AgentQuestion,
  ConnectionStatus,
  ConsultsState,
  LiveRun,
  MemoryUpdate,
  RealtimeConnection,
  ReceiptsState,
  SecretRequest,
  StreamsState,
  TypingState,
} from "@dougbot/client";
import { keyedListeners } from "@dougbot/client/lib/keyed-listeners";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { StreamsStore } from "./context";

/** An agent I mentioned and my roles don't let me call, per channel: only for me, never stored. */
export interface LiveNotice {
  key: string;
  agentId: string;
  threadId: string | null;
  messageId: string;
  /** `channel.agents_denied` (this channel's exceptions, ADR 0134) or the agent's audience, with what words it. */
  code?: string;
  params?: Record<string, unknown>;
}

export interface LiveMemoryCard {
  key: string;
  agentId: string;
  threadId: string;
  update: MemoryUpdate;
}

/** Live state shared by the channel and the sidebar: runs, receipts and who is typing. */
export interface LiveState {
  streams: StreamsState;
  receipts: ReceiptsState;
  typing: TypingState;
  /** Latest state of agent questions (answered elsewhere, or by us). */
  questions: Record<string, AgentQuestion>;
  /** Latest state of secret requests (answered here or elsewhere; ADR 0027). */
  secrets: Record<string, SecretRequest>;
  /** `memory.updated` cards per channel (live; they aren't in the message list). */
  memory: Record<string, LiveMemoryCard[]>;
  /** An agent I mentioned and my roles don't let me call, per channel: only for me, never stored. */
  notices: Record<string, LiveNotice[]>;
  /** Stopped runs someone continued (`run.continued`, or our own "Continuar"): run id -> the new run's id. */
  continued: Record<string, string | null>;
  /** Agents asking other agents right now (`agent.consulting` / `agent.consulted`), by the asking run. */
  consults: ConsultsState;
}

/** Granular subscription channels of `LiveState` so streaming deltas never wake unrelated slices. */
type ThreadSlice = `threads:${string}`;
export type LiveSlice = keyof LiveState | "streamsStructural" | ThreadSlice;

/** Keep the panel and individual roots distinct even when ids contain separators. */
export const threadSlice = (channelId: string, root?: string): ThreadSlice =>
  `threads:${JSON.stringify([channelId, root])}`;

export const EMPTY_LIVE_STATE: LiveState = {
  streams: { runs: {}, finished: {} },
  receipts: {},
  typing: {},
  questions: {},
  secrets: {},
  memory: {},
  notices: {},
  continued: {},
  consults: {},
};

export interface RealtimeValue {
  connection: RealtimeConnection | null;
  streams: StreamsStore;
}

export const RealtimeContext = createContext<RealtimeValue | null>(null);

export interface BridgeStoreHandle {
  store: StreamsStore;
  attach: (real: StreamsStore | null) => void;
}

export { keyedListeners };

/**
 * Stable StreamsStore facade used before the heavy `realtime/context` runtime chunk mounts.
 * Delegates `get`/`subscribe` seamlessly, forwards mutations once attached, and requests runtime load on demand.
 */
export function createBridgeStore(onDemand: () => void): BridgeStoreHandle {
  let real: StreamsStore | null = null;
  let unsubReal: (() => void) | null = null;
  const listeners = new Set<() => void>();
  const slices = keyedListeners<LiveSlice>();
  const runs = keyedListeners<string>();
  const pending: Array<(s: StreamsStore) => void> = [];
  const notify = () => {
    for (const l of listeners) l();
  };
  const attach = (next: StreamsStore | null) => {
    unsubReal?.();
    real = next;
    unsubReal = next?.subscribe(notify) ?? null;
    slices.attach(next?.subscribeSlice);
    runs.attach(next?.subscribeRun);
    if (next) {
      const queued = pending.splice(0, pending.length);
      for (const run of queued) run(next);
    }
    notify();
    slices.notifyAll();
    runs.notifyAll();
  };

  const store = new Proxy(
    {
      get: () => (real ? real.get() : EMPTY_LIVE_STATE),
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      subscribeSlice: slices.subscribe,
      subscribeRun: runs.subscribe,
      sweep: () => (real ? real.sweep() : []),
    } as unknown as StreamsStore,
    {
      get(target, prop, receiver) {
        if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
        return (...args: unknown[]) => {
          onDemand();
          if (real) {
            const fn = real[prop as keyof StreamsStore];
            if (typeof fn === "function") return (fn as (...a: unknown[]) => unknown)(...args);
          } else {
            pending.push((s) => {
              const fn = s[prop as keyof StreamsStore];
              if (typeof fn === "function") (fn as (...a: unknown[]) => unknown)(...args);
            });
          }
          return undefined;
        };
      },
    },
  );

  return { store, attach };
}

let quietBridge: StreamsStore | null = null;
const getQuietStore = () => {
  quietBridge ??= createBridgeStore(() => {}).store;
  return quietBridge;
};

export function useRealtime() {
  const value = useContext(RealtimeContext);
  if (!value) throw new Error("useRealtime must be used inside RealtimeProvider");
  return value;
}

/** The workspace's socket, for what listens to its person's own events (a voice room's signals, ADR doug-0006). */
export const useRealtimeConnection = () => useContext(RealtimeContext)?.connection ?? null;

export function useLiveStore() {
  return useRealtime().streams;
}

function shallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  }
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const ka = Object.keys(ra);
  const kb = Object.keys(rb);
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && Object.is(ra[k], rb[k]));
}

function useLiveWithSubscription<T>(
  subscribe: (store: StreamsStore, listener: () => void) => () => void,
  subKey: string,
  select: (state: LiveState) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const store = useContext(RealtimeContext)?.streams ?? getQuietStore();
  const selectRef = useRef(select);
  selectRef.current = select;
  const subscribeRef = useRef(subscribe);
  subscribeRef.current = subscribe;
  const [value, setValue] = useState(() => select(store.get()));
  const valueRef = useRef(value);
  valueRef.current = value;
  const derived = select(store.get());
  const changed = !isEqual(value, derived) && !shallowEqual(value, derived);
  const derivedRef = useRef(derived);
  const changedRevRef = useRef(0);
  if (changed) {
    derivedRef.current = derived;
    changedRevRef.current += 1;
  }
  const changedRev = changedRevRef.current;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the selector, subscribe fn and isEqual are read through refs
  useEffect(() => {
    const check = () => {
      const next = selectRef.current(store.get());
      // As the render's check: a selector that builds a new array of the same items re-renders nothing per delta.
      if (!isEqual(valueRef.current, next) && !shallowEqual(valueRef.current, next)) {
        valueRef.current = next;
        setValue(() => next);
      }
    };
    check();
    return subscribeRef.current(store, check);
  }, [store, subKey]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: derived value is held in derivedRef
  useEffect(() => {
    if (!changed) return;
    const next = derivedRef.current;
    if (!isEqual(valueRef.current, next) && !shallowEqual(valueRef.current, next)) {
      valueRef.current = next;
      setValue(() => next);
    }
  }, [changed, changedRev]);
  return changed ? derived : value;
}

const subAll = (store: StreamsStore, l: () => void) => store.subscribe(l);

/**
 * Subscribes to a slice of the live store; re-renders only when that slice
 * changes (`isEqual`), so a streaming delta re-renders the streaming row, not
 * the whole timeline.
 */
export function useLive<T>(select: (state: LiveState) => T, isEqual: (a: T, b: T) => boolean = Object.is): T {
  return useLiveWithSubscription(subAll, "all", select, isEqual);
}

/** Subscribes ONLY to one slice of `LiveState` (never woken by unrelated slices or streaming deltas). */
export function useLiveSlice<K extends keyof LiveState, T>(
  slice: K,
  select: (sliceState: LiveState[K]) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  return useLiveWithSubscription(
    (store, l) => store.subscribeSlice(slice, l),
    `slice:${slice}`,
    (state) => select(state[slice]),
    isEqual,
  );
}

/** Subscribes to `streams` updates (all stream changes, isolated from receipts/typing/memory/questions/etc). */
export function useStreams<T>(select: (state: StreamsState) => T, isEqual?: (a: T, b: T) => boolean): T {
  return useLiveWithSubscription(
    (store, l) => store.subscribeSlice("streams", l),
    "slice:streams",
    (s) => select(s.streams),
    isEqual,
  );
}

/**
 * Subscribes ONLY to structural run changes (run start/end, status, tool, step, plan, stopping, retry, work) —
 * completely silent during 60fps `agent.draft` / `agent.reasoning` / `agent.delta` / `agent.tool.output` text streaming.
 */
export function useStreamsStructural<T>(
  select: (state: StreamsState) => T,
  isEqual?: (a: T, b: T) => boolean,
  slice: "streamsStructural" | ThreadSlice = "streamsStructural",
): T {
  return useLiveWithSubscription(
    (store, l) => store.subscribeSlice(slice, l),
    `slice:${slice}`,
    (s) => select(s.streams),
    isEqual,
  );
}

const noopUnsub = () => {};

/** Subscribes ONLY to a single run's live updates by `runId` (zero wakeups from other runs or slices). */
export function useLiveRun(runId: string | null | undefined): LiveRun | undefined {
  return useLiveWithSubscription(
    (store, l) => (runId ? store.subscribeRun(runId, l) : noopUnsub),
    runId ? `run:${runId}` : "run:none",
    (s) => (runId ? s.streams.runs[runId] : undefined),
  );
}

export function useConnectionStatus(): ConnectionStatus {
  const { connection } = useRealtime();
  const [status, setStatus] = useState<ConnectionStatus>(connection?.status ?? "idle");
  useEffect(() => {
    if (!connection) {
      setStatus("idle");
      return;
    }
    setStatus(connection.status);
    return connection.onStatus(setStatus);
  }, [connection]);
  return status;
}
