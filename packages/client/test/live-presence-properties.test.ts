import { expect, test } from "bun:test";
import type { AgentPresence, AiStatus } from "../src/api/types";
import { workPlaceNames } from "../src/lib/agent-work";
import { aiStateOf } from "../src/lib/no-ai";
import { agentFaceOf, agentMemberLine, isAgentOff, liveLine } from "../src/lib/presence";
import { rowLookup } from "../src/lib/row-lookup";
import {
  agentStateIn,
  agentWorkingIn,
  applyChannelEvent,
  botStateIn,
  dismissRun,
  emptyStreams,
  expectReply,
  firstWorkingRun,
  isQuiet,
  type LiveRun,
  type LiveStatus,
  type LiveWork,
  QUIET_AFTER_MS,
  runningAgents,
  runsAtWork,
  runsInChannel,
  type StreamsState,
} from "../src/realtime/streams";

const ids = { runId: "r", agentId: "a", channelId: "c", threadId: "t" };
const statuses: LiveStatus[] = ["thinking", "queued", "running", "waiting_approval", "failed", "done"];
const call = (running: boolean, held: boolean): LiveWork => ({
  kind: "call",
  id: "1",
  tool: "search",
  connector: null,
  detail: null,
  code: null,
  output: [],
  running,
  held,
});

test("every agent keeps its first active location and highest-ranked states in each snapshot", () => {
  for (const left of statuses)
    for (const right of statuses)
      for (const same of [true, false]) {
        const rows: LiveRun[] = [
          { ...ids, status: left },
          { ...ids, runId: "u", agentId: "other", status: "running" },
          { ...ids, runId: "v", channelId: same ? "c" : "d", status: right },
        ];
        const state: StreamsState = { runs: Object.fromEntries(rows.map((r) => [r.runId, r])), finished: {} };
        for (const snap of [state, dismissRun(state, "r"), state]) {
          const all = Object.values(snap.runs);
          const active = all.filter((r) => ["thinking", "queued", "running"].includes(r.status));
          expect(runningAgents(snap)).toEqual(new Set(active.map((r) => r.agentId)));
          for (const id of ["a", "other", "absent"]) {
            const first = active.find((r) => r.agentId === id);
            expect(firstWorkingRun(snap, id)).toBe(first);
            expect(agentWorkingIn(snap, id)).toBe(first?.channelId ?? null);
            for (const channel of [undefined, "c", "d", "missing"]) {
              const matches = (r: LiveRun) => r.agentId === id && (!channel || r.channelId === channel);
              const writing = active.some((r) => matches(r) && r.status === "running");
              const busy = active.some(matches);
              const asking = all.some((r) => matches(r) && r.status === "waiting_approval");
              expect(agentStateIn(snap, id, channel)).toBe(writing ? "writing" : busy ? "thinking" : "idle");
              expect(botStateIn(snap, id, channel)).toBe(
                asking ? "pedindo" : writing ? "trabalhando" : busy ? "pensando" : null,
              );
            }
          }
          for (const id of ["c", "d", "missing"]) {
            const expected = all.filter((r) => r.channelId === id);
            runsInChannel(snap, id).splice(0);
            expect(runsInChannel(snap, id)).toEqual(expected);
            expect(runsAtWork(snap, id)).toEqual(expected.filter((r) => r.status !== "failed"));
          }
        }
      }
});

test("only the last call controls held, quiet and working, across later steering entries", () => {
  for (const running of [true, false])
    for (const held of [true, false])
      for (const n of [0, 1, 16, 100]) {
        const work: LiveWork[] = [call(!running, !held), call(running, held)];
        for (let i = 0; i < n; i++) work.push({ kind: "steer", messageId: String(i) });
        const row: LiveRun = { ...ids, status: "thinking", work, lastEventAt: 0 };
        const state = { runs: { r: row }, finished: {} };
        expect(botStateIn(state, "a")).toBe(held ? "pedindo" : running ? "trabalhando" : "pensando");
        for (const delta of [-1, 0, 1]) expect(isQuiet(row, QUIET_AFTER_MS + delta)).toBe(!held && delta >= 0);
      }
});

test("2572994346 posts while any call runs preserve the row until the final reply", () => {
  for (const n of [1, 2, 5])
    for (const reverse of [false, true])
      for (const channelId of ["c", "other"]) {
        let state = applyChannelEvent(emptyStreams, { ...ids, type: "agent.run", status: "running" });
        const change = (i: number, tool: string | null) => {
          state = applyChannelEvent(state, { ...ids, type: "agent.tool", tool, toolUseId: String(i) });
        };
        const post = () =>
          applyChannelEvent(state, { type: "message.created", messageId: "posted", agentRunId: "r", channelId });
        for (let i = 0; i < n; i++) {
          change(i, "create_card");
          expect(post()).toBe(state);
        }
        // A start settles the preceding call. Its delayed end must not settle the newer one.
        for (let i = 0; i < n - 1; i++) {
          change(reverse ? n - 2 - i : i, null);
          expect(post()).toBe(state);
          expect(agentStateIn(state, "a")).toBe("thinking");
        }
        change(n - 1, null);
        expect(agentStateIn(post(), "a")).toBe("idle");
        expect(agentStateIn(state, "a")).toBe("thinking");
      }
});

test("694fe2e65c a flat idle or finish clears only that agent's pending guesses in the conversation", () => {
  for (const n of [1, 2, 8])
    for (const finish of [false, true]) {
      let state = emptyStreams;
      for (const agentId of ["a", "b"])
        for (const channelId of ["c", "d"])
          for (let i = 0; i < n; i++) state = expectReply(state, { agentId, channelId, threadId: channelId + i });
      const flat = { ...ids, threadId: "" };
      const next = applyChannelEvent(
        state,
        finish ? { ...flat, type: "run.finished", status: "done" } : { ...flat, type: "agent.idle" },
      );
      expect(Object.values(next.runs)).toEqual(
        Object.values(state.runs).filter((r) => r.agentId !== "a" || r.channelId !== "c"),
      );
      expect(agentWorkingIn(next, "a")).toBe("d");
    }
});

test("d2a602b5cd 939250e6dc active agents stay visible except on hold and work takes priority over an unexpired line", () => {
  const faces: AgentPresence[] = ["online", "busy", "out", "offline", "away"];
  for (const presence of faces)
    for (const ai of ["no_ai", "waiting", "ready"] as const) {
      const face = agentFaceOf({ presence }, ai, true);
      expect(isAgentOff(face.presence)).toBe(presence === "offline");
      expect(face.noAi).toBe(false);
      const line = { until: new Date(100).toISOString() };
      for (const time of [0, 99, 100, 101])
        for (const work of [null, "work"]) {
          const own = liveLine(line, time);
          expect(agentMemberLine(work, own, "out")).toEqual(work ? { work } : time < 100 ? { line } : { why: "out" });
        }
    }
});

test("query lookups preserve first and last matches across the scan threshold and replacement lists", () => {
  const first = rowLookup<{ id: string }>((r) => r.id, "first");
  const last = rowLookup<{ id: string }>((r) => r.id, "last");
  const key = (r: { id: string }) => (r.id === "3" ? undefined : r.id);
  const lazyFirst = rowLookup(key, "first", { onReuse: true });
  const lazyLast = rowLookup(key, "last", { onReuse: true });
  for (const n of [0, 1, 23, 24, 25, 100]) {
    const rows = Array.from({ length: n }, (_, i) => ({ id: String(i % 5), name: String(i) }));
    for (const list of [rows, [...rows].reverse(), rows]) {
      const ai: AiStatus = {
        any: true,
        agents: list.map((r) => ({ agentId: r.id, state: Number(r.name) % 2 ? "ready" : "no_ai" })),
      };
      const names = workPlaceNames(new Map(), list);
      for (const id of ["0", "1", "3", "missing"]) {
        const found = list.find((r) => r.id === id);
        expect(first(list, id)).toBe(found);
        for (let visit = 0; visit < 2; visit++) {
          expect(lazyFirst(list, id)).toBe(list.find((r) => key(r) === id));
          expect(lazyLast(list, id)).toBe(list.filter((r) => key(r) === id).at(-1));
        }
        expect(last(list, id)).toBe(list.filter((r) => r.id === id).at(-1));
        expect(names.channelName(id)).toBe(found?.name);
        expect(aiStateOf(ai, id)).toBe(ai.agents.find((r) => r.agentId === id)?.state);
      }
    }
  }
});

test("call endings and output select their own targets in restored histories with repeated or unknown ids", () => {
  for (let mask = 0; mask < 16; mask++)
    for (const id of [undefined, "", "0", "1", "unknown"]) {
      const work: LiveWork[] = [];
      for (let i = 0; i < 4; i++) {
        const row = call(Boolean(mask & (1 << i)), false);
        if (row.kind === "call") work.push({ ...row, id: String(i % 2) });
        work.push({ kind: "steer", messageId: String(i) });
      }
      const row: LiveRun = { ...ids, status: "thinking", work };
      const state = { runs: { r: row }, finished: {} };
      const before = structuredClone(state);
      const named = id && work.some((w) => w.kind === "call" && w.id === id);
      const done = applyChannelEvent(state, { ...ids, type: "agent.tool", tool: null, toolUseId: id, failed: true });
      const output = applyChannelEvent(state, {
        ...ids,
        type: "agent.tool.output",
        toolUseId: id,
        stream: "stdout",
        text: "A",
      });
      let ended = -1,
        written = -1;
      for (const [index, w] of work.entries()) {
        if (w.kind !== "call") continue;
        if (w.running && (!named || w.id === id)) ended = index;
        if (id ? w.id === id : w.running) written = index;
      }
      expect(done.runs.r?.work).toEqual(work.map((w, i) => (i === ended ? { ...w, running: false, failed: true } : w)));
      expect(output.runs.r?.work).toEqual(
        work.map((w, i) => (i === written ? { ...w, output: [{ stream: "stdout", text: "A" }] } : w)),
      );
      expect(state).toEqual(before);
    }
});
