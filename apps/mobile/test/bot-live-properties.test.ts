import { afterEach, expect, test } from "bun:test";
import { botStateIn, emptyStreams, type LiveRun, type LiveStatus, type StreamsState } from "@dougbot/client";
import {
  clearChannelStreams,
  liveRunBotStateOf,
  publishChannelStreams,
  resetBotLiveState,
  subscribeLiveBotState,
} from "../src/agent/bot-live-state";

afterEach(resetBotLiveState);

const statuses: LiveStatus[] = ["thinking", "queued", "running", "waiting_approval", "failed", "done"];

// ed72714acb. Compare the phone's aggregate with the same runs on the web after each change.
test("every mounted conversation and every global face match the shared priority rule through clears and updates", () => {
  const mounted = new Map<string, LiveRun[]>();
  const check = () => {
    const state: StreamsState = {
      ...emptyStreams,
      runs: Object.fromEntries([...mounted.values()].flat().map((r) => [r.runId, r])),
    };
    for (const agent of ["one", "two", "absent"])
      for (const channel of [undefined, "a", "b", "absent"])
        expect(liveRunBotStateOf(agent, channel)).toBe(botStateIn(state, agent, channel));
  };
  const send = (channelId: string, status: LiveStatus, other: LiveStatus) => {
    const row = (id: string, agentId: string, status: LiveStatus): LiveRun => ({
      runId: channelId + id,
      agentId,
      channelId,
      threadId: "root",
      status,
    });
    const runs = [row("1", "one", status), row("2", "one", other), row("3", "two", other)];
    mounted.set(channelId, runs);
    const unrelated = { ...row("x", "absent", "running"), channelId: "foreign" };
    publishChannelStreams(channelId, {
      ...emptyStreams,
      runs: Object.fromEntries([...runs, unrelated].map((r) => [r.runId, r])),
    });
    check();
  };
  for (const a of statuses)
    for (const b of statuses) {
      send("a", a, b);
      send("b", b, "done");
      send("a", "done", a);
      send("a", "done", a);
      for (const channel of ["a", "b"]) {
        clearChannelStreams(channel);
        mounted.delete(channel);
        check();
      }
    }
});

test("reading 200 faces after a draft delta does not reread any run", () => {
  let reads = 0;
  const row: LiveRun = {
    agentId: "a",
    channelId: "c",
    runId: "r",
    threadId: "t",
    get status() {
      reads++;
      return "running" as const;
    },
  };
  publishChannelStreams("c", { ...emptyStreams, runs: { r: row } });
  const before = reads;
  for (let i = 0; i < 200; i++) {
    expect(liveRunBotStateOf("a", i % 2 ? "c" : undefined)).toBe("trabalhando");
  }
  expect(reads).toBe(before);
});

test("each changed agent gets a single signal per publish, including simultaneous finishes", () => {
  for (const size of [2, 80, 400]) {
    const counts = Array<number>(size).fill(0);
    const stops = counts.map((_, i) =>
      subscribeLiveBotState(String(i), () => {
        counts[i] = (counts[i] ?? 0) + 1;
      }),
    );
    const publish = (n: number, status: LiveStatus) => {
      const runs: Record<string, LiveRun> = {};
      for (let i = 0; i < n; i++)
        runs[String(i)] = { runId: String(i), agentId: String(i), channelId: "c", threadId: "t", status };
      publishChannelStreams("c", { ...emptyStreams, runs });
    };
    try {
      const active = size / 2;
      publish(active, "running");
      publish(active, "running");
      publish(active, "done");
      publish(active, "waiting_approval");
      publish(active, "done");
      publish(active, "thinking");
      clearChannelStreams("c");
      expect(counts).toEqual(counts.map((_, i) => (i < active ? 6 : 0)));
    } finally {
      for (const stop of stops) stop();
      resetBotLiveState();
    }
  }
});
