import { expect, test } from "bun:test";
import type { OpenConsult, RunConsultation } from "../src/api/types";
import { barEntries, consultDetails, turnAtWork } from "../src/lib/activity";
import {
  asExchanges,
  buildConsultationTree,
  consultationIndex,
  consultLineKey,
  consultLineState,
  consultPairSummary,
  EXCHANGE_GAP_MS,
  exchangeIds,
  firstLoadedOfRun,
  groupsByRun,
  subtreeConsultations,
} from "../src/lib/consult-group";
import { CONSULT_SUBJECT_CHARS, consultSubject } from "../src/lib/consultations";
import { applyConsultEvent, type ConsultsState, consultsIn, reconcileConsults } from "../src/realtime/consults";
import type { LiveRun } from "../src/realtime/streams";

const pair = { channelId: "room", threadId: "thread", runId: "run", agentId: "Ada", consultedAgentId: "Theo" };
const asked = (consultationId: string) => ({
  ...pair,
  type: "agent.consulting" as const,
  consultationId,
  kind: "note" as const,
});
const answer = (id: string) => ({ ...asked(id), type: "agent.consulted" as const, status: "answered" as const });
const seed = (consultationId: string): OpenConsult & { consultationId: string } => ({
  ...pair,
  consultationId,
  since: new Date(100).toISOString(),
  kind: "note",
});
const ids = (s: ConsultsState) =>
  consultsIn(s, "room", 200)
    .map((c) => c.consultationId)
    .sort();
const row = (id: string, parentConsultationId: string | null = null): RunConsultation => ({
  ...pair,
  id,
  parentConsultationId,
  status: "open",
  createdAt: new Date(100).toISOString(),
  answeredAt: null,
  expiresAt: new Date(800).toISOString(),
  consultedRunId: `target-${id}`,
  waiting: null,
  question: "Which?",
  answer: null,
});

// 02a8ab694d, bd0e721169. A reconnect is a snapshot of individual handoffs, including siblings with the same target.
test("every subset of parallel questions survives an authoritative reconnect in either order", () => {
  const keys = ["a", "b", "c", "d", "e"];
  for (let mask = 0; mask < 32; mask++) {
    const keep = keys.filter((_, i) => mask & (1 << i));
    for (const order of [keep, [...keep].reverse()]) {
      const live = keys.reduce<ConsultsState>((s, id) => applyConsultEvent(s, asked(id), 100), {});
      for (const before of [{}, live]) {
        const after = reconcileConsults(before, "room", order.map(seed), 120, 160);
        expect(ids(after)).toEqual(keep);
        expect(ids(reconcileConsults(after, "room", order.map(seed), 170, 180))).toEqual(keep);
      }
    }
  }
});

test("replayed starts never undo an answer, reset the clock or forget a wake", () => {
  for (const id of ["a", "run", "constructor", "__proto__"]) {
    const first = applyConsultEvent({}, asked(id), 100);
    const wake = { type: "agent.run.wait_message", outcome: "woke", runId: "run" };
    const awake = applyConsultEvent(first, wake, 110);
    const again = applyConsultEvent(awake, asked(id), 120);
    expect(consultsIn(again, "room", 121)).toMatchObject([{ since: 100, woke: true }]);
    const done = applyConsultEvent(again, answer(id), 130);
    const replay = applyConsultEvent(done, asked(id), 140);
    expect(consultsIn(replay, "room", 141)).toMatchObject([{ status: "answered", since: 100 }]);
  }
});

test("a stale snapshot cannot claim a different channel or suppress a later sibling", () => {
  const initial = applyConsultEvent(applyConsultEvent({}, asked("a"), 100), answer("a"), 110);
  for (const id of ["b", "c"]) {
    const next = applyConsultEvent(initial, asked(id), 150);
    const result = reconcileConsults(
      next,
      "room",
      [seed("a"), { ...seed("foreign"), channelId: "elsewhere" }],
      135,
      160,
    );
    expect(ids(result)).toEqual(["a", id]);
    expect(consultsIn(result, "elsewhere", 170)).toHaveLength(0);
    expect(ids(reconcileConsults(initial, "room", [seed(id)], 130, 160))).toEqual(["a", id]);
  }
});

// 2bf232f45a, bd0e721169. Dropping replies never removes questions still out or mutates another subscriber's snapshot.
test("all ways of continuing a run clear just the returned consultations", () => {
  const starts = ["a", "b", "c", "d", "e"];
  for (let mask = 0; mask < 32; mask++) {
    const returned = starts.filter((_, i) => mask & (1 << i));
    const open = starts.filter((k) => !returned.includes(k));
    let state = starts.reduce<ConsultsState>((s, id) => applyConsultEvent(s, asked(id), 100), {});
    for (const id of returned) state = applyConsultEvent(state, answer(id), 120);
    const original = structuredClone(state);
    for (const event of [
      { type: "agent.delta", ...pair },
      { type: "agent.typing", ...pair },
      { type: "agent.tool", ...pair, tool: "load_skill" },
      { type: "run.canceled", runId: "run" },
      { type: "message.created", channelId: "room", messageId: "m", agentRunId: "run" },
    ]) {
      const next = applyConsultEvent(state, event, 180);
      expect(ids(next)).toEqual(open);
      if (!returned.length) expect(next).toBe(state);
      expect(state).toEqual(original);
    }
  }
});

// 8ed3ed764e. A card for another run of the same agent never belongs to this handoff.
test("a consultation's own target run determines its wait and approval", () => {
  for (const list of [[row("a"), row("b")], [row("b"), row("a")], [row("b")], []]) {
    const detail = consultDetails(
      asked("a"),
      list,
      (_agent, run) => (run === "target-a" ? null : "approval"),
      () => "reading",
    );
    const present = list.some((r) => r.id === "a");
    expect(detail.toRun).toBe(present ? "target-a" : null);
    expect(detail.yours).toBeNull();
    expect(detail.id).toBe(present ? "a" : undefined);
  }
});

// 5e35624923. Another active turn or a wake takes priority over an outstanding question, never over a reply.
test("working-line precedence across simultaneous turns agrees with the direct definition", () => {
  const states = ["failed", "thinking", "queued", "running", "waiting_approval"] as const;
  for (const first of states)
    for (const second of states)
      for (const sibling of [true, false])
        for (const woke of [true, false]) {
          const runs: LiveRun[] = [
            { ...pair, status: first },
            { ...pair, runId: "other", agentId: sibling ? "Ada" : "Bia", status: second },
          ];
          for (const status of ["asking", "answered"] as const) {
            const c = { ...asked("a"), since: 100, at: 100, status, woke };
            const entries = barEntries(
              runs,
              [],
              (id) => id,
              (id) => id,
              [c],
            );
            const other = runs.some(
              (r) =>
                r.agentId === c.agentId &&
                (r.runId !== c.runId || woke) &&
                ["thinking", "queued", "running"].includes(r.status),
            );
            expect(entries.some((e) => e.id === "Ada" && e.consult)).toBe(
              first !== "failed" && (status === "answered" || !other),
            );
            expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length);
          }
        }
});

// All directed parent assignments on four nodes, including self links, cycles and missing roots.
test("subtrees preserve source order and forest totals account for each consultation once", () => {
  const ids = ["0", "1", "2", "3"];
  for (let code = 0; code < 6 ** 4; code++) {
    const list = ids.map((id, i) => row(id, [null, ...ids, "missing"][Math.floor(code / 6 ** i) % 6]));
    for (const root of ids) {
      const reached = list.filter((c) => {
        let next: string | null | undefined = c.id;
        for (let i = 0; i < list.length && next; i++) {
          if (next === root) return true;
          next = list.find((r) => r.id === next)?.parentConsultationId;
        }
        return false;
      });
      expect(subtreeConsultations([{ id: root }], list)).toEqual(reached);
    }
    expect(buildConsultationTree(list).reduce((n, r) => n + r.totalCount, 0)).toBe(list.length);
  }
});

// af19b06870, 2a7e1d6eaf, 02a8ab694d. The row and dialog agree even when the agents trade places.
test("an exchange never bridges separate parents or an expired gap via a nested question", () => {
  const start = { ...row("start"), status: "answered" as const, answeredAt: new Date(100).toISOString() };
  for (const parent of [null, "p", "q"])
    for (const gap of [-1, 0, 1]) {
      const back = {
        ...row("back", parent),
        runId: "reply",
        agentId: "Theo",
        consultedAgentId: "Ada",
        createdAt: new Date(100 + EXCHANGE_GAP_MS + gap).toISOString(),
      };
      const nested = { ...row("nested", parent === "p" ? "q" : "p"), createdAt: new Date(101).toISOString() };
      const list = [back, nested, { ...start, parentConsultationId: parent }];
      expect(exchangeIds(list, "back")).toEqual(gap > 0 ? ["back"] : ["start", "back"]);
      expect(exchangeIds(list, "nested")).toEqual(["nested"]);
    }
});

test("reconnect treats all run identifiers as data", () => {
  for (const runId of ["run", "constructor", "__proto__", "valueOf"]) {
    const next = reconcileConsults({}, "room", [{ ...seed("a"), runId }], 110, 120);
    expect(ids(next)).toEqual(["a"]);
    expect(Object.hasOwn(next, runId)).toBe(true);
  }
});

// 7f275a5e40, 5117fe8768. A single real active turn owns the clock, independent of placeholder arrival.
test("the clock identifies exactly one real turn through stale, waiting and provisional neighbours", () => {
  for (const status of ["running", "thinking", "queued"] as const) {
    const real: LiveRun = { ...pair, status };
    const entries = barEntries(
      [real],
      [],
      (x) => x,
      (x) => x,
    );
    for (const other of [
      { ...real, provisional: true },
      { ...real, status: "failed" as const },
      { ...real, status: "waiting_approval" as const },
      real,
    ]) {
      const sibling = { ...other, runId: "other" };
      for (const runs of [
        [sibling, real],
        [real, sibling],
      ])
        expect(turnAtWork(entries, runs)).toBe(other === real ? undefined : real);
    }
  }
});

// 0bba7d20c0. Rows must agree with the source query and not keep stale replies from the prior snapshot.
test("every row shares one lookup per query and resolves the original run and newest helping question", () => {
  for (let size = 1; size <= 24; size++) {
    const list = Array.from({ length: size }, (_, i) => ({
      ...row(String(i), i % 4 === 2 ? "0" : null),
      runId: `r${i}`,
      createdAt: new Date(i).toISOString(),
      consultedRunId: `helper${i % 3}`,
    })).reverse();
    const index = consultationIndex(list);
    expect(consultationIndex(list)).toBe(index);
    expect(index.exchanges).toEqual(asExchanges(list));
    expect(index.byRun).toEqual(groupsByRun(index.exchanges));
    expect(index.byRun.size).toBe(1);
    expect(index.topIds).toEqual(new Set(list.filter((c) => !c.parentConsultationId).map((c) => c.id)));
    for (const c of list) {
      expect(index.byId.get(c.id)).toBe(c);
      expect(index.helping.get(c.consultedRunId)).toBe(list.find((r) => r.consultedRunId === c.consultedRunId));
    }
    const refreshed = consultationIndex(list.slice(1));
    expect(refreshed.byId.has(String(size - 1))).toBe(false);
    expect(index.byId.size).toBe(size);
  }
});

test("indexed first replies agree with a stable chronological sort on every split and tie", () => {
  for (let code = 0; code < 3 ** 5; code++) {
    const messages = Array.from({ length: 5 }, (_, i) => ({
      id: String(i),
      agentRunId: i === 3 ? null : i % 2 ? "b" : "a",
      createdAt: new Date(Math.floor(code / 3 ** i) % 3).toISOString(),
    }));
    const firstOfRun = (rows: typeof messages, runId: string) =>
      rows.filter((m) => m.agentRunId === runId).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0]
        ?.id ?? null;
    for (let i = 0; i <= messages.length; i++) {
      const channel = messages.slice(0, i);
      const thread = messages.slice(i);
      for (const id of ["a", "b", "absent"]) {
        expect(firstLoadedOfRun(id, channel, thread)).toBe(firstOfRun(messages, id));
        expect(firstLoadedOfRun(id, thread, channel)).toBe(firstOfRun([...thread, ...channel], id));
      }
    }
  }
});

test("closed summaries count exactly the loaded descendants even beside saved cards", () => {
  const saved = { ...row("old"), createdAt: null, status: "answered" as const };
  const root = { ...row("r"), status: "answered" as const };
  expect(consultPairSummary([saved]).subtree).toEqual([]);
  for (let n = 1; n < 40; n++) {
    const list = [
      root,
      ...Array.from({ length: n }, (_, i) => ({
        ...row(String(i), "r"),
        usage: { tokens: i, inputTokens: i, outputTokens: 0, calls: 1, costUsd: null },
      })),
    ];
    for (const ordered of [list, [...list].reverse()]) {
      const summary = consultPairSummary([root, saved], ordered);
      expect(summary).toEqual({ subtree: ordered, nestedCount: n, totalTokens: (n * (n - 1)) / 2, live: true });
      expect(consultPairSummary([root], [root]).live).toBe(false);
    }
  }
});

// 929fd19a88. Neither a relay header nor subsequent instructions belong to the subject.
test("subjects retain a complete Unicode prefix of the first sentence within the line limit", () => {
  for (const prefix of ["", "## Title\n\n", "[@ada mentioned you in #general so it reaches you here]\n"])
    for (const word of ["a", "🚀", "東京", "não "])
      for (const size of [1, 29, 30, 39, 40, 59, 60, 61, 119, 120, 121])
        for (const stop of ["?", "!", "…", ".", ""]) {
          const first = word.repeat(size).trim() + stop;
          const subject = consultSubject(`${prefix + first + (stop ? " More instructions." : "")}\n- Private details`);
          expect(subject.length).toBeLessThanOrEqual(CONSULT_SUBJECT_CHARS);
          expect(subject).not.toMatch(/[\uD800-\uDFFF]/u);
          if (first.length <= CONSULT_SUBJECT_CHARS) expect(subject).toBe(first);
          else {
            expect(subject).toEndWith("…");
            expect(first.startsWith(subject.slice(0, -1))).toBe(true);
          }
        }
});

// 382f884a53. The consulted agent works on a question or note until its exact expiry boundary.
test("the consulted side never inherits the asking agent's verb", () => {
  for (const kind of ["question", "note"] as const)
    for (const deadline of [1, 100, 99999]) {
      const c = { ...row("a"), kind, expiresAt: new Date(deadline).toISOString() };
      for (const offset of [-1, 0, 1]) {
        expect(consultLineKey(consultLineState(c, deadline + offset), c)).toBe(
          offset > 0 ? "chat.consultation.expired" : "chat.consultGroup.working",
        );
      }
    }
});
