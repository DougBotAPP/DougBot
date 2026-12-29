import { describe, expect, test } from "bun:test";
import type { Message, WorkView } from "../src/api/types";
import { conversationWorks, reconcileWorkWithEnd } from "../src/lib/long-work";

const NOW = new Date("2026-12-24T17:00:00.000Z");

const work = (over: Partial<WorkView> = {}): WorkView => ({
  id: "w1",
  agentId: "a1",
  channelId: "c1",
  title: "Reteste",
  status: "live",
  state: "working",
  how: "agent",
  anchorMessageId: "anchor",
  threadId: "anchor",
  homeThreadId: null,
  runId: "r1",
  requestedByUserId: "u1",
  startedAt: NOW.toISOString(),
  finishedAt: null,
  nextUpdateAt: null,
  estimateAt: null,
  lastUpdate: null,
  plan: [],
  issue: null,
  resultMessageId: null,
  queuePosition: null,
  pausedUntil: null,
  canceledByUserId: null,
  errorCode: null,
  ...over,
});

const anchor = (longWork: WorkView): Message =>
  ({
    id: "anchor",
    channelId: "c1",
    threadId: null,
    author: { type: "agent", id: "a1" },
    body: "Vou cuidar disso.",
    mentionedAgentIds: [],
    agentRunId: null,
    createdAt: NOW.toISOString(),
    longWork,
  }) as Message;

describe("conversationWorks belongs to the channel and to the work's own thread", () => {
  test("a work asked in the channel (home thread null) shows in the channel and in its anchor's thread, never another thread", () => {
    const anchorWork = work();
    const messages = [anchor(anchorWork)];
    expect(conversationWorks(messages, null).active.map((w) => w.id)).toEqual(["w1"]);
    expect(conversationWorks(messages, "anchor").active.map((w) => w.id)).toEqual(["w1"]);
    expect(conversationWorks(messages, "anchor").runIds.has("r1")).toBe(true);
    expect(conversationWorks(messages, "another-thread").active).toEqual([]);
  });

  test("a work asked inside a thread stays in that thread, not in the channel timeline", () => {
    const threadWork = work({ homeThreadId: "root-1", threadId: "root-1", anchorMessageId: "reply-1" });
    const messages = [anchor(threadWork)];
    expect(conversationWorks(messages, "root-1").active.map((w) => w.id)).toEqual(["w1"]);
    expect(conversationWorks(messages, null).active).toEqual([]);
    expect(conversationWorks(messages, "anchor").active).toEqual([]);
  });
});

test("only ends without a conclusive run match need a UTC timestamp comparison", () => {
  const prefix = "2026-12-24T17:00:00";
  const fractions = ["", ".000", ".000001", ".12", ".120000", ".120001"];
  for (const start of fractions)
    for (const finish of fractions)
      for (const runId of [null, "r1"])
        for (const agentRunId of [null, "r1", "other"])
          for (const continuedRunId of [undefined, "r2"]) {
            const live = work({ runId, startedAt: `${prefix + start}Z` });
            const end = {
              ...anchor(live),
              agentRunId,
              createdAt: `${prefix + finish}Z`,
              meta: { workEnd: { id: live.id, continuedRunId } },
            };
            const same = runId && agentRunId ? runId === agentRunId : Number(finish) >= Number(start);
            expect(reconcileWorkWithEnd(live, end).status).toBe(same && !continuedRunId ? "done" : "live");
          }
});
