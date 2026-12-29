import { expect, test } from "bun:test";
import type { ActiveRun, Message, MessageReceipts } from "../src/api/types";
import { conversationWaits, fanOutOf } from "../src/lib/computer-queue";
import {
  applyReplyEvent,
  expectReplies,
  expireReplies,
  type ReceiptsState,
  receiptTicks,
  receiptView,
  seedReceipt,
  seedReceipts,
  applyReceiptEvent as step,
} from "../src/realtime/receipts";
import { applySteerEvent, emptySteer, reconcileSteer, seedSteerMessages, steerStateIn } from "../src/realtime/steer";
import {
  applyChannelEvent,
  emptyStreams,
  expectReply,
  reconcileRuns,
  retargetProvisional,
  runsInChannel,
  type StreamsState,
} from "../src/realtime/streams";

const ids = { channelId: "c", threadId: "m", messageId: "m", agentId: "a", runId: "old" };
const claim = { type: "message.claimed", ...ids } as const;
const steer = { type: "agent.run.steered", ...ids } as const;
const read = (id: string, handled: MessageReceipts["handled"]): Message => ({
  id,
  channelId: "c",
  threadId: null,
  author: { type: "person", id: "u" },
  body: "",
  mentionedAgentIds: ["a"],
  agentRunId: null,
  createdAt: "",
  receipts: { seenBy: ["b", "a", "b"], pickedBy: ["a", "a"], handled },
});

// bba6057f31, 4fc4d25bff, 0d3bb49c6f
test("a page keeps intervening waits, repairs missed endings, and copies the cache at most once", () => {
  for (const size of [1, 17, 100, 500]) {
    const page = Array.from({ length: size }, (_, i) =>
      read(String(i), [{ agentId: "a", runId: `r${i}`, status: i % 3 === 0 ? "done" : "running" }]),
    );
    const before = seedReceipts(
      {},
      page.map(({ id }) => read(id, [])),
    );
    const state: ReceiptsState = { ...before, untouched: { routed: true, agents: [] } };
    for (const { id } of page)
      if (Number(id) % 2)
        Object.assign(state, step({}, { ...steer, messageId: id, runId: `r${id}`, computer: "queued" }));
    const snapshot = structuredClone(state);
    let copies = 0;
    const watch = (s: ReceiptsState) =>
      new Proxy(s, {
        ownKeys(obj) {
          copies++;
          return Reflect.ownKeys(obj);
        },
      });
    const batch = [...page, ...page.toReversed()];
    const result = seedReceipts(watch(state), batch, before);
    expect(copies).toBe(1);
    expect(result.untouched).toBe(state.untouched);
    expect(state).toEqual(snapshot);
    for (const [i, m] of page.entries()) {
      const expected = i % 3 === 0 ? "handled" : i % 2 ? "queued" : "claimed";
      expect(receiptView(result[m.id]).status?.kind).toBe(expected);
      expect(result[m.id]).toEqual(seedReceipt(state, m, state[m.id] === before[m.id])[m.id]);
    }
    const replay = watch(result);
    expect(seedReceipts(replay, batch)).toBe(replay);
    expect(copies).toBe(1);
  }
  const routing = step({}, { ...ids, type: "message.routing", step: "plan" });
  for (const before of [{}, routing]) {
    const pending = seedReceipts(
      routing,
      [{ ...read("m", []), receipts: { seenBy: [], pickedBy: [], handled: [] } }],
      before,
    );
    expect(receiptView(pending.m).picking).toBe(true);
  }
});

// d0e53a444e, f9b3b3fa76, 2fdfa2e805, 4f87e1c308
test("retry dismisses the failed row and ignores delayed events for the replaced run", () => {
  const failed = applyReplyEvent(
    { receipts: step({}, claim), streams: emptyStreams },
    { ...ids, type: "run.finished", status: "failed", errorCode: "old.failure" },
    1,
  );
  expect(failed.streams.runs.old?.status).toBe("failed");
  for (const event of [claim, steer]) {
    const next = applyReplyEvent(failed, { ...event, runId: "next" }, 2);
    expect(next.streams.runs.old).toBeUndefined();
    expect(next.receipts.m?.failures?.a).toBeUndefined();
    expect(receiptView(next.receipts.m).status?.kind).toBe("claimed");
    const other = expectReplies(next, { ...ids, threadId: "other", messageId: "other", agentIds: ["a"] }, 3);
    expect(applyReplyEvent(other, steer, 4)).toEqual(other);
    expect(applyReplyEvent(other, { ...ids, type: "run.finished", status: "failed" }, 5)).toEqual(other);
    const stale = seedReceipts(
      next.receipts,
      [read("m", [{ agentId: "a", runId: "old", status: "done" }])],
      failed.receipts,
    );
    expect(receiptView(stale.m).status?.kind).toBe("claimed");
  }
  const failedAgain = step(failed.receipts, { ...ids, type: "message.handled", runId: "next", status: "failed" });
  expect(failedAgain.m?.failures?.a).toBeUndefined();
});

// 0b15305cec, 7c78f20887, 90a93093ff, 13c859868b
test("one wait per run survives fan-in, quota changes, release and a retry on one message", () => {
  for (const size of [2, 3, 10, 50]) {
    const messages = Array.from({ length: size }, (_, i) => read(i ? `m${i}` : "m", []));
    let state: ReceiptsState = {};
    for (const { id } of messages) state = step(state, { ...steer, messageId: id, computer: "queued" });
    for (const live of [true, false])
      expect(conversationWaits(messages, state, () => live)).toEqual(live ? [] : [{ agentId: "a", runId: "old" }]);
    const parked = { ...ids, type: "run.finished", status: "waiting_input", outage: true } as const;
    state = step(state, parked);
    const snapshot = state;
    state = step(state, { ...steer, runId: "next", usage: size % 2 ? "plan" : "budget" });
    for (const quota of [{ until: "2030-01-01" }, {}, undefined]) {
      state = step(state, { ...parked, type: "message.handled", messageId: "m1", quota });
      for (const { id } of messages.slice(1)) expect(state[id]?.quota?.a).toEqual(quota);
      expect(receiptView(state.m).status?.kind).toBe(size % 2 ? "plan" : "budget");
      expect(state.m?.quota?.a).toBeUndefined();
    }
    state = step(state, { ...ids, type: "agent.run.released", messageId: "m1" });
    state = step(state, { ...ids, type: "run.finished", status: "done" });
    expect(state.m1?.agents).toEqual([["a", "seen"]]);
    for (const { id } of messages.slice(2)) expect(receiptView(state[id]).status?.kind).toBe("handled");
    for (const { id } of messages) expect(receiptView(snapshot[id]).status?.kind).toBe("outage");
  }
});

test("duplicate handoffs and late stops cannot undo a second handoff", () => {
  const handoff = { ...ids, type: "agent.run.redispatched", messageIds: ["m"], newRunId: "next" } as const;
  const first = { ...handoff, messageIds: ["m"] };
  const second = { ...first, runId: "next", newRunId: "last" };
  for (const prefix of [[], [steer]]) {
    let receipts: ReceiptsState = {},
      state = emptySteer;
    for (const event of [...prefix, first, second, first, { ...steer, stop: true }]) {
      receipts = step(receipts, event);
      state = applySteerEvent(state, event);
    }
    expect(receipts.m?.runOf?.a).toBe("last");
    expect(receiptTicks(receipts.m)).toBe("clock");
    expect(state.live.m?.runId).toBe("last");
  }
});

// a7be71efb5, 17cb948783, 9fee0efde7
test("only an answer counts as answered, late typing cannot reopen a finished receipt", () => {
  for (const passed of [true, undefined] as const)
    for (const peer of [true, false]) {
      const ended = step(step({}, steer), { ...ids, type: "run.finished", status: "done", passed });
      const late = step(ended, { ...ids, type: "agent.typing" });
      expect(receiptView(late.m).status?.kind).toBe(passed ? "passed" : "handled");
      expect(receiptTicks(late.m)).toBe("checks");
      const pair = step(late, { ...steer, agentId: "b", runId: "other" });
      const result = peer
        ? step(pair, { ...ids, agentId: "b", runId: "other", type: "run.finished", status: "done" })
        : pair;
      expect(fanOutOf(result.m)).toMatchObject({
        answered: Number(peer) + Number(!passed),
        failed: Number(!!passed),
        working: Number(!peer),
      });
      expect(receiptTicks(result.m)).toBe(peer ? "checks" : "check");
    }
});

test("each provisional agent expires at its own deadline, including on a shared message", () => {
  for (const messageId of ["m", "other"])
    for (const skew of [1, 9, 10, 11]) {
      const start = expectReplies({ receipts: {}, streams: emptyStreams }, { ...ids, agentIds: ["a"] }, 0);
      const next = expectReplies(start, { ...ids, messageId, agentIds: ["b"] }, skew);
      const expired = expireReplies(next, 10, 10);
      if (!expired) throw new Error("missed deadline");
      expect(expired.receipts[messageId]?.agents).toEqual([["b", "picked"]]);
      expect(expired.channels).toEqual(["c"]);
      expect(expireReplies(expired, skew + 9, 10)).toBeNull();
      expect(expireReplies(expired, skew + 10, 10)?.receipts).toEqual({});
      expect(Object.keys(next.streams.runs)).toHaveLength(2);
    }
});

test("reconnect prefers the original runs in order, then any pending run in server order", () => {
  for (const priority of [["x", "y"], ["y", "x"], ["absent"]] as const) {
    const message = { ...read("m", []), meta: { steeredRunIds: priority } };
    const original = seedSteerMessages(emptySteer, "c", [message]);
    for (let code = 0; code < 5 ** 3; code++) {
      const runs: ActiveRun[] = ["z", "x", "y"].map((runId, i) => {
        const kind = Math.floor(code / 5 ** i) % 5;
        return {
          runId,
          agentId: runId,
          channelId: "c",
          threadId: "m",
          status: kind === 2 ? "waiting_approval" : kind >= 3 ? "queued" : "running",
          pendingMessageIds: kind === 0 || kind === 3 ? [] : ["m", "m"],
          triggerMessageId: kind >= 3 ? "m" : null,
        };
      });
      const order = [...priority, ...runs.map((r) => r.runId)];
      const match = order
        .map((id) => runs.find((r) => r.runId === id))
        .find((r) => r?.pendingMessageIds?.includes("m") || r?.triggerMessageId === "m");
      const next = reconcileSteer(original, "c", runs);
      const expected: ReturnType<typeof steerStateIn> = match
        ? {
            runId: match.runId,
            agentId: match.agentId,
            state: match.status === "waiting_approval" ? "held" : "waiting",
          }
        : priority[0] === "absent"
          ? null
          : { runId: priority[0], agentId: priority[0], state: "read" };
      expect(steerStateIn(next, "m")).toEqual(expected);
      expect(steerStateIn(reconcileSteer(next, "c", []), "m")).toBeNull();
      expect(steerStateIn(next, "m")).toEqual(expected);
    }
  }
});

test("reconnect catches a missed handoff and ignores late news from the prior task", () => {
  for (const status of ["running", "waiting_approval", "queued"] as const) {
    const start = applySteerEvent(emptySteer, steer, 1);
    const live = reconcileSteer(start, "c", [{ ...ids, runId: "next", status, pendingMessageIds: ["m"] }], 2);
    for (const type of ["agent.run.read", "agent.run.delivered"] as const) {
      const after = applySteerEvent(live, { ...ids, type, messageIds: ["m"] }, 3);
      expect(steerStateIn(after, "m")).toEqual({
        runId: "next",
        agentId: "a",
        state: status === "waiting_approval" ? "held" : "waiting",
      });
    }
  }
});

// 1fdb19d862, 426d7d5b2d, 2ba705d5ad, eb3e3153d6
test("a reconnect takes each guess once, in either order with the send response", () => {
  for (const size of [1, 3, 50])
    for (const early of [false, true])
      for (const flat of [false, true]) {
        let state: StreamsState = {
          runs: { other: { ...ids, runId: "other", channelId: "other", status: "failed" } },
          finished: {},
        };
        const list: ActiveRun[] = [];
        for (let i = 0; i < size; i++) {
          const agentId = String(i);
          state = expectReply(state, { ...ids, threadId: "local", messageId: "local", agentId }, 100);
          list.push({
            ...ids,
            agentId,
            threadId: flat ? "" : "posted",
            triggerMessageId: "posted",
            runId: `r${i}`,
            status: "running",
          });
        }
        const before = structuredClone(state);
        if (!early) state = retargetProvisional(state, "local", "posted");
        state = reconcileRuns(state, "c", list, 400, 200);
        if (early) state = retargetProvisional(state, "local", "posted");
        expect(state.runs.other).toEqual(before.runs.other);
        expect(runsInChannel(state, "c")).toHaveLength(size);
        for (const r of list)
          expect(state.runs[r.runId]).toMatchObject({
            status: "thinking",
            agentId: r.agentId,
            triggerMessageId: "posted",
          });
      }
});

// 3ab838be8c, f13a958345, ca18384f02
test("a run list respects stop and event cutoffs and preserves the original state", () => {
  const askedAt = 10000,
    now = 10200;
  for (const n of [1, 10, 250])
    for (const offset of [-1, 0, 1]) {
      const state: StreamsState = { runs: {}, finished: {} };
      const list: ActiveRun[] = [];
      for (let i = 0; i < n; i++) {
        const runId = String(i),
          agentId = String(i);
        const row = { ...ids, runId, agentId, status: "running" as const };
        if (i % 3 === 0) state.finished[runId] = askedAt + offset;
        else state.runs[runId] = { ...row, workingSince: 1, lastEventAt: askedAt + offset };
        if (i % 3 !== 1) list.push({ ...row, workingMs: 100 });
      }
      const before = structuredClone(state);
      const next = reconcileRuns(state, "c", list, now, askedAt);
      expect(state).toEqual(before);
      for (let i = 0; i < n; i++) {
        const id = String(i);
        if (i % 3 === 0) expect(!!next.runs[id]).toBe(offset < 0);
        else if (i % 3 === 1) expect(!!next.runs[id]).toBe(offset > 0);
        else expect(next.runs[id]?.workingSince).toBe(offset < 0 ? askedAt : 1);
      }
    }
});

test("reading overlapping batches adds each steer once in first-read order", () => {
  for (let code = 0; code < 3 ** 5; code++) {
    const all = Array.from({ length: 5 }, (_, i) => String(Math.floor(code / 3 ** i) % 3));
    const running = applyChannelEvent(emptyStreams, { ...ids, type: "agent.run", status: "running" }, 1);
    let state = applyChannelEvent(running, { ...steer, messageId: "0", now: true }, 2);
    for (const messageIds of [all.slice(0, 3), all.slice(2), all]) {
      state = applyChannelEvent(state, { ...ids, type: "agent.run.read", messageIds }, 3);
    }
    expect(state.runs.old?.work).toEqual(
      [...new Set(all)].map((messageId) => ({
        kind: "steer" as const,
        messageId,
        ...(messageId === "0" ? { now: true } : {}),
      })),
    );
    expect(state.runs.old?.steerNow).toEqual(all.includes("0") ? [] : ["0"]);
  }
});
