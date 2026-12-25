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
 */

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
    if (wa.kind === "steer" && wb.kind === "steer") {
      if (wa.messageId !== wb.messageId || wa.now !== wb.now) return true;
      continue;
    }
    if (wa.kind === "call" && wb.kind === "call") {
      if (
        wa.id !== wb.id ||
        wa.tool !== wb.tool ||
        wa.connector !== wb.connector ||
        wa.service !== wb.service ||
        wa.serviceIcon !== wb.serviceIcon ||
        wa.detail !== wb.detail ||
        wa.code !== wb.code ||
        wa.running !== wb.running ||
        wa.since !== wb.since ||
        wa.ms !== wb.ms ||
        wa.failed !== wb.failed ||
        wa.result !== wb.result ||
        wa.outcome !== wb.outcome ||
        wa.slip !== wb.slip ||
        wa.held !== wb.held ||
        wa.command !== wb.command ||
        wa.why !== wb.why ||
        wa.refusal !== wb.refusal ||
        wa.requestId !== wb.requestId ||
        wa.autoApproved !== wb.autoApproved ||
        wa.output.length > 0 !== wb.output.length > 0
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Whether a run changed in any structural field read by `ChatScreen` (everything except streaming text deltas,
 * reasoning deltas, tool output appends, answer cards updates, and `lastEventAt` heartbeats).
 */
export function runChangedStructurally(a: LiveRun, b: LiveRun): boolean {
  return (
    a.runId !== b.runId ||
    a.agentId !== b.agentId ||
    a.channelId !== b.channelId ||
    a.threadId !== b.threadId ||
    a.replyInThread !== b.replyInThread ||
    a.status !== b.status ||
    a.since !== b.since ||
    a.startedAt !== b.startedAt ||
    a.workingSince !== b.workingSince ||
    a.triggerMessageId !== b.triggerMessageId ||
    a.error !== b.error ||
    a.errorCode !== b.errorCode ||
    a.errorParams !== b.errorParams ||
    a.provisional !== b.provisional ||
    a.tool !== b.tool ||
    a.connector !== b.connector ||
    a.service !== b.service ||
    a.serviceIcon !== b.serviceIcon ||
    a.toolDetail !== b.toolDetail ||
    a.step !== b.step ||
    a.stopping !== b.stopping ||
    a.browserWait !== b.browserWait ||
    a.retry !== b.retry ||
    a.canceledBy !== b.canceledBy ||
    a.code !== b.code ||
    a.plan !== b.plan ||
    a.steerNow !== b.steerNow ||
    a.mediaAsked !== b.mediaAsked ||
    hasDraftText(a) !== hasDraftText(b) ||
    hasVisibleDraft(a) !== hasVisibleDraft(b) ||
    workChangedStructurally(a.work, b.work)
  );
}

/** Whether a run changed in any field rendered by a per-run live subscriber (`DraftRow`, calm `WorkingLine`, `StepsSheet`). */
function runChangedVisibly(a: LiveRun, b: LiveRun): boolean {
  return (
    a.draft !== b.draft ||
    a.reasoning !== b.reasoning ||
    a.output !== b.output ||
    a.cards !== b.cards ||
    a.work !== b.work ||
    runChangedStructurally(a, b)
  );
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

const defaultScheduleFrame = (cb: () => void): unknown =>
  typeof requestAnimationFrame === "function" ? requestAnimationFrame(cb) : setTimeout(cb, 16);

const defaultCancelFrame = (handle: unknown): void => {
  if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(handle as number);
  else clearTimeout(handle as ReturnType<typeof setTimeout>);
};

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

  const structuralListeners = new Set<() => void>();
  const runListeners = new Map<string, Set<() => void>>();
  const pendingRuns = new Set<string>();
  let frameHandle: unknown = null;

  const cancelFrame = () => {
    if (frameHandle !== null) {
      cancel(frameHandle);
      frameHandle = null;
    }
  };

  const notifyRuns = () => {
    if (pendingRuns.size === 0) return;
    const ids = [...pendingRuns];
    pendingRuns.clear();
    for (const runId of ids) {
      const set = runListeners.get(runId);
      if (set) for (const listener of [...set]) listener();
    }
  };

  const notifyStructural = () => {
    for (const listener of [...structuralListeners]) listener();
  };

  const flush = () => {
    cancelFrame();
    notifyRuns();
  };

  const dispatch = (action: A) => {
    const prev = state;
    const next = reduce(prev, action);
    if (next === prev) return;
    state = next;

    // Check non-`streams` slices by reference.
    let otherSliceChanged = false;
    for (const key in next) {
      if (key !== "streams" && next[key] !== prev[key]) {
        otherSliceChanged = true;
        break;
      }
    }

    let streamsStructural = false;
    if (next.streams !== prev.streams) {
      const prevRuns = prev.streams.runs;
      const nextRuns = next.streams.runs;
      const structRuns = structuralStreams.runs;
      if (
        next.streams.finished !== structuralStreams.finished ||
        next.streams.landing !== structuralStreams.landing ||
        next.streams.background !== structuralStreams.background
      ) {
        streamsStructural = true;
      }
      for (const id in nextRuns) {
        const nr = nextRuns[id] as LiveRun;
        const pr = prevRuns[id];
        if (nr !== pr) {
          if (!pr || runChangedVisibly(pr, nr)) pendingRuns.add(id);
          const sr = structRuns[id];
          if (!sr || runChangedStructurally(sr, nr)) streamsStructural = true;
        }
      }
      for (const id in prevRuns) {
        if (!(id in nextRuns)) {
          pendingRuns.add(id);
          if (id in structRuns) streamsStructural = true;
        }
      }
      // Also catch runs present in `structuralStreams` that disappeared earlier or via reconcile.
      if (!streamsStructural) {
        for (const id in structRuns) {
          if (!(id in nextRuns)) {
            pendingRuns.add(id);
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
      if (frameHandle === null) {
        frameHandle = schedule(() => {
          frameHandle = null;
          notifyRuns();
        });
      }
      return;
    }

    flush();
  };

  const reset = (nextInitial: S = initial) => {
    cancelFrame();
    const prevRuns = state.streams.runs;
    state = nextInitial;
    structuralStreams = nextInitial.streams;
    structural = nextInitial;
    for (const id in prevRuns) pendingRuns.add(id);
    for (const id in nextInitial.streams.runs) pendingRuns.add(id);
    notifyStructural();
    notifyRuns();
  };

  const getRun = (runId: string): LiveRun | undefined => state.streams.runs[runId];

  const subscribeRun = (runId: string, listener: () => void): (() => void) => {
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
      if (cur.size === 0) runListeners.delete(runId);
    };
  };

  const subscribeStructural = (listener: () => void): (() => void) => {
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
