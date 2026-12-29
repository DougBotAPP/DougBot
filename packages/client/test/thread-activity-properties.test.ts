import { expect, test } from "bun:test";
import { array, bool, forAll, pick, tuple } from "@dougbot/ui/testing/property";
import { threadAuthor, threadFaces } from "../src/lib/threads";
import { type LiveRun, replyingUnder, runsInChannel, threadActivityIn } from "../src/realtime/streams";

const ids = ["old", "a=b", "a,b", "a\nb", "constructor", "__proto__", "🚀"];
const channels = ["one", "two"];

test("each channel's first live worker and ordered unique replies agree with independent scans", () => {
  forAll(
    array(
      tuple(
        pick(channels),
        pick(["", ...ids]),
        pick(ids),
        pick(["failed", "running", "thinking", "queued"] as const),
        bool,
        pick([undefined, true, false]),
      ),
      { min: 1, max: 70 },
    ),
    (inputs) => {
      const rows: LiveRun[] = inputs.map(([channelId, threadId, agentId, status, provisional, replyInThread], i) => ({
        runId: String(i),
        channelId,
        threadId,
        agentId,
        status,
        provisional,
        replyInThread,
      }));
      const state = { runs: Object.fromEntries(rows.map((r) => [r.runId, r])), finished: {} };
      for (const channel of channels) {
        const index = threadActivityIn(state, channel);
        runsInChannel(state, channel).reverse().pop();
        expect(threadActivityIn({ ...state }, channel)).toBe(index);
        const refreshed = threadActivityIn({ ...state, runs: {} }, channel);
        expect(refreshed.workers.size + refreshed.replying.size).toBe(0);
        expect(index.workers.has("")).toBe(false);
        for (const id of ids) {
          const working = rows.filter((r) => r.channelId === channel && r.threadId === id && r.status !== "failed");
          expect(index.workers.get(id)).toBe(working[0]?.agentId);
          const senders = working.filter((r) => !r.provisional && r.replyInThread !== false).map((r) => r.agentId);
          expect(index.replying.get(id) ?? []).toEqual([...new Set(senders)]);
        }
      }
    },
  );
});

test("idempotent replays preserve first appearance across duplicate agents, late roots and replies", () => {
  forAll(array(pick(ids), { min: 1, max: 60 }), (agents) => {
    const rows: LiveRun[] = agents.map((agentId, i) => ({
      runId: String(i),
      channelId: "c",
      threadId: "root",
      agentId,
      status: "running",
    }));
    const roots = new Set<string>(),
      lined = new Set<string>();
    expect(replyingUnder(rows, roots, lined).size).toBe(0);
    roots.add("root");
    expect(replyingUnder([...rows, ...rows], roots, lined).get("root")).toEqual([...new Set(agents)]);
    lined.add("root");
    expect(replyingUnder(rows, roots, lined).size).toBe(0);
  });
});

test("01da9348e9: a capped stack has one face per actor, apps never borrow a person's id", () => {
  forAll(
    array(tuple(pick(["person", "agent", "app"] as const), pick([null, "", ...ids])), { min: 1, max: 50 }),
    (entries) => {
      const people = entries.map(([type, id]) => ({ type, id }));
      const first = people.filter(
        ({ type, id }, pos) => id && type !== "app" && people.findIndex((p) => p.id === id && p.type === type) === pos,
      );
      for (const limit of [0, 2, 3, 4, Infinity]) expect(first.slice(0, limit)).toEqual(threadFaces(people, limit));
      for (const p of people) expect(threadAuthor(p).id).toBe(p.type === "app" ? "" : (p.id ?? ""));
    },
  );
});
