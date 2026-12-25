import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ActiveRun,
  applyChannelEvent,
  applyConsultEvent,
  applyConversationEvent,
  applyLiveEvent,
  applyMembershipEvent,
  applyReceiptEvent,
  applyTypingEvent,
  type ChannelEvent,
  type ConsultsState,
  dismissRun,
  emptyStreams,
  expectReply,
  type LiveRun,
  type LiveWork,
  type Message,
  markStopping,
  type ReceiptsState,
  reconcileRuns,
  type StreamsState,
  type TypingState,
  unmarkStopping,
} from "@dougbot/client";
import { talksToAgent } from "@dougbot/client/lib/agent-talk";
import { agentsByAnyHandle } from "@dougbot/client/lib/directory";
import { mentionsReader } from "@dougbot/client/lib/everyone";
import {
  answeredNotices,
  isAgentOnlyNotice,
  isAnsweredNotice,
  isTalkerReply,
  settledNotices,
} from "@dougbot/client/lib/notices";
import { replyOf } from "@dougbot/client/lib/reply";
import { isRoutineCall } from "@dougbot/client/lib/routines";
import { QueryClient } from "@tanstack/react-query";
import {
  createLiveChannelStore,
  hasDraftText,
  hasVisibleDraft,
  isPureStreamingEvent,
  LIVE_CALL_WORK_KEYS,
  LIVE_RUN_KEYS,
  LIVE_STEER_WORK_KEYS,
  runChangedStructurally,
  runChangedVisibly,
  STREAMS_STATE_KEYS,
  workChangedStructurally,
} from "../../src/features/chat/live-store";
import {
  BLOCKS_KEPT,
  blocksOf,
  buildRows,
  byTime,
  type ChatRow,
  cardUnderWords,
  endsInText,
  groupsWith,
  mentionTint,
  messageKey,
  messageMentionsReader,
  openPickOf,
  parseBlocks,
  standsAlone,
} from "../../src/features/chat/logic";
import { continuesReply } from "../../src/features/chat/media";
import { message } from "./fixtures";

const src = (rel: string) => readFileSync(join(import.meta.dir, "../../src", rel), "utf8");

interface TestLiveState {
  streams: StreamsState;
  consults: ConsultsState;
  receipts: ReceiptsState;
  typing: TypingState;
}

type TestAction =
  | { type: "event"; event: ChannelEvent; at: number }
  | { type: "reconcile"; channelId: string; active: ActiveRun[]; at: number; askedAt: number }
  | { type: "expect"; channelId: string; threadId: string; messageId: string; agentIds: string[]; at: number }
  | { type: "stopping"; runId: string; byUserId: string }
  | { type: "unstopping"; runId: string }
  | { type: "dismiss"; runId: string };

const INITIAL: TestLiveState = { streams: emptyStreams, consults: {}, receipts: {}, typing: {} };

function testReduce(state: TestLiveState, action: TestAction): TestLiveState {
  switch (action.type) {
    case "event": {
      const { event } = action;
      if (isPureStreamingEvent(event)) {
        const streams = applyChannelEvent(state.streams, event, action.at);
        return streams === state.streams ? state : { ...state, streams };
      }
      const streams = applyChannelEvent(state.streams, event, action.at);
      const consults = applyConsultEvent(state.consults, event, action.at);
      const receipts = applyReceiptEvent(state.receipts, event);
      const typing = applyTypingEvent(state.typing, event, action.at);
      return streams === state.streams &&
        consults === state.consults &&
        receipts === state.receipts &&
        typing === state.typing
        ? state
        : { ...state, streams, consults, receipts, typing };
    }
    case "reconcile":
      return {
        ...state,
        streams: reconcileRuns(state.streams, action.channelId, action.active, action.at, action.askedAt),
      };
    case "expect": {
      let streams = state.streams;
      for (const agentId of action.agentIds) {
        streams = expectReply(
          streams,
          { channelId: action.channelId, threadId: action.threadId, agentId, messageId: action.messageId },
          action.at,
        );
      }
      return { ...state, streams };
    }
    case "stopping":
      return { ...state, streams: markStopping(state.streams, action.runId, action.byUserId) };
    case "unstopping":
      return { ...state, streams: unmarkStopping(state.streams, action.runId) };
    case "dismiss":
      return { ...state, streams: dismissRun(state.streams, action.runId) };
  }
}

function makeFrameScheduler() {
  let nextId = 1;
  const queued = new Map<number, () => void>();
  return {
    queuedCount: () => queued.size,
    scheduleFrame: (cb: () => void) => {
      const id = nextId++;
      queued.set(id, cb);
      return id;
    },
    cancelFrame: (handle: unknown) => {
      queued.delete(handle as number);
    },
    runFrames: () => {
      const batch = [...queued.values()];
      queued.clear();
      for (const cb of batch) cb();
    },
  };
}

describe("structural vs streaming live store separation", () => {
  test("100 agent.delta / agent.draft / agent.reasoning / agent.tool.output tokens produce 0 structural updates while batching per-run subscribers", () => {
    const raf = makeFrameScheduler();
    const store = createLiveChannelStore(INITIAL, testReduce, {
      batchFrames: true,
      scheduleFrame: raf.scheduleFrame,
      cancelFrame: raf.cancelFrame,
    });

    let structuralCalls = 0;
    let run1Calls = 0;
    let otherRunCalls = 0;
    store.subscribeStructural(() => structuralCalls++);
    store.subscribeRun("r1", () => run1Calls++);
    store.subscribeRun("r2", () => otherRunCalls++);

    let t = 1_000;
    // Start run -> structural
    store.dispatch({
      type: "event",
      at: t++,
      event: {
        type: "agent.run",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r1",
        agentId: "a1",
        status: "running",
      },
    });
    expect(structuralCalls).toBe(1);
    expect(store.getStructural().streams.runs.r1?.status).toBe("thinking");

    // 100 reasoning tokens -> 0 structural updates; coalesced into 1 frame notification for r1 only
    const structBeforeReasoning = store.getStructural();
    for (let i = 0; i < 100; i++) {
      store.dispatch({
        type: "event",
        at: t++,
        event: {
          type: "agent.reasoning",
          channelId: "c1",
          threadId: null as unknown as string,
          runId: "r1",
          agentId: "a1",
          text: `step ${i} `,
        } as unknown as ChannelEvent,
      });
    }
    expect(structuralCalls).toBe(1);
    expect(store.getStructural()).toBe(structBeforeReasoning);
    expect(raf.queuedCount()).toBe(1);
    const run1BeforeFrame = run1Calls;
    raf.runFrames();
    expect(run1Calls).toBe(run1BeforeFrame + 1);
    expect(otherRunCalls).toBe(0);
    expect(store.getRun("r1")?.reasoning).toContain("step 99");

    // Start a tool call -> structural (immediate)
    store.dispatch({
      type: "event",
      at: t++,
      event: {
        type: "agent.tool",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r1",
        agentId: "a1",
        tool: "run_code",
        toolUseId: "tu1",
      } as unknown as ChannelEvent,
    });
    expect(structuralCalls).toBe(2);

    // First tool output chunk (0 -> >0) is structural once because toolItemsLive checks output.length > 0;
    // the next 99 chunks produce 0 structural updates!
    store.dispatch({
      type: "event",
      at: t++,
      event: {
        type: "agent.tool.output",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r1",
        agentId: "a1",
        toolUseId: "tu1",
        stream: "stdout",
        text: "line 0\n",
      } as unknown as ChannelEvent,
    });
    expect(structuralCalls).toBe(3);
    const structAfterFirstOut = store.getStructural();
    const run1BeforeOut = run1Calls;
    for (let i = 1; i < 100; i++) {
      store.dispatch({
        type: "event",
        at: t++,
        event: {
          type: "agent.tool.output",
          channelId: "c1",
          threadId: null as unknown as string,
          runId: "r1",
          agentId: "a1",
          toolUseId: "tu1",
          stream: "stdout",
          text: `line ${i}\n`,
        } as unknown as ChannelEvent,
      });
    }
    expect(structuralCalls).toBe(3);
    expect(store.getStructural()).toBe(structAfterFirstOut);
    raf.runFrames();
    expect(run1Calls).toBe(run1BeforeOut + 1);
    expect(store.getRun("r1")?.output?.[0]?.text).toContain("line 99");

    // Tool end -> structural (immediate)
    store.dispatch({
      type: "event",
      at: t++,
      event: {
        type: "agent.tool",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r1",
        agentId: "a1",
        tool: null,
        toolUseId: "tu1",
      } as unknown as ChannelEvent,
    });
    expect(structuralCalls).toBe(4);

    // First agent.delta transitions status thinking -> running (structural once), next 100 deltas: 0 structural & 0 RAF!
    store.dispatch({
      type: "event",
      at: t++,
      event: {
        type: "agent.delta",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r1",
        agentId: "a1",
        delta: "a",
      },
    });
    expect(structuralCalls).toBe(5);
    const structAfterDelta = store.getStructural();
    const run1AfterDelta = run1Calls;
    for (let i = 0; i < 100; i++) {
      store.dispatch({
        type: "event",
        at: t++,
        event: {
          type: "agent.delta",
          channelId: "c1",
          threadId: null as unknown as string,
          runId: "r1",
          agentId: "a1",
          delta: "x",
        },
      });
    }
    expect(structuralCalls).toBe(5);
    expect(store.getStructural()).toBe(structAfterDelta);
    expect(raf.queuedCount()).toBe(0);
    expect(run1Calls).toBe(run1AfterDelta);
    expect(store.getRun("r1")?.lastEventAt).toBe(t - 1);

    // First visible agent.draft flips hasDraftText & hasVisibleDraft -> structural once
    let offset = 0;
    const firstChunk = "Ola ";
    store.dispatch({
      type: "event",
      at: t++,
      event: {
        type: "agent.draft",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r1",
        agentId: "a1",
        key: "k1",
        at: offset,
        text: firstChunk,
      },
    });
    offset += firstChunk.length;
    expect(structuralCalls).toBe(6);
    const structRun = store.getStructural().streams.runs.r1;
    expect(structRun ? hasVisibleDraft(structRun) : false).toBe(true);

    // Next 100 draft tokens -> 0 structural updates, 1 batched frame update for r1
    const structAfterFirstDraft = store.getStructural();
    const run1BeforeDraftBurst = run1Calls;
    for (let i = 0; i < 100; i++) {
      const piece = `tok${i} `;
      store.dispatch({
        type: "event",
        at: t++,
        event: {
          type: "agent.draft",
          channelId: "c1",
          threadId: null as unknown as string,
          runId: "r1",
          agentId: "a1",
          key: "k1",
          at: offset,
          text: piece,
        },
      });
      offset += piece.length;
    }
    expect(structuralCalls).toBe(6);
    expect(store.getStructural()).toBe(structAfterFirstDraft);
    expect(raf.queuedCount()).toBe(1);
    raf.runFrames();
    expect(run1Calls).toBe(run1BeforeDraftBurst + 1);
    expect(otherRunCalls).toBe(0);
    expect(store.getRun("r1")?.draft?.text).toContain("tok99");

    // Unrelated slice change (user.typing) while streaming updates structural.typing WITHOUT changing structural.streams!
    const streamsRefBeforeTyping = store.getStructural().streams;
    store.dispatch({
      type: "event",
      at: t++,
      event: { type: "user.typing", channelId: "c1", threadId: null, userId: "u2", kind: "typing" },
    });
    expect(structuralCalls).toBe(7);
    expect(store.getStructural().streams).toBe(streamsRefBeforeTyping);

    // Finish run -> structural updates immediately and removes run cleanly
    store.dispatch({
      type: "event",
      at: t++,
      event: {
        type: "run.finished",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r1",
        agentId: "a1",
        status: "done",
      },
    });
    expect(structuralCalls).toBe(8);
    expect(store.getStructural().streams.runs.r1).toBeUndefined();
    expect(store.getRun("r1")).toBeUndefined();
  });

  test("structural lifecycle events (plan, stopping, failed, cancel, reconnect reconcile, reset) flush immediately and clear stale streaming buffers", () => {
    const raf = makeFrameScheduler();
    const store = createLiveChannelStore(INITIAL, testReduce, {
      batchFrames: true,
      scheduleFrame: raf.scheduleFrame,
      cancelFrame: raf.cancelFrame,
    });
    let structuralCalls = 0;
    let runCalls = 0;
    store.subscribeStructural(() => structuralCalls++);
    store.subscribeRun("r1", () => runCalls++);

    store.dispatch({ type: "expect", channelId: "c1", threadId: "m1", messageId: "m1", agentIds: ["a1"], at: 100 });
    expect(structuralCalls).toBe(1);

    // Half-typed directive only flips hasDraftText (for makingMedia), not hasVisibleDraft yet
    store.dispatch({
      type: "event",
      at: 200,
      event: {
        type: "agent.draft",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r1",
        agentId: "a1",
        key: "k1",
        at: 0,
        text: "::car",
      },
    });
    expect(structuralCalls).toBe(2);
    const halfRun = store.getRun("r1");
    expect(halfRun ? hasDraftText(halfRun) : false).toBe(true);
    expect(halfRun ? hasVisibleDraft(halfRun) : true).toBe(false);

    // Visible text flips hasVisibleDraft -> structural
    store.dispatch({
      type: "event",
      at: 201,
      event: {
        type: "agent.draft",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r1",
        agentId: "a1",
        key: "k1",
        at: 0,
        text: "Pronto!",
      },
    });
    expect(structuralCalls).toBe(3);
    const visRun = store.getRun("r1");
    expect(visRun ? hasVisibleDraft(visRun) : false).toBe(true);

    // Queue a streaming delta (not flushed yet) then fire stopping -> cancels RAF and flushes immediately
    store.dispatch({
      type: "event",
      at: 202,
      event: {
        type: "agent.draft",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r1",
        agentId: "a1",
        key: "k1",
        at: 7,
        text: " mais texto",
      },
    });
    expect(raf.queuedCount()).toBe(1);
    store.dispatch({ type: "stopping", runId: "r1", byUserId: "u1" });
    expect(raf.queuedCount()).toBe(0);
    expect(structuralCalls).toBe(4);
    expect(store.getStructural().streams.runs.r1?.stopping).toBe(true);

    store.dispatch({ type: "unstopping", runId: "r1" });
    expect(structuralCalls).toBe(5);
    expect(store.getStructural().streams.runs.r1?.stopping).toBe(false);

    // Plan update -> structural
    store.dispatch({
      type: "event",
      at: 210,
      event: {
        type: "agent.plan",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r1",
        agentId: "a1",
        plan: [{ text: "Step 1", state: "now" }],
      } as unknown as ChannelEvent,
    });
    expect(structuralCalls).toBe(6);

    // Reconnect mid-stream: server reports empty active runs -> stale streaming run is dropped immediately
    store.dispatch({ type: "reconcile", channelId: "c1", active: [], at: 500, askedAt: 400 });
    expect(structuralCalls).toBe(7);
    expect(store.getRun("r1")).toBeUndefined();
    expect(store.getStructural().streams.runs.r1).toBeUndefined();

    // Start another run (`r2`), queue streaming frame, then reset (channel switch) -> cancels pending frame and clears state
    let r2Calls = 0;
    store.subscribeRun("r2", () => r2Calls++);
    store.dispatch({
      type: "event",
      at: 600,
      event: {
        type: "agent.draft",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r2",
        agentId: "a1",
        key: "k2",
        at: 0,
        text: "Novo",
      },
    });
    store.dispatch({
      type: "event",
      at: 601,
      event: {
        type: "agent.draft",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r2",
        agentId: "a1",
        key: "k2",
        at: 4,
        text: " texto",
      },
    });
    expect(raf.queuedCount()).toBe(1);
    const r2CallsBeforeReset = r2Calls;
    store.reset();
    expect(raf.queuedCount()).toBe(0);
    expect(store.getRun("r2")).toBeUndefined();
    expect(store.getStructural().streams.runs).toEqual({});
    expect(r2Calls).toBe(r2CallsBeforeReset + 1);
    // Running frames after reset fires nothing
    raf.runFrames();
    expect(r2Calls).toBe(r2CallsBeforeReset + 1);
    expect(runCalls).toBeGreaterThan(0);
  });

  test("runChangedStructurally & workChangedStructurally accurately distinguish structural vs streaming fields", () => {
    const call = {
      kind: "call" as const,
      id: "c1",
      tool: "run_code",
      connector: null,
      detail: null,
      code: null,
      output: [{ stream: "stdout" as const, text: "a" }],
      running: true,
    };
    const base = {
      runId: "r1",
      agentId: "a1",
      channelId: "c1",
      threadId: "t1",
      status: "running" as const,
      draft: { key: "k1", text: "Hello" },
      reasoning: "thinking...",
      work: [call],
    };
    // Streaming-only changes
    expect(runChangedStructurally(base, { ...base, lastEventAt: 9999 })).toBe(false);
    expect(runChangedStructurally(base, { ...base, draft: { key: "k1", text: "Hello world!" } })).toBe(false);
    expect(runChangedStructurally(base, { ...base, reasoning: "more thoughts..." })).toBe(false);
    expect(
      runChangedStructurally(base, {
        ...base,
        work: [{ ...call, output: [{ stream: "stdout", text: "abcdef" }] }],
      }),
    ).toBe(false);
    // Structural changes
    expect(runChangedStructurally(base, { ...base, status: "failed" })).toBe(true);
    expect(runChangedStructurally(base, { ...base, draft: { key: "k1", text: "" } })).toBe(true);
    expect(runChangedStructurally(base, { ...base, mediaAsked: "image" })).toBe(true);
    expect(workChangedStructurally(base.work, [{ ...call, running: false }])).toBe(true);
    expect(
      workChangedStructurally([{ ...call, output: [] }], [{ ...call, output: [{ stream: "stdout", text: "first" }] }]),
    ).toBe(true);
  });

  test("exhaustive key classifications: every structural key flips structural predicates, stream keys flip only visible, silent keys flip neither", () => {
    const call: Extract<LiveWork, { kind: "call" }> = {
      kind: "call",
      id: "c1",
      tool: "run_code",
      connector: "GitHub",
      service: "github",
      serviceIcon: "https://example.com/icon.png",
      detail: "PR #1",
      code: { language: "ts", source: "1+1" },
      output: [{ stream: "stdout", text: "ok" }],
      running: true,
      since: 100,
      ms: 20,
      failed: false,
      result: "done",
      outcome: { kind: "card_moved", count: 1 } as unknown as NonNullable<
        Extract<LiveWork, { kind: "call" }>["outcome"]
      >,
      slip: false,
      held: false,
      command: "echo hi",
      why: "policy",
      refusal: "denied",
      requestId: "req1",
      autoApproved: { by: "u1", reads: true },
    };
    const steer: Extract<LiveWork, { kind: "steer" }> = {
      kind: "steer",
      messageId: "m1",
      now: false,
    };
    const baseRun: LiveRun = {
      runId: "r1",
      agentId: "a1",
      channelId: "ch1",
      threadId: "t1",
      replyInThread: true,
      status: "running",
      since: 10,
      startedAt: 20,
      workingSince: 30,
      triggerMessageId: "tm1",
      lastEventAt: 40,
      error: "e1",
      errorCode: "ec1",
      errorParams: { a: "1" },
      provisional: false,
      tool: "run_code",
      connector: "GitHub",
      service: "github",
      serviceIcon: "https://example.com/i.png",
      toolDetail: "detail",
      step: { said: "working" },
      stopping: false,
      browserWait: null,
      retry: { attempt: 1, max: 3, at: 500 } as unknown as LiveRun["retry"],
      canceledBy: null,
      code: { language: "ts", source: "x" },
      work: [call, steer],
      output: [{ stream: "stdout", text: "hi" }],
      plan: [{ text: "step 1", state: "now" }],
      steerNow: ["m2"],
      draft: { key: "k1", text: "Hello" },
      cards: {},
      reasoning: "thinking",
      mediaAsked: "image",
    };

    // Every classified LiveRun key matches its exact contract at runtime
    const runMutations: Record<keyof LiveRun, LiveRun> = {
      runId: { ...baseRun, runId: "r2" },
      agentId: { ...baseRun, agentId: "a2" },
      channelId: { ...baseRun, channelId: "ch2" },
      threadId: { ...baseRun, threadId: "t2" },
      replyInThread: { ...baseRun, replyInThread: false },
      status: { ...baseRun, status: "thinking" },
      since: { ...baseRun, since: 11 },
      startedAt: { ...baseRun, startedAt: 21 },
      workingSince: { ...baseRun, workingSince: 31 },
      triggerMessageId: { ...baseRun, triggerMessageId: "tm2" },
      lastEventAt: { ...baseRun, lastEventAt: 999 },
      error: { ...baseRun, error: "e2" },
      errorCode: { ...baseRun, errorCode: "ec2" },
      errorParams: { ...baseRun, errorParams: { a: "2" } },
      provisional: { ...baseRun, provisional: true },
      tool: { ...baseRun, tool: "read_file" },
      connector: { ...baseRun, connector: "Drive" },
      service: { ...baseRun, service: "drive" },
      serviceIcon: { ...baseRun, serviceIcon: "https://example.com/other.png" },
      toolDetail: { ...baseRun, toolDetail: "other" },
      step: { ...baseRun, step: { said: "next" } },
      stopping: { ...baseRun, stopping: true },
      browserWait: { ...baseRun, browserWait: { since: 1 } as unknown as LiveRun["browserWait"] },
      retry: { ...baseRun, retry: undefined },
      canceledBy: { ...baseRun, canceledBy: "u9" },
      code: { ...baseRun, code: { language: "py", source: "2+2" } },
      work: { ...baseRun, work: [{ ...call, output: [{ stream: "stdout", text: "ok2" }] }, steer] },
      output: { ...baseRun, output: [{ stream: "stdout", text: "hi2" }] },
      plan: { ...baseRun, plan: [{ text: "step 1", state: "done" }] },
      steerNow: { ...baseRun, steerNow: ["m3"] },
      draft: { ...baseRun, draft: { key: "k1", text: "Hello world" } },
      cards: { ...baseRun, cards: { w1: { id: "w1", kind: "page", title: "Doc", url: "https://example.com" } } },
      reasoning: { ...baseRun, reasoning: "thinking more" },
      mediaAsked: { ...baseRun, mediaAsked: "video" },
    };

    for (const [key, kind] of Object.entries(LIVE_RUN_KEYS) as [keyof LiveRun, string][]) {
      const mutated = runMutations[key];
      if (kind === "structural") {
        expect({ key, structural: runChangedStructurally(baseRun, mutated) }).toEqual({ key, structural: true });
        expect({ key, visible: runChangedVisibly(baseRun, mutated) }).toEqual({ key, visible: true });
      } else if (kind === "stream" || kind === "custom") {
        expect({ key, structural: runChangedStructurally(baseRun, mutated) }).toEqual({ key, structural: false });
        expect({ key, visible: runChangedVisibly(baseRun, mutated) }).toEqual({ key, visible: true });
      } else if (kind === "silent") {
        expect({ key, structural: runChangedStructurally(baseRun, mutated) }).toEqual({ key, structural: false });
        expect({ key, visible: runChangedVisibly(baseRun, mutated) }).toEqual({ key, visible: false });
      }
    }

    // Every structural LiveCallWork key flips workChangedStructurally
    const callMutations: Record<Exclude<keyof typeof LIVE_CALL_WORK_KEYS, "kind" | "output">, typeof call> = {
      id: { ...call, id: "c2" },
      tool: { ...call, tool: "write_file" },
      connector: { ...call, connector: "Drive" },
      service: { ...call, service: "drive" },
      serviceIcon: { ...call, serviceIcon: null },
      detail: { ...call, detail: "PR #2" },
      code: { ...call, code: null },
      running: { ...call, running: false },
      since: { ...call, since: 101 },
      ms: { ...call, ms: 21 },
      failed: { ...call, failed: true },
      result: { ...call, result: "changed" },
      outcome: { ...call, outcome: undefined },
      slip: { ...call, slip: true },
      held: { ...call, held: true },
      command: { ...call, command: "ls" },
      why: { ...call, why: "other" },
      refusal: { ...call, refusal: "blocked" },
      requestId: { ...call, requestId: "req2" },
      autoApproved: { ...call, autoApproved: undefined },
    };
    for (const [key, kind] of Object.entries(LIVE_CALL_WORK_KEYS)) {
      if (kind === "structural" && key !== "kind") {
        const mutated = callMutations[key as keyof typeof callMutations];
        expect({ key, changed: workChangedStructurally([call], [mutated]) }).toEqual({ key, changed: true });
      }
    }
    expect(workChangedStructurally([steer], [{ ...steer, messageId: "m2" }])).toBe(true);
    expect(workChangedStructurally([steer], [{ ...steer, now: true }])).toBe(true);
    expect(workChangedStructurally([steer], [call])).toBe(true);
    expect(Object.keys(LIVE_STEER_WORK_KEYS).sort()).toEqual(["kind", "messageId", "now"]);
    expect(Object.keys(STREAMS_STATE_KEYS).sort()).toEqual(["background", "finished", "landing", "runs"]);
    // LiveState in live.ts also declares an exhaustive key map
    expect(src("features/chat/live.ts")).toContain("satisfies Record<keyof LiveState,");
  });

  test("pure streaming events never mutate consults, receipts, typing, live, membership, or conversation caches", () => {
    const qc = new QueryClient();
    const consults: ConsultsState = {
      "r1:a2": {
        runId: "r1",
        agentId: "a1",
        consultedAgentId: "a2",
        channelId: "c1",
        threadId: null,
        status: "back",
        since: 100,
        at: 100,
      },
    };
    const receipts: ReceiptsState = {
      m1: { routed: true, confirmed: true, agents: [["a1", "claimed"]], runs: ["r1"], runOf: { a1: "r1" } },
    };
    const typing: TypingState = { c1: { u2: { until: 999_999, threadId: null, kind: "typing" } } };
    const pureEvents: ChannelEvent[] = [
      {
        type: "agent.draft",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r1",
        agentId: "a1",
        key: "k1",
        at: 0,
        text: "hello",
      },
      {
        type: "agent.reasoning",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r1",
        agentId: "a1",
        text: "pondering...",
      } as unknown as ChannelEvent,
      {
        type: "agent.tool.output",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r1",
        agentId: "a1",
        toolUseId: "tu1",
        stream: "stdout",
        text: "out\n",
      } as unknown as ChannelEvent,
    ];
    for (const event of pureEvents) {
      expect(isPureStreamingEvent(event)).toBe(true);
      expect(applyConsultEvent(consults, event, 500)).toBe(consults);
      expect(applyReceiptEvent(receipts, event)).toBe(receipts);
      expect(applyTypingEvent(typing, event, 500)).toBe(typing);
      expect(applyLiveEvent(qc, "org1", event)).toBe(false);
      expect(applyMembershipEvent(qc, "org1", event)).toBe(false);
      expect(applyConversationEvent(qc, "org1", event)).toBe(false);
    }
    // Contrast: agent.delta IS handled by applyConsultEvent (clears "back" status), so it must NOT be pure-streaming
    const deltaEvent: ChannelEvent = {
      type: "agent.delta",
      channelId: "c1",
      threadId: null as unknown as string,
      runId: "r1",
      agentId: "a1",
      delta: "hi",
    };
    expect(isPureStreamingEvent(deltaEvent)).toBe(false);
    expect(applyConsultEvent(consults, deltaEvent, 500)).not.toBe(consults);
  });

  test("useSyncExternalStore snapshot referential stability, lifecycle transitions, and leak-free unmount/dispose cleanup", () => {
    const raf = makeFrameScheduler();
    const store = createLiveChannelStore(INITIAL, testReduce, {
      batchFrames: true,
      scheduleFrame: raf.scheduleFrame,
      cancelFrame: raf.cancelFrame,
    });

    // Repeated getSnapshot calls return Object.is-identical references
    expect(Object.is(store.getStructural(), store.getStructural())).toBe(true);
    expect(Object.is(store.getRun("r1"), store.getRun("r1"))).toBe(true);

    let structuralCalls = 0;
    store.subscribeStructural(() => structuralCalls++);

    // 1. Streaming events with ZERO per-run listeners schedule 0 RAF frames
    store.dispatch({
      type: "event",
      at: 100,
      event: {
        type: "agent.run",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r1",
        agentId: "a1",
        status: "running",
      },
    });
    expect(structuralCalls).toBe(1);
    const snapAfterStart = store.getStructural();
    expect(Object.is(store.getStructural(), snapAfterStart)).toBe(true);

    for (let i = 0; i < 10; i++) {
      store.dispatch({
        type: "event",
        at: 101 + i,
        event: {
          type: "agent.reasoning",
          channelId: "c1",
          threadId: null as unknown as string,
          runId: "r1",
          agentId: "a1",
          text: `thought ${i} `,
        } as unknown as ChannelEvent,
      });
    }
    expect(structuralCalls).toBe(1);
    expect(Object.is(store.getStructural(), snapAfterStart)).toBe(true);
    expect(raf.queuedCount()).toBe(0);
    expect(store.getRun("r1")?.reasoning).toContain("thought 9");

    // 2. First reasoning reset to empty string + repeated empty string behavior
    let r1Calls = 0;
    const unsubR1 = store.subscribeRun("r1", () => r1Calls++);
    store.dispatch({
      type: "event",
      at: 200,
      event: {
        type: "agent.reasoning",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r1",
        agentId: "a1",
        text: "",
        reset: true,
      } as unknown as ChannelEvent,
    });
    expect(raf.queuedCount()).toBe(1);
    raf.runFrames();
    expect(r1Calls).toBe(1);
    expect(store.getRun("r1")?.reasoning).toBe("");
    // Repeated empty reasoning is a no-op (0 RAF frames)
    store.dispatch({
      type: "event",
      at: 201,
      event: {
        type: "agent.reasoning",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r1",
        agentId: "a1",
        text: "",
      } as unknown as ChannelEvent,
    });
    expect(raf.queuedCount()).toBe(0);

    // 3. agent.draft cards-only update (at: -1) notifies DraftRow without structural re-render; clearing draft is structural
    store.dispatch({
      type: "event",
      at: 210,
      event: {
        type: "agent.draft",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r1",
        agentId: "a1",
        key: "k1",
        at: 0,
        text: "Veja ::card[p1]",
      },
    });
    expect(structuralCalls).toBe(2);
    const snapVisible = store.getStructural();
    const r1BeforeCards = r1Calls;
    store.dispatch({
      type: "event",
      at: 211,
      event: {
        type: "agent.draft",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r1",
        agentId: "a1",
        key: "k1",
        at: -1,
        text: "",
        cards: [{ id: "p1", kind: "place", title: "Café", url: null }],
      } as unknown as ChannelEvent,
    });
    expect(structuralCalls).toBe(2);
    expect(Object.is(store.getStructural(), snapVisible)).toBe(true);
    expect(raf.queuedCount()).toBe(1);
    raf.runFrames();
    expect(r1Calls).toBe(r1BeforeCards + 1);
    expect(store.getRun("r1")?.cards?.p1?.title).toBe("Café");

    // Draft cleared by a new key with empty text -> hasVisibleDraft flips true -> false -> structural!
    store.dispatch({
      type: "event",
      at: 212,
      event: {
        type: "agent.draft",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r1",
        agentId: "a1",
        key: "k2",
        at: 0,
        text: "",
      },
    });
    expect(structuralCalls).toBe(3);
    expect(store.getStructural().streams.runs.r1?.draft?.text).toBe("");

    // 4. Approval / ask / question / failed / canceled lifecycle transitions flush structurally right away
    store.dispatch({
      type: "event",
      at: 220,
      event: {
        type: "question.asked",
        channelId: "c1",
        threadId: "t1",
        question: {
          id: "q1",
          agentId: "a1",
          runId: "r1",
          channelId: "c1",
          threadId: "t1",
          messageId: "m1",
          text: "Confirmar?",
          choices: ["Sim", "Não"],
          status: "open",
          answer: null,
          answeredByUserId: null,
          answeredAt: null,
        },
      } as unknown as ChannelEvent,
    });
    expect(structuralCalls).toBe(4);
    store.dispatch({
      type: "event",
      at: 221,
      event: {
        type: "run.finished",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r1",
        agentId: "a1",
        status: "failed",
        error: "timeout",
      },
    });
    expect(structuralCalls).toBe(5);
    expect(store.getStructural().streams.runs.r1?.status).toBe("failed");

    // 5. Unsubscribing the last per-run listener cancels its pending RAF immediately (no unmount leak!)
    store.dispatch({
      type: "event",
      at: 230,
      event: {
        type: "agent.run",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r2",
        agentId: "a1",
        status: "running",
      },
    });
    let r2Calls = 0;
    const unsubR2 = store.subscribeRun("r2", () => r2Calls++);
    store.dispatch({
      type: "event",
      at: 231,
      event: {
        type: "agent.reasoning",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r2",
        agentId: "a1",
        text: "thinking...",
      } as unknown as ChannelEvent,
    });
    expect(raf.queuedCount()).toBe(1);
    unsubR2();
    expect(raf.queuedCount()).toBe(0);
    raf.runFrames();
    expect(r2Calls).toBe(0);

    // 6. cancelPending() (called on unmount) cancels queued RAF without killing the store (StrictMode-safe)
    const unsubR2Again = store.subscribeRun("r2", () => r2Calls++);
    store.dispatch({
      type: "event",
      at: 232,
      event: {
        type: "agent.reasoning",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r2",
        agentId: "a1",
        text: " more",
      } as unknown as ChannelEvent,
    });
    expect(raf.queuedCount()).toBe(1);
    store.cancelPending();
    expect(raf.queuedCount()).toBe(0);
    raf.runFrames();
    expect(r2Calls).toBe(0);

    // Store still works after cancelPending (simulating React StrictMode remount)
    store.dispatch({
      type: "event",
      at: 233,
      event: {
        type: "run.canceled",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r2",
        agentId: "a1",
      } as unknown as ChannelEvent,
    });
    expect(store.getRun("r2")).toBeUndefined();
    expect(r2Calls).toBe(1);

    // 7. dispose() cancels queued RAF and ignores any subsequent dispatches or notifications
    store.dispatch({
      type: "event",
      at: 240,
      event: {
        type: "agent.run",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r3",
        agentId: "a1",
        status: "running",
      },
    });
    let r3Calls = 0;
    store.subscribeRun("r3", () => r3Calls++);
    store.dispatch({
      type: "event",
      at: 241,
      event: {
        type: "agent.reasoning",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r3",
        agentId: "a1",
        text: "streaming",
      } as unknown as ChannelEvent,
    });
    expect(raf.queuedCount()).toBe(1);
    const structBeforeDispose = structuralCalls;
    store.dispose();
    expect(raf.queuedCount()).toBe(0);
    raf.runFrames();
    store.dispatch({
      type: "event",
      at: 242,
      event: {
        type: "run.finished",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r3",
        agentId: "a1",
        status: "done",
      },
    });
    expect(r3Calls).toBe(0);
    expect(structuralCalls).toBe(structBeforeDispose);
    unsubR1();
    unsubR2Again();
  });

  test("synchronous frame schedulers never leave frame scheduling stuck", () => {
    const store = createLiveChannelStore(INITIAL, testReduce, {
      batchFrames: true,
      scheduleFrame: (cb) => {
        cb();
        return 1;
      },
      cancelFrame: () => {},
    });
    let r1Calls = 0;
    store.subscribeRun("r1", () => r1Calls++);
    store.dispatch({
      type: "event",
      at: 10,
      event: {
        type: "agent.run",
        channelId: "c1",
        threadId: null as unknown as string,
        runId: "r1",
        agentId: "a1",
        status: "running",
      },
    });
    const baseCalls = r1Calls;
    for (let i = 0; i < 3; i++) {
      store.dispatch({
        type: "event",
        at: 11 + i,
        event: {
          type: "agent.reasoning",
          channelId: "c1",
          threadId: null as unknown as string,
          runId: "r1",
          agentId: "a1",
          text: `t${i}`,
        } as unknown as ChannelEvent,
      });
    }
    expect(r1Calls).toBe(baseCalls + 3);
  });
});

describe("blocksOf streaming cache bypass", () => {
  test("450 streaming prefixes with streaming: true do NOT evict cached non-streaming chat messages", () => {
    const tag = `stream-no-evict-${Date.now()}`;
    const history = Array.from(
      { length: 200 },
      (_, i) => `## Msg ${i} (${tag})\n\nTexto **forte** e \`code_${i}\`\n\n- a\n- b`,
    );
    const cachedRefs = history.map((body) => blocksOf(body));
    for (const [i, body] of history.entries()) {
      expect(blocksOf(body)).toBe(cachedRefs[i]);
    }

    // Stream MORE than BLOCKS_KEPT (400) prefixes
    let draft = `Inicio (${tag}): `;
    for (let tok = 0; tok < BLOCKS_KEPT + 50; tok++) {
      draft += `w${tok} `;
      const parsed = blocksOf(draft, { streaming: true });
      expect(parsed).toEqual(parseBlocks(draft));
      // endsInText with streaming: true also bypasses blocksKept and reuses the single-slot streaming parse
      expect(endsInText(draft, { streaming: true })).toBe(true);
    }

    // Every single cached non-streaming message must still be a 100% cache hit
    for (const [i, body] of history.entries()) {
      expect(blocksOf(body)).toBe(cachedRefs[i]);
    }
  });

  test("finalizing a streaming draft cleanly populates blocksKept and lastStreamingBlocks never leaks across messages", () => {
    const tag = `stream-finalize-${Date.now()}`;
    const draftA1 = `## Resumo A (${tag})\n\nTexto inicial`;
    const draftA2 = `${draftA1} completo **final**.`;
    const draftB = `## Resumo B (${tag})\n\nOutro agente escrevendo`;

    // Interleaved streaming from two different messages never returns stale blocks
    const blocksA1 = blocksOf(draftA1, { streaming: true });
    const blocksB = blocksOf(draftB, { streaming: true });
    expect(blocksB).toEqual(parseBlocks(draftB));
    expect(blocksB).not.toBe(blocksA1);

    // Final streaming frame of A
    const blocksA2Streaming = blocksOf(draftA2, { streaming: true });
    expect(blocksA2Streaming).toEqual(parseBlocks(draftA2));
    // Re-reading same streaming body hits single-slot cache
    expect(blocksOf(draftA2, { streaming: true })).toBe(blocksA2Streaming);

    // Draft A finishes and persists as a real message (streaming: false)
    const blocksA2Final = blocksOf(draftA2);
    expect(blocksA2Final).toBe(blocksA2Streaming);
    // Subsequent persisted reads hit blocksKept even after another streaming draft overwrites the streaming slot
    expect(blocksOf(draftB, { streaming: true })).toEqual(parseBlocks(draftB));
    expect(blocksOf(draftA2)).toBe(blocksA2Final);
  });
});

describe("precomputed agentByHandle equivalence", () => {
  const agents = [
    { id: "a1", handle: "Theo", previousHandles: ["Teo", "BotTheo"], appearance: { color: "sky" } },
    { id: "a2", handle: "Ada", previousHandles: ["Claudio"], appearance: { color: "amber" } },
    { id: "a3", handle: "Iris", appearance: { color: "rose" } },
  ];
  const agentByHandle = agentsByAnyHandle(agents);

  test("mentionTint with precomputed Map matches array behavior identically across handles, previousHandles, and themes", () => {
    for (const scheme of ["light", "dark"] as const) {
      for (const handle of ["theo", "THEO", "teo", "botTheo", "ada", "claudio", "iris", "unknown"]) {
        expect(mentionTint(handle, agentByHandle, scheme)).toEqual(mentionTint(handle, agents, scheme));
      }
    }
  });

  test("talksToAgent with precomputed agentByHandle matches rebuilding agentsByAnyHandle", () => {
    const samples = [
      message({ id: "1", author: { type: "agent", id: "a1" }, body: "@ada confere o PR" }),
      message({ id: "2", author: { type: "agent", id: "a1" }, body: "@claudio confere o PR" }),
      message({ id: "3", author: { type: "agent", id: "a1" }, body: "@theo falando comigo mesmo" }),
      message({ id: "4", author: { type: "agent", id: "a1" }, body: "@teo falando comigo mesmo" }),
      message({ id: "5", author: { type: "agent", id: "a1" }, body: "@ninguem oi" }),
      message({ id: "6", author: { type: "person", id: "u1" }, body: "@ada oi" }),
    ];
    for (const m of samples) {
      const withMap = talksToAgent(m, (h) => agentByHandle.get(h)?.id);
      const withRebuild = talksToAgent(m, (h) => agentsByAnyHandle(agents).get(h)?.id);
      expect(withMap).toBe(withRebuild);
    }
  });

  test("MessageSpans, MessageRow, and EventLine read precomputed agentByHandle instead of rebuilding Maps", () => {
    expect(src("features/chat/MessageSpans.tsx")).toContain("mentionTint(handle, agentByHandle, scheme)");
    expect(src("features/chat/MessageSpans.tsx")).not.toContain("[...agentById.values()]");
    expect(src("features/chat/MessageRow.tsx")).toContain("dir.agentByHandle.get(handle)?.id");
    expect(src("features/chat/MessageRow.tsx")).not.toContain("agentsByAnyHandle(");
    expect(src("features/chat/EventLine.tsx")).toContain("dir.agentByHandle.get(handle.toLowerCase())?.name ?? null");
    expect(src("features/chat/EventLine.tsx")).not.toContain("agentsByAnyHandle(");
  });
});

/** Exact reference implementation of `buildRows` before optimization for parity verification. */
function referenceBuildRows(messages: Message[], hidden: (m: Message) => boolean = () => false): ChatRow[] {
  const rows: ChatRow[] = [];
  let lastDay = "";
  let prev: Message | null = null;
  const answered = answeredNotices(messages);
  const settled = settledNotices(messages);
  const refDayKey = (iso: string) => {
    const d = new Date(iso);
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  };
  for (const m of [...messages].sort(byTime)) {
    if (
      hidden(m) ||
      settled.has(m.id) ||
      isRoutineCall(m) ||
      isAnsweredNotice(m, answered) ||
      isAgentOnlyNotice(m.meta)
    )
      continue;
    const day = refDayKey(m.createdAt);
    if (day !== lastDay) {
      rows.push({ kind: "day", key: `day-${day}`, iso: m.createdAt });
      lastDay = day;
      prev = null;
    }
    const grouped =
      !replyOf(m.meta) &&
      (continuesReply(prev, m) ||
        cardUnderWords(prev, m) ||
        (!standsAlone(m) && !(prev && standsAlone(prev)) && !isTalkerReply(m.meta) && groupsWith(prev, m)));
    const last = rows.at(-1);
    const above = grouped && last?.kind === "message" ? last : undefined;
    if (above) above.continued = true;
    rows.push({ kind: "message", key: messageKey(m), message: m, grouped, ...(above && { above: above.message }) });
    prev = m;
  }
  return rows;
}

/** Exact reference implementation of `openPickOf` before optimization for parity verification. */
function referenceOpenPickOf(
  messages: readonly Pick<Message, "id" | "author" | "meta" | "createdAt">[],
): string | null {
  const sorted = [...messages].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (let i = sorted.length - 1; i >= 0; i--) {
    const m = sorted[i];
    if (!m) continue;
    if (m.author.type === "person") return null;
    const meta = m.meta as { artifacts?: unknown; pick?: { artifactId?: unknown } } | null | undefined;
    const files = Array.isArray(meta?.artifacts) ? (meta.artifacts as { id?: unknown }[]) : [];
    const pick = meta?.pick?.artifactId;
    if (m.author.type === "agent" && files.length >= 2 && typeof pick === "string" && files.some((f) => f?.id === pick))
      return m.id;
  }
  return null;
}

describe("buildRows, openPickOf, and messageMentionsReader parity", () => {
  test("buildRows matches reference identically across sorted, unsorted, ties, day boundaries, grouped/standalone, and hidden messages", () => {
    const u1 = { type: "person" as const, id: "u1" };
    const a1 = { type: "agent" as const, id: "a1" };
    const cases: { name: string; list: Message[]; hidden?: (m: Message) => boolean }[] = [
      { name: "empty", list: [] },
      {
        name: "chronological with day boundaries, grouping, approvals, replies, stickers",
        list: [
          message({ id: "m1", author: u1, createdAt: "2026-10-16T23:58:00.000Z" }),
          message({ id: "m2", author: u1, createdAt: "2026-10-17T00:01:00.000Z" }),
          message({ id: "m3", author: u1, createdAt: "2026-10-17T03:01:00.000Z" }),
          message({ id: "m4", author: a1, body: "Posso rodar?", createdAt: "2026-10-17T03:02:00.000Z" }),
          message({
            id: "m5",
            author: a1,
            body: "",
            createdAt: "2026-10-17T03:02:30.000Z",
            meta: { approvalId: "ap1" },
          }),
          message({ id: "m6", author: a1, body: "Depois", createdAt: "2026-10-17T03:03:00.000Z" }),
          message({
            id: "m7",
            author: a1,
            body: "",
            createdAt: "2026-10-17T03:03:10.000Z",
            meta: { mediaAfter: "m6" },
          }),
          message({
            id: "m8",
            author: a1,
            body: "Respondendo",
            createdAt: "2026-10-17T03:03:20.000Z",
            meta: { replyTo: { messageId: "m1", excerpt: "oi", author: u1 } },
          }),
          message({ id: "m9", author: a1, body: "Continuo", createdAt: "2026-10-17T03:04:00.000Z" }),
          message({ id: "m10", author: a1, body: "Tarde", createdAt: "2026-10-17T03:15:00.000Z" }),
          message({
            id: "m11",
            author: a1,
            body: "Falando",
            createdAt: "2026-10-17T03:16:00.000Z",
            meta: { talker: true },
          }),
        ],
      },
      {
        name: "unsorted with tied timestamps and deleted/hidden messages",
        list: [
          message({ id: "b", author: u1, createdAt: "2026-10-17T12:00:00.000Z" }),
          message({ id: "d", author: u1, createdAt: "2026-10-18T12:00:00.000Z", meta: { deleted: true } }),
          message({ id: "a", author: u1, createdAt: "2026-10-17T12:00:00.000Z" }),
          message({ id: "c", author: a1, createdAt: "2026-10-17T12:01:00.000Z" }),
          message({ id: "e", author: u1, createdAt: "2026-10-15T04:30:00.000Z" }),
        ],
        hidden: (m) => m.meta?.deleted === true,
      },
      {
        name: "DST boundary window across months",
        list: [
          message({ id: "dst1", author: u1, createdAt: "2026-03-08T01:30:00.000Z" }),
          message({ id: "dst2", author: u1, createdAt: "2026-03-08T06:30:00.000Z" }),
          message({ id: "dst3", author: u1, createdAt: "2026-03-09T01:30:00.000Z" }),
          message({ id: "dst4", author: u1, createdAt: "2026-11-01T05:30:00.000Z" }),
          message({ id: "dst5", author: u1, createdAt: "2026-11-02T05:30:00.000Z" }),
        ],
      },
    ];

    for (const c of cases) {
      expect(buildRows(c.list, c.hidden)).toEqual(referenceBuildRows(c.list, c.hidden));
    }
  });

  test("buildRows matches new Date(iso) 100% across timezones, non-hour offsets, DST spring-forward/fall-back, midnight transitions, and malformed ISO strings", () => {
    const u1 = { type: "person" as const, id: "u1" };
    const a1 = { type: "agent" as const, id: "a1" };
    const prevTz = process.env.TZ;

    // Sample every 15 minutes across 48 hours around a UTC anchor so every local midnight & DST boundary is hit.
    const sweepAround = (anchorIso: string, prefix: string): Message[] => {
      const start = Date.parse(anchorIso) - 24 * 60 * 60_000;
      const out: Message[] = [];
      for (let i = 0; i <= 192; i++) {
        out.push(
          message({
            id: `${prefix}-${String(i).padStart(3, "0")}`,
            author: i % 3 === 0 ? a1 : u1,
            createdAt: new Date(start + i * 15 * 60_000).toISOString(),
          }),
        );
      }
      return out;
    };

    const tzCases: { tz: string; anchors: string[] }[] = [
      // Negative offset + historical midnight DST transitions (Nov 4, 2018 & Feb 17, 2019)
      {
        tz: "America/Sao_Paulo",
        anchors: ["2018-11-04T03:00:00.000Z", "2019-02-17T02:00:00.000Z", "2026-10-17T03:00:00.000Z"],
      },
      // Standard US DST spring-forward (Mar 8) & fall-back (Nov 1)
      { tz: "America/New_York", anchors: ["2026-03-08T07:00:00.000Z", "2026-11-01T06:00:00.000Z"] },
      // Positive offset + EU DST spring-forward (Mar 29) & fall-back (Oct 25)
      { tz: "Europe/Berlin", anchors: ["2026-03-29T01:00:00.000Z", "2026-10-25T01:00:00.000Z"] },
      // Non-hour offset +12:45 / +13:45 with southern hemisphere DST
      { tz: "Pacific/Chatham", anchors: ["2026-04-04T14:00:00.000Z", "2026-09-26T14:00:00.000Z"] },
      // Non-hour offset +05:30 (no DST)
      { tz: "Asia/Kolkata", anchors: ["2026-06-15T18:30:00.000Z"] },
      // Midnight DST spring-forward (00:00->01:00) & fall-back (01:00->00:00)
      { tz: "America/Havana", anchors: ["2026-03-08T05:00:00.000Z", "2026-11-01T04:30:00.000Z"] },
      // Non-hour offset -03:30/-02:30 AND historical 00:01->23:01 fall-back across midnight (interleaved local days!)
      { tz: "America/St_Johns", anchors: ["2006-10-29T03:00:00.000Z", "2026-03-08T05:30:00.000Z"] },
      // 30-minute DST shift (+10:30 / +11:00)
      { tz: "Australia/Lord_Howe", anchors: ["2026-04-04T15:00:00.000Z", "2026-10-03T15:30:00.000Z"] },
    ];

    try {
      for (const { tz, anchors } of tzCases) {
        process.env.TZ = tz;
        for (const [idx, anchor] of anchors.entries()) {
          const list = sweepAround(anchor, `${tz}-${idx}`);
          expect(buildRows(list)).toEqual(referenceBuildRows(list));
        }
        // Edge-case strings: space-separated 24-char ending in Z, invalid hour, non-existent Feb 30, explicit offsets, year < 100
        const tricky = [
          message({ id: "t1", author: u1, createdAt: "2026-10-17T03:30:00.000Z" }),
          message({ id: "t2", author: u1, createdAt: "2026-10-18 03:30:00.000Z" }),
          message({ id: "t3", author: u1, createdAt: "2026-02-28T12:00:00.000Z" }),
          message({ id: "t4", author: u1, createdAt: "2026-02-30T12:00:00.000Z" }),
          message({ id: "t5", author: u1, createdAt: "2026-10-17T25:00:00.000Z" }),
          message({ id: "t6", author: u1, createdAt: "2026-10-17T10:00:00+05:30" }),
          message({ id: "t7", author: u1, createdAt: "0050-05-01T12:00:00.000Z" }),
          message({ id: "t8", author: u1, createdAt: "0050-05-02T12:00:00.000Z" }),
        ];
        expect(buildRows(tricky)).toEqual(referenceBuildRows(tricky));
      }
    } finally {
      if (prevTz === undefined) delete process.env.TZ;
      else process.env.TZ = prevTz;
    }
  });

  test("openPickOf matches reference identically across sorted, unsorted, ties, ISO and short timestamps", () => {
    const offer = { artifacts: [{ id: "a" }, { id: "b" }], pick: { artifactId: "b" } };
    const delivery = { artifacts: [{ id: "a" }, { id: "b" }] };
    const agent = (id: string, createdAt: string, meta: Record<string, unknown> = {}) => ({
      id,
      author: { type: "agent" as const, id: "rosa" },
      meta,
      createdAt,
    });
    const person = (id: string, createdAt: string) => ({
      id,
      author: { type: "person" as const, id: "ana" },
      meta: {},
      createdAt,
    });
    const app = (id: string, createdAt: string) => ({
      id,
      author: { type: "app" as const, id: null },
      meta: {},
      createdAt,
    });

    const cases = [
      [],
      [
        person("p1", "2026-10-17T10:00:00.000Z"),
        agent("m1", "2026-10-17T10:01:00.000Z", offer),
        agent("m2", "2026-10-17T10:02:00.000Z"),
      ],
      [agent("m1", "2026-10-17T10:01:00.000Z", offer), person("p2", "2026-10-17T10:02:00.000Z")],
      // Unsorted inputs
      [person("p2", "2026-10-17T10:05:00.000Z"), agent("m1", "2026-10-17T10:01:00.000Z", offer)],
      [agent("m1", "2026-10-17T10:05:00.000Z", offer), person("p1", "2026-10-17T10:01:00.000Z")],
      [agent("m1", "2026-10-17T10:01:00.000Z", offer), agent("m2", "2026-10-17T10:05:00.000Z", offer)],
      [agent("m2", "2026-10-17T10:05:00.000Z", offer), agent("m1", "2026-10-17T10:01:00.000Z", offer)],
      // Ties (later element in input wins, matching ES2019 stable sort)
      [agent("m1", "2026-10-17T10:01:00.000Z", offer), person("p1", "2026-10-17T10:01:00.000Z")],
      [person("p1", "2026-10-17T10:01:00.000Z"), agent("m1", "2026-10-17T10:01:00.000Z", offer)],
      [agent("m1", "2026-10-17T10:01:00.000Z", offer), agent("m2", "2026-10-17T10:01:00.000Z", offer)],
      // Non-ISO strings & app messages & non-offer deliveries & deleted/empty-meta & space-separated 24-char Z strings
      [person("p1", "1"), agent("m1", "2", offer), app("s1", "3"), agent("m2", "4", delivery)],
      [agent("m1", "10", offer), person("p1", "2")],
      [agent("m1", "2026-10-17T10:01:00.000Z", offer), agent("m2", "2026-10-17T10:02:00.000Z", { deleted: true })],
      [agent("m1", "2026-10-17T10:01:00.000Z", offer), person("p1", "2026-10-17 10:02:00.000Z")],
      [
        agent("m1", "2026-10-17T10:01:00.000Z", { artifacts: [{ id: "a" }], pick: { artifactId: "a" } }),
        agent("m2", "2026-10-17T10:02:00.000Z", {
          artifacts: [{ id: "a" }, { id: "b" }],
          pick: { artifactId: "missing" },
        }),
      ],
    ];

    for (const c of cases) {
      expect(openPickOf(c)).toBe(referenceOpenPickOf(c));
    }
  });

  test("messageMentionsReader matches mentionsReader and reflects handle or body changes", () => {
    const m1 = message({ id: "1", body: "Oi @maria tudo bem?" });
    const m2 = message({ id: "2", body: "Aviso @todos", meta: { mentionsEveryone: true } });
    for (const handle of [null, "maria", "joao"]) {
      expect(messageMentionsReader(m1, handle)).toBe(mentionsReader(m1, handle));
      expect(messageMentionsReader(m1, handle)).toBe(mentionsReader(m1, handle));
      expect(messageMentionsReader(m2, handle)).toBe(mentionsReader(m2, handle));
    }
  });

  test("ChatScreen wires LiveRunContext, streaming DraftRow, messageRows-only scrollRows, early-return relaysNow, and lazy recallMessages", () => {
    const chat = src("features/chat/ChatScreen.tsx");
    expect(chat).toContain("<LiveRunContext.Provider value={live.reader}>");
    expect(chat).toContain("const DraftRow = memo(function DraftRow(");
    expect(chat).toContain("streaming\n");
    expect(chat).toContain("if (!consultData || consultData.length === 0) return EMPTY_RELAYS;");
    expect(chat).toContain("const openRecall = () => {");
    expect(chat).not.toContain("const recallMessages = useMemo(");
    expect(chat).toContain("messageRows.map((r) => ({");
    expect(chat).toContain("messageMentionsReader(r.message, myHandle)");
  });
});
