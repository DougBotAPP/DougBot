import type { LiveRun, LiveWork, StreamsState } from "@dougbot/client";
import { waitsForWords } from "@dougbot/client/lib/activity";
import { shownWhileWriting } from "@dougbot/ui/answer/cards";

/**
 * Pure external store and structural-change predicates for live chat runs.
 *
 * High-frequency streaming events (`agent.delta`, `agent.draft`, `agent.reasoning`, `agent.tool.output`)
 * update the live `streams` state and notify only the specific run's subscribers (batched to at most one
 * notification per animation frame). Structural changes (run start/end, status/phase transitions, tool calls,
 * plan updates, draft appearance/disappearance, receipts, typing, consults, notices, reconnect reconciliation)
 * flush immediately and advance the structural snapshot that `ChatScreen` subscribes to.
 *
 * Every field of `StreamsState`, `LiveRun`, and `LiveWork` is classified in compile-time exhaustive key maps
 * below so adding a field to any upstream type fails typecheck until its structural vs streaming behavior is
 * explicitly decided.
 */

type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;

type LiveSteerWork = Extract<LiveWork, { kind: "steer" }>;
type LiveCallWork = Extract<LiveWork, { kind: "call" }>;

/** Exhaustive classification of every `StreamsState` key. */
export const STREAMS_STATE_KEYS = {
  runs: "runs",
  finished: "structural",
  background: "structural",
  landing: "structural",
} as const satisfies Record<keyof StreamsState, "runs" | "structural">;

type RunsStreamsKeys = {
  [K in keyof StreamsState]-?: (typeof STREAMS_STATE_KEYS)[K] extends "runs" ? K : never;
}[keyof StreamsState];
const _assertRunsStreamsKeys: AssertExact<RunsStreamsKeys, "runs"> = true;
void _assertRunsStreamsKeys;

const STRUCTURAL_STREAMS_KEYS = (Object.keys(STREAMS_STATE_KEYS) as (keyof StreamsState)[]).filter(
  (k): k is Exclude<keyof StreamsState, "runs"> => STREAMS_STATE_KEYS[k] === "structural",
);

/** Exhaustive classification of every `LiveSteerWork` key. */
export const LIVE_STEER_WORK_KEYS = {
  kind: "structural",
  messageId: "structural",
  now: "structural",
} as const satisfies Record<keyof LiveSteerWork, "structural">;

const STRUCTURAL_STEER_WORK_KEYS = Object.keys(LIVE_STEER_WORK_KEYS) as (keyof LiveSteerWork)[];

/** Exhaustive classification of every `LiveCallWork` key. */
export const LIVE_CALL_WORK_KEYS = {
  kind: "structural",
  id: "structural",
  tool: "structural",
  connector: "structural",
  service: "structural",
  serviceIcon: "structural",
  detail: "structural",
  code: "structural",
  running: "structural",
  since: "structural",
  ms: "structural",
  failed: "structural",
  result: "structural",
  outcome: "structural",
  slip: "structural",
  held: "structural",
  command: "structural",
  why: "structural",
  refusal: "structural",
  requestId: "structural",
  autoApproved: "structural",
  /** Transition between empty and non-empty affects `toolItemsLive` folding; further appends are streaming-only. */
  output: "custom",
} as const satisfies Record<keyof LiveCallWork, "structural" | "custom" | "stream">;

type CustomCallWorkKeys = {
  [K in keyof LiveCallWork]-?: (typeof LIVE_CALL_WORK_KEYS)[K] extends "custom" ? K : never;
}[keyof LiveCallWork];
const _assertCustomCallWorkKeys: AssertExact<CustomCallWorkKeys, "output"> = true;
void _assertCustomCallWorkKeys;

const STRUCTURAL_CALL_WORK_KEYS = (Object.keys(LIVE_CALL_WORK_KEYS) as (keyof LiveCallWork)[]).filter(
  (k) => LIVE_CALL_WORK_KEYS[k] === "structural",
);

/**
 * Exhaustive classification of every `LiveRun` key:
 * - `structural`: compared by reference in `runChangedStructurally` (updates `ChatScreen` immediately) and visibly.
 * - `custom`: compared by custom structural predicates (`draft`, `work`) and by reference in `runChangedVisibly`.
 * - `stream`: streaming-only for `ChatScreen`, compared by reference in `runChangedVisibly` for per-run subscribers.
 * - `silent`: non-rendered heartbeat metadata (`lastEventAt`), triggers neither structural nor per-run updates.
 */
export const LIVE_RUN_KEYS = {
  runId: "structural",
  agentId: "structural",
  channelId: "structural",
  threadId: "structural",
  replyInThread: "structural",
  status: "structural",
  since: "structural",
  startedAt: "structural",
  workingSince: "structural",
  triggerMessageId: "structural",
  error: "structural",
  errorCode: "structural",
  errorParams: "structural",
  provisional: "structural",
  tool: "structural",
  connector: "structural",
  service: "structural",
  serviceIcon: "structural",
  toolDetail: "structural",
  step: "structural",
  stopping: "structural",
  browserWait: "structural",
  retry: "structural",
  canceledBy: "structural",
  code: "structural",
  plan: "structural",
  steerNow: "structural",
  mediaAsked: "structural",
  draft: "custom",
  work: "custom",
  output: "stream",
  cards: "stream",
  reasoning: "stream",
  lastEventAt: "silent",
} as const satisfies Record<keyof LiveRun, "structural" | "custom" | "stream" | "silent">;

type CustomRunKeys = {
  [K in keyof LiveRun]-?: (typeof LIVE_RUN_KEYS)[K] extends "custom" ? K : never;
}[keyof LiveRun];
const _assertCustomRunKeys: AssertExact<CustomRunKeys, "draft" | "work"> = true;
void _assertCustomRunKeys;

const STRUCTURAL_RUN_KEYS = (Object.keys(LIVE_RUN_KEYS) as (keyof LiveRun)[]).filter(
  (k) => LIVE_RUN_KEYS[k] === "structural",
);

const VISIBLE_STREAM_RUN_KEYS = (Object.keys(LIVE_RUN_KEYS) as (keyof LiveRun)[]).filter(
  (k) => LIVE_RUN_KEYS[k] === "stream" || LIVE_RUN_KEYS[k] === "custom",
);

/** Events that only ever modify `streams` (never consults, receipts, typing, or query caches). */
export function isPureStreamingEvent(event: { type: string }): boolean {
  return event.type === "agent.draft" || event.type === "agent.reasoning" || event.type === "agent.tool.output";
}

/** High-frequency streaming events whose non-structural deltas batch per frame. */
export function isStreamingEvent(event: { type: string }): boolean {
  return isPureStreamingEvent(event) || event.type === "agent.delta";
}

/** Whether a run has any non-whitespace draft text (hides media generation placeholders via `makingMedia`). */
export function hasDraftText(run: Pick<LiveRun, "draft">): boolean {
  return Boolean(run.draft?.text.trim());
}

/** Whether a run currently renders a visible draft row in the timeline (`draftMessageOf`). */
export function hasVisibleDraft(run: Pick<LiveRun, "status" | "draft">): boolean {
  const text = run.draft?.text;
  if (!text || !waitsForWords(run) || !text.trim()) return false;
  return Boolean(shownWhileWriting(text).trim());
}

/**
 * Whether `work` changed structurally (a tool call added/ended/failed/held, a steer read, or a call's output
 * transitioned between empty and non-empty — which affects `toolItemsLive` folding). Appending more output
 * chunks to an already-non-empty call is streaming-only.
 */
export function workChangedStructurally(
  a: readonly LiveWork[] | undefined,
  b: readonly LiveWork[] | undefined,
): boolean {
  if (a === b) return false;
  if (!a || !b || a.length !== b.length) return true;
  for (let i = 0; i < a.length; i++) {
    const wa = a[i] as LiveWork;
    const wb = b[i] as LiveWork;
    if (wa === wb) continue;
    if (wa.kind !== wb.kind) return true;
    if (wa.kind === "steer") {
      const sb = wb as LiveSteerWork;
      for (let j = 0; j < STRUCTURAL_STEER_WORK_KEYS.length; j++) {
        const k = STRUCTURAL_STEER_WORK_KEYS[j] as keyof LiveSteerWork;
        if (wa[k] !== sb[k]) return true;
      }
      continue;
    }
    if (wa.kind === "call") {
      const cb = wb as LiveCallWork;
      for (let j = 0; j < STRUCTURAL_CALL_WORK_KEYS.length; j++) {
        const k = STRUCTURAL_CALL_WORK_KEYS[j] as keyof LiveCallWork;
        if (wa[k] !== cb[k]) return true;
      }
      if (wa.output.length > 0 !== cb.output.length > 0) return true;
      continue;
    }
    // Compile-time guard if a new `LiveWork` variant is added; safe structural fallback at runtime.
    const _exhaustive: never = wa;
    void _exhaustive;
    return true;
  }
  return false;
}

/**
 * Whether a run changed in any structural field read by `ChatScreen` (everything except streaming text deltas,
 * reasoning deltas, tool output appends, answer cards updates, and `lastEventAt` heartbeats).
 */
export function runChangedStructurally(a: LiveRun, b: LiveRun): boolean {
  if (a === b) return false;
  for (let i = 0; i < STRUCTURAL_RUN_KEYS.length; i++) {
    const k = STRUCTURAL_RUN_KEYS[i] as keyof LiveRun;
    if (a[k] !== b[k]) return true;
  }
  if (a.draft !== b.draft && (hasDraftText(a) !== hasDraftText(b) || hasVisibleDraft(a) !== hasVisibleDraft(b))) {
    return true;
  }
  return workChangedStructurally(a.work, b.work);
}

/** Whether a run changed in any field rendered by a per-run live subscriber (`DraftRow`, calm `WorkingLine`, `StepsSheet`). */
export function runChangedVisibly(a: LiveRun, b: LiveRun): boolean {
  if (a === b) return false;
  for (let i = 0; i < VISIBLE_STREAM_RUN_KEYS.length; i++) {
    const k = VISIBLE_STREAM_RUN_KEYS[i] as keyof LiveRun;
    if (a[k] !== b[k]) return true;
  }
  return runChangedStructurally(a, b);
}

export interface LiveRunReader {
  getRun: (runId: string) => LiveRun | undefined;
  subscribeRun: (runId: string, listener: () => void) => () => void;
}

export interface LiveStoreOptions {
  /** Batch streaming-only per-run notifications to one per frame (defaults to true outside React `act()`). */
  batchFrames?: boolean;
  /** Custom frame scheduler (for tests). Defaults to `requestAnimationFrame` or 16 ms `setTimeout`. */
  scheduleFrame?: (cb: () => void) => unknown;
  /** Custom frame cancellation (for tests). */
  cancelFrame?: (handle: unknown) => void;
}

const defaultBatchFrames = () => !(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;

const hasRaf = () => typeof requestAnimationFrame === "function" && typeof cancelAnimationFrame === "function";

const defaultScheduleFrame = (cb: () => void): unknown => (hasRaf() ? requestAnimationFrame(cb) : setTimeout(cb, 16));

const defaultCancelFrame = (handle: unknown): void => {
  if (hasRaf()) cancelAnimationFrame(handle as number);
  else clearTimeout(handle as ReturnType<typeof setTimeout>);
};

const noopUnsub = () => {};

type StoreAction = { type: string; event?: { type: string } };

/**
 * External store wrapping a channel live reducer (`{ streams, ...otherSlices }`).
 *
 * - `get()` / `getRun(runId)` always return the latest live state immediately.
 * - `getStructural()` / `subscribeStructural` only advance when a non-`streams` slice changes OR when `streams`
 *   changes structurally (keeping `structural.streams` pinned to the last structural `StreamsState` reference so
 *   unrelated slice updates like `typing` never invalidate `runs`-derived memos while streaming).
 * - `subscribeRun(runId, listener)` only notifies listeners of that specific `runId`, coalescing rapid streaming
 *   deltas to at most one notification per animation frame and flushing synchronously on structural transitions.
 */
export function createLiveChannelStore<S extends { streams: StreamsState }, A extends StoreAction>(
  initial: S,
  reduce: (state: S, action: A) => S,
  options: LiveStoreOptions = {},
) {
  const schedule = options.scheduleFrame ?? defaultScheduleFrame;
  const cancel = options.cancelFrame ?? defaultCancelFrame;
  const shouldBatch = () => options.batchFrames ?? defaultBatchFrames();

  let state = initial;
  let structuralStreams = initial.streams;
  let structural = initial;
  let disposed = false;

  const structuralListeners = new Set<() => void>();
  const runListeners = new Map<string, Set<() => void>>();
  const pendingRuns = new Set<string>();
  let hasScheduledFrame = false;
  let frameHandle: unknown;
  let frameToken = 0;

  const cancelFrame = () => {
    frameToken++;
    if (hasScheduledFrame) {
      const handle = frameHandle;
      hasScheduledFrame = false;
      frameHandle = undefined;
      cancel(handle);
    }
  };

  const notifyRuns = () => {
    if (disposed || pendingRuns.size === 0) return;
    const ids = [...pendingRuns];
    pendingRuns.clear();
    for (const runId of ids) {
      if (disposed) return;
      const set = runListeners.get(runId);
      if (set) {
        for (const listener of [...set]) {
          if (disposed) return;
          listener();
        }
      }
    }
  };

  const notifyStructural = () => {
    if (disposed) return;
    for (const listener of [...structuralListeners]) {
      if (disposed) return;
      listener();
    }
  };

  const flush = () => {
    if (disposed) return;
    cancelFrame();
    notifyRuns();
  };

  const dispatch = (action: A) => {
    if (disposed) return;
    const prev = state;
    const next = reduce(prev, action);
    if (next === prev) return;
    state = next;

    // Check non-`streams` slices by reference (including removed optional slices).
    let otherSliceChanged = false;
    for (const key in next) {
      if (key !== "streams" && next[key] !== prev[key]) {
        otherSliceChanged = true;
        break;
      }
    }
    if (!otherSliceChanged) {
      for (const key in prev) {
        if (key !== "streams" && !(key in next)) {
          otherSliceChanged = true;
          break;
        }
      }
    }

    let streamsStructural = false;
    if (next.streams !== prev.streams) {
      const prevRuns = prev.streams.runs;
      const nextRuns = next.streams.runs;
      const structRuns = structuralStreams.runs;
      for (let i = 0; i < STRUCTURAL_STREAMS_KEYS.length; i++) {
        const k = STRUCTURAL_STREAMS_KEYS[i] as Exclude<keyof StreamsState, "runs">;
        if (next.streams[k] !== structuralStreams[k]) {
          streamsStructural = true;
          break;
        }
      }
      for (const id in nextRuns) {
        const nr = nextRuns[id] as LiveRun;
        const pr = prevRuns[id];
        if (nr !== pr) {
          if (runListeners.has(id) && (!pr || runChangedVisibly(pr, nr))) pendingRuns.add(id);
          const sr = structRuns[id];
          if (!sr || runChangedStructurally(sr, nr)) streamsStructural = true;
        }
      }
      for (const id in prevRuns) {
        if (!(id in nextRuns)) {
          if (runListeners.has(id)) pendingRuns.add(id);
          if (id in structRuns) streamsStructural = true;
        }
      }
      // Also catch runs present in `structuralStreams` that disappeared earlier or via reconcile.
      if (!streamsStructural) {
        for (const id in structRuns) {
          if (!(id in nextRuns)) {
            if (runListeners.has(id)) pendingRuns.add(id);
            streamsStructural = true;
          }
        }
      }
    }

    if (streamsStructural || otherSliceChanged) {
      if (streamsStructural) structuralStreams = next.streams;
      structural = streamsStructural ? next : { ...next, streams: structuralStreams };
      // Structural changes flush immediately alongside any queued per-run updates so UI stays atomic.
      cancelFrame();
      notifyStructural();
      notifyRuns();
      return;
    }

    if (pendingRuns.size === 0) return;

    const streaming = action.type === "event" && action.event !== undefined && isStreamingEvent(action.event);
    if (streaming && shouldBatch()) {
      if (!hasScheduledFrame) {
        const token = ++frameToken;
        hasScheduledFrame = true;
        let ranSync = false;
        const handle = schedule(() => {
          ranSync = true;
          if (frameToken !== token || disposed) return;
          hasScheduledFrame = false;
          frameHandle = undefined;
          notifyRuns();
        });
        if (!ranSync && frameToken === token && hasScheduledFrame) {
          frameHandle = handle;
        }
      }
      return;
    }

    flush();
  };

  const reset = (nextInitial: S = initial) => {
    if (disposed) return;
    cancelFrame();
    pendingRuns.clear();
    const prevRuns = state.streams.runs;
    state = nextInitial;
    structuralStreams = nextInitial.streams;
    structural = nextInitial;
    for (const id of runListeners.keys()) {
      if (id in prevRuns || id in nextInitial.streams.runs) pendingRuns.add(id);
    }
    notifyStructural();
    notifyRuns();
  };

  const getRun = (runId: string): LiveRun | undefined => state.streams.runs[runId];

  const subscribeRun = (runId: string, listener: () => void): (() => void) => {
    if (disposed) return noopUnsub;
    let set = runListeners.get(runId);
    if (!set) {
      set = new Set();
      runListeners.set(runId, set);
    }
    set.add(listener);
    return () => {
      const cur = runListeners.get(runId);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) {
        runListeners.delete(runId);
        pendingRuns.delete(runId);
        if (pendingRuns.size === 0) cancelFrame();
      }
    };
  };

  const subscribeStructural = (listener: () => void): (() => void) => {
    if (disposed) return noopUnsub;
    structuralListeners.add(listener);
    return () => {
      structuralListeners.delete(listener);
    };
  };

  const cancelPending = () => {
    cancelFrame();
    pendingRuns.clear();
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    cancelPending();
    structuralListeners.clear();
    runListeners.clear();
  };

  const reader: LiveRunReader = { getRun, subscribeRun };

  return {
    get: () => state,
    getStructural: () => structural,
    getRun,
    reader,
    dispatch,
    flush,
    reset,
    cancelPending,
    dispose,
    subscribeStructural,
    subscribeRun,
  };
}

export type LiveChannelStore<S extends { streams: StreamsState }, A extends StoreAction> = ReturnType<
  typeof createLiveChannelStore<S, A>
>;
