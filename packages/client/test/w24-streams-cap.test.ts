import { describe, expect, test } from "bun:test";
import {
  applyChannelEvent,
  dismissRun,
  emptyStreams,
  MAX_STREAM_HISTORY,
  type StreamsState,
} from "../src/realtime/streams";

describe("streams history maps stay bounded with FIFO eviction", () => {
  test("finished evicts oldest run ids FIFO past MAX_STREAM_HISTORY", () => {
    let state: StreamsState = emptyStreams;
    const extra = 120;
    const total = MAX_STREAM_HISTORY + extra;

    for (let i = 0; i < total; i++) {
      const runId = `run-${i}`;
      state = applyChannelEvent(
        state,
        {
          type: "agent.thinking",
          channelId: "c1",
          threadId: "t1",
          runId,
          agentId: "a1",
        },
        1_000 + i,
      );
      state = applyChannelEvent(
        state,
        {
          type: "agent.idle",
          channelId: "c1",
          threadId: "t1",
          runId,
          agentId: "a1",
        },
        2_000 + i,
      );
    }

    const keys = Object.keys(state.finished);
    expect(keys).toHaveLength(MAX_STREAM_HISTORY);
    expect(state.finished["run-0"]).toBeUndefined();
    expect(state.finished[`run-${extra - 1}`]).toBeUndefined();
    expect(state.finished[`run-${extra}`]).toBeDefined();
    expect(state.finished[`run-${total - 1}`]).toBeDefined();

    // Late deltas for a retained finished run are still ignored.
    const retainedId = `run-${total - 1}`;
    const afterLateDelta = applyChannelEvent(
      state,
      {
        type: "agent.delta",
        channelId: "c1",
        threadId: "t1",
        runId: retainedId,
        agentId: "a1",
        seq: 1,
        text: "late",
      },
      99_000,
    );
    expect(afterLateDelta.runs[retainedId]).toBeUndefined();

    // Re-finishing an existing entry via dismissRun never exceeds MAX_STREAM_HISTORY.
    const refreshed = dismissRun(state, `run-${extra}`);
    expect(Object.keys(refreshed.finished)).toHaveLength(MAX_STREAM_HISTORY);
    expect(refreshed.finished[`run-${extra}`]).toBeDefined();
  });

  test("background evicts oldest run ids FIFO past MAX_STREAM_HISTORY", () => {
    let state: StreamsState = emptyStreams;
    const extra = 80;
    const total = MAX_STREAM_HISTORY + extra;

    for (let i = 0; i < total; i++) {
      const runId = `bg-${i}`;
      state = applyChannelEvent(
        state,
        {
          type: "agent.run",
          channelId: "c1",
          threadId: "t1",
          runId,
          agentId: "a1",
          status: "running",
          background: true,
        } as Parameters<typeof applyChannelEvent>[1],
        1_000 + i,
      );
    }

    const keys = Object.keys(state.background ?? {});
    expect(keys).toHaveLength(MAX_STREAM_HISTORY);
    expect(state.background?.["bg-0"]).toBeUndefined();
    expect(state.background?.[`bg-${extra - 1}`]).toBeUndefined();
    expect(state.background?.[`bg-${extra}`]).toBe(true);
    expect(state.background?.[`bg-${total - 1}`]).toBe(true);
    expect(Object.keys(state.runs)).toHaveLength(0);

    // Follow-up events without the background flag for a retained background run stay quiet.
    const latestBg = `bg-${total - 1}`;
    const afterFollowUp = applyChannelEvent(
      state,
      {
        type: "agent.typing",
        channelId: "c1",
        threadId: "t1",
        runId: latestBg,
        agentId: "a1",
      },
      50_000,
    );
    expect(afterFollowUp).toBe(state);
    expect(afterFollowUp.runs[latestBg]).toBeUndefined();
  });

  test("landing evicts oldest run ids FIFO past MAX_STREAM_HISTORY", () => {
    let state: StreamsState = emptyStreams;
    const extra = 60;
    const total = MAX_STREAM_HISTORY + extra;

    for (let i = 0; i < total; i++) {
      const runId = `land-${i}`;
      state = applyChannelEvent(
        state,
        {
          type: "message.created",
          channelId: "c1",
          threadId: null,
          agentRunId: runId,
        } as Parameters<typeof applyChannelEvent>[1],
        1_000 + i,
      );
    }

    const landingKeys = Object.keys(state.landing ?? {});
    expect(landingKeys).toHaveLength(MAX_STREAM_HISTORY);
    expect(state.landing?.["land-0"]).toBeUndefined();
    expect(state.landing?.[`land-${extra - 1}`]).toBeUndefined();
    expect(state.landing?.[`land-${extra}`]).toBe(true);
    expect(state.landing?.[`land-${total - 1}`]).toBe(true);
    expect(Object.keys(state.finished)).toHaveLength(MAX_STREAM_HISTORY);
  });
});
