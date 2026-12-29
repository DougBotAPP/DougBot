import { expect, test } from "bun:test";
import { array, forAll, int, pick, product, tuple } from "@dougbot/ui/testing/property";
import type { Message } from "../src/api/types";
import {
  applyReceiptEvent,
  expectReplies,
  expireReplies,
  type MessageReceipt,
  type ReceiptPhase,
  receiptTicks,
  receiptView,
  unavailableReplies,
} from "../src/realtime/receipts";
import { emptySteer, seedSteerMessages } from "../src/realtime/steer";
import {
  applyChannelEvent,
  emptyStreams,
  expectReply,
  retargetProvisional,
  type StreamsState,
} from "../src/realtime/streams";

const ids = { channelId: "c", threadId: "root", messageId: "m" };
const start = { streams: emptyStreams, receipts: {} };
test("an agent can have only one provisional anchor per thread and no orphan receipt after expiry", () => {
  for (const skew of [0, 1, 19])
    for (const others of [[], ["a"], ["b", "a"]]) {
      const one = expectReplies(start, { ...ids, agentIds: ["a"] }, 0);
      const both = expectReplies(one, { ...ids, messageId: "next", agentIds: ["a", ...others] }, skew);
      const expired = expireReplies(both, 20 + skew, 20);
      expect(expired?.receipts).toEqual({});
      expect(expired?.streams.runs).toEqual({});
      expect(one.receipts.m?.agents).toEqual([["a", "picked"]]);
    }
});

test("a server guess expires by the supplied event clock, including zero", () => {
  for (const now of [0, 1, 50000]) {
    const streams = applyChannelEvent(
      emptyStreams,
      { type: "agent.thinking", channelId: "c", threadId: "root", agentId: "a", runId: null },
      now,
    );
    expect(expireReplies({ ...start, streams }, now + 9, 10)).toBeNull();
    expect(expireReplies({ ...start, streams }, now + 10, 10)?.channels).toEqual(["c"]);
  }
});

test("a batch preserves order and preexisting runs without enumerating them per mention", () => {
  for (const n of [1, 4, 50, 500]) {
    const agents = Array.from({ length: n }, (_, i) => `a${i}`);
    const existing: StreamsState["runs"] = {};
    for (const [i, agentId] of agents.entries())
      if (i % 3 === 0) existing[agentId] = { ...ids, agentId, runId: agentId, status: "running" };
    let scans = 0;
    const runs = new Proxy(existing, {
      ownKeys(o) {
        scans++;
        return Reflect.ownKeys(o);
      },
    });
    const batch = expectReplies(
      { ...start, streams: { runs, finished: {} } },
      { ...ids, agentIds: [...agents, ...agents] },
      10,
    );
    expect(scans).toBeLessThanOrEqual(2);
    expect(
      Object.values(batch.streams.runs)
        .filter((r) => r.provisional)
        .map((r) => r.agentId),
    ).toEqual(agents.filter((_, i) => i % 3 !== 0));
    expect(Object.keys(existing)).toEqual(agents.filter((_, i) => i % 3 === 0));
    const all = expectReplies(start, { ...ids, agentIds: [...agents, ...agents] }, 10);
    const m = all.receipts.m;
    if (!m) throw Error("Missing guesses");
    let reads = 0;
    const watch = new Proxy(m.agents, {
      get(o, k) {
        if (typeof k === "string" && /^\d+$/.test(k)) reads++;
        return Reflect.get(o, k);
      },
    });
    expect(expireReplies({ ...all, receipts: { m: { ...m, agents: watch } } }, 20, 10)?.receipts).toEqual({});
    expect(reads).toBeLessThanOrEqual(n);
  }
});

test("retargeting a collision preserves the first slot and the last value in either order", () => {
  for (const [first, last] of [
    ["local", "posted"],
    ["posted", "local"],
  ] as const) {
    let s = emptyStreams;
    for (const [i, threadId] of [first, "other", last].entries())
      s = expectReply(s, { channelId: "c", agentId: "a", threadId }, i);
    const moved = retargetProvisional(s, "local", "posted");
    expect(Object.values(moved.runs).map((r) => [r.threadId, r.since])).toEqual([
      ["posted", 2],
      ["other", 1],
    ]);
    expect(Object.keys(s.runs)).toHaveLength(3);
    expect(retargetProvisional(moved, "local", "posted")).toBe(moved);
  }
});

test("a batched routing decision links runs in order without reviving an earlier attempt", () => {
  forAll(array(tuple(pick(["a", "b", "c"]), int(0, 5)), { min: 1, max: 32 }), (items) => {
    const runs = items.map(([agentId, n]) => ({ agentId, runId: agentId + n }));
    const route = {
      type: "message.routed",
      strategy: "mention",
      channelId: "c",
      messageId: "m",
      seenBy: ["a", "b", "c"],
      pickedBy: ["b"],
    } as const;
    const event = { ...route, seenBy: [...route.seenBy], pickedBy: [...route.pickedBy] };
    const state = applyReceiptEvent({}, { ...event, runs });
    const expected = [...new Map(runs.map((r) => [r.runId, r])).values()];
    expect(state.m?.runs).toEqual(expected.map((r) => r.runId));
    expect(state.m?.runOf).toEqual(Object.fromEntries(expected.map((r) => [r.agentId, r.runId])));
    expect(applyReceiptEvent(state, { ...event, runs })).toEqual(state);
  });
});

const priority = [
  "failed",
  "outage",
  "away",
  "queued",
  "plan",
  "budget",
  "line",
  "asking",
  "waiting",
  "claimed",
  "picked",
  "handled",
  "canceled",
  "passed",
] as const;
const phases: ReceiptPhase[] = [...priority, "seen", "no_ai"];
test("the strongest status wins, but every unreferenced recipient contributes to the ticks", () => {
  for (const [p, q, ref] of product(phases, phases, [true, false])) {
    const agents: MessageReceipt["agents"] = [
      ["a", p],
      ["b", q],
      ["c", p],
    ];
    const r = { agents, routed: true, referenced: ref ? ["c", "b", "missing"] : [] };
    const view = receiptView(r);
    const best =
      priority.find((kind) => p === kind || q === kind) ?? (p === "no_ai" || q === "no_ai" ? "no_ai" : "nobody");
    expect(view.status?.kind).toBe(best);
    expect(view.done).toBe(["handled", "passed", "canceled"].includes(best));
    expect(view.seen).toEqual(["a", "b", "c"]);
    expect(view.referenced).toEqual(ref ? ["c", "b"] : []);
    if (view.status && "agents" in view.status)
      expect(view.status.agents).toEqual(agents.filter(([, phase]) => phase === best).map(([id]) => id));
    const expected = (ref ? [p] : [p, q]).filter((phase) => phase !== "seen");
    const done = expected.every((v) => ["passed", "handled", "failed", "canceled", "no_ai"].includes(v));
    expect(receiptTicks(r)).toBe(done ? "checks" : expected.every((x) => x === "picked") ? "clock" : "check");
  }
});

test("a late expectation respects a routing decision for every subset, including nobody", () => {
  const agentIds = ["a", "b", "c"];
  for (let mask = 0; mask < 8; mask++) {
    const pickedBy = agentIds.filter((_, i) => mask & (1 << i));
    const receipts = applyReceiptEvent(
      {},
      { type: "message.routed", ...ids, strategy: "mention", seenBy: agentIds, pickedBy },
    );
    const result = expectReplies({ ...start, receipts }, { ...ids, agentIds }, 10);
    expect(result.receipts).toBe(receipts);
    expect(Object.values(result.streams.runs).map((r) => r.agentId)).toEqual(pickedBy);
  }
});

test("each steered message keeps its own run order and the first matching handler", () => {
  forAll(array(tuple(pick(["", "r", "s", "t"]), pick(["a", "b", "c"])), { min: 1, max: 32 }), (items) => {
    const handled = items.map(([runId, agentId]) => ({ runId, agentId }));
    const steeredRunIds = ["s", "r", "r", "", null, "missing", "t"];
    const message = {
      id: "m",
      author: { type: "person" },
      meta: { steeredRunIds },
      receipts: { handled },
    } as unknown as Message;
    const state = seedSteerMessages(emptySteer, "c", [message]);
    expect(state.seeded.m?.runs).toEqual(
      steeredRunIds
        .filter((id) => typeof id === "string")
        .map((runId) => ({ runId, agentId: handled.find((h) => h.runId === runId)?.agentId ?? null })),
    );
    expect(seedSteerMessages(state, "c", [message])).toBe(state);
  });
});

test("315439b3c5: refusing any subset removes its guesses once and preserves confirmed receipts", () => {
  const agentIds = ["a", "b", "c"];
  for (const threadId of [null, "root"])
    for (let mask = 0; mask < 8; mask++) {
      const request = { ...ids, threadId: threadId ?? ids.messageId, agentIds };
      const notices = agentIds
        .filter((_, i) => mask & (1 << i))
        .map((agentId) => ({ agentId, threadId, messageId: ids.messageId }));
      const remaining = agentIds.filter((_, i) => !(mask & (1 << i)));
      const all = expectReplies(start, request, 42);
      const subset = expectReplies(start, { ...request, agentIds: remaining }, 42);
      const after = unavailableReplies(all, "c", notices);
      expect(after).toEqual(subset);
      expect(expectReplies(start, request, 42, notices)).toEqual(subset);
      expect(after.streams.finished).toBe(all.streams.finished);
      const again = unavailableReplies(after, "c", notices);
      expect(again.streams).toBe(after.streams);
      expect(again.receipts).toBe(after.receipts);
      const receipt = all.receipts.m;
      if (!receipt) throw Error("Missing guesses");
      const receipts = { m: { ...receipt, confirmed: true } };
      expect(unavailableReplies({ ...all, receipts }, "c", notices).receipts).toBe(receipts);
    }
});

test("315439b3c5: unrelated notices never enumerate runs or finished ids, even when slot keys collide", () => {
  const threadId = "b:root";
  const guessed = expectReplies(start, { ...ids, threadId, agentIds: ["a"] }, 0);
  const guard = {
    ownKeys(): never {
      throw Error("Unexpected scan");
    },
  };
  const streams = { runs: new Proxy(guessed.streams.runs, guard), finished: new Proxy({}, guard) };
  const notice = { threadId, agentId: "a", messageId: "m" };
  for (const other of [
    { ...notice, messageId: "older" },
    { ...notice, agentId: "a:b", threadId: "root" },
  ]) {
    const after = unavailableReplies({ ...guessed, streams }, "c", [other]);
    expect(after.streams).toBe(streams);
    expect(after.receipts).toBe(guessed.receipts);
  }
  const real = Object.fromEntries(
    Object.entries(guessed.streams.runs).map(([id, row]) => [id, { ...row, provisional: false }]),
  );
  expect(unavailableReplies({ ...guessed, streams: { ...streams, runs: real } }, "c", [notice]).streams.runs).toBe(
    real,
  );
});
