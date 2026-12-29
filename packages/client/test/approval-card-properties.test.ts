import { expect, test } from "bun:test";
import { array, forAll, int, pick, record } from "@dougbot/ui/testing/property";
import { QueryClient } from "@tanstack/react-query";
import { seedCards } from "../src/api/cards-seed";
import { cacheApproval } from "../src/api/feature-queries";
import { keys } from "../src/api/keys";
import type { Approval } from "../src/api/types";
import {
  approvalCardItems,
  approvalCards,
  approvalIndex,
  approvalLine,
  approvalLines,
  approvalRuns,
  approveAllScope,
  approveAlwaysAlso,
  approveAlwaysOn,
  byAsked,
  digestCounts,
  digestGroups,
  listedApprovals,
  runKeys,
  workApproval,
} from "../src/lib/approval-card";

const time = (n: number) => new Date(2_000_000_000_000 + n).toISOString();
function ask(id: string, more: Partial<Approval> = {}): Approval {
  return {
    id,
    runId: "A",
    agentId: "Ada",
    channelId: "c",
    threadId: null,
    messageId: "m",
    tool: "read",
    scope: "read",
    title: "Read",
    detail: "",
    params: {},
    status: "pending",
    expiresAt: time(100),
    createdAt: time(0),
    decidedByUserId: null,
    decidedAt: null,
    reason: null,
    canDecide: true,
    ...more,
  };
}

const states: Partial<Approval>[] = [
  {},
  { status: "refused", decidedAt: time(4) },
  { status: "expired" },
  { status: "canceled" },
  { status: "approved", decidedAt: time(1) },
  { status: "approved", executedAt: time(2) },
  { status: "approved", executedAt: time(3), result: { ok: true, text: "done" } },
  { status: "approved", result: { ok: false, text: "skipped" } },
  { runId: null },
  { runAt: time(1) },
  {
    status: "approved",
    tool: "google_docs_edit",
    preview: { target: { kind: "google_doc", title: "Doc", url: null, account: null }, changes: [] },
  },
];

// bef3b1224c, a04fc605f9, e9b9b2366e. Specify the set of blockers directly, independent of the index.
function checkLine(card: Approval[]) {
  const sorted = [...card].sort(byAsked);
  const actual = approvalLine(card);
  expect([...actual.keys()]).toEqual(sorted.map((a) => a.id));
  const active = sorted.filter((a) => a.runId && !a.runAt);
  const ready = (a: Approval) => a.status === "approved" && !a.executedAt && !a.result;
  for (const [i, a] of sorted.entries()) {
    const place = actual.get(a.id);
    let waitsOn: Approval | null = null,
      freeSince: string | null = null;
    if (active.includes(a) && ready(a)) {
      const first = active.find((b) => b.runId === a.runId && ready(b));
      const before = active.slice(0, first ? active.indexOf(first) : 0);
      const related = active.filter((b) => b.runId === a.runId || before.includes(b));
      waitsOn =
        related.find((b) =>
          b.runId === a.runId
            ? b.status === "pending"
            : !a.preview && (b.status === "pending" || (b.status === "approved" && !b.result)),
        ) ?? null;
      if (!waitsOn) {
        const end = related.flatMap((b) => {
          if (b.status === "pending" || (b.status === "approved" && !b.result)) return [];
          if (b.status === "approved" && b.executedAt) return [b.executedAt];
          return [b.decidedAt ?? (b.status === "expired" ? b.expiresAt : b.createdAt)];
        });
        freeSince = [a.decidedAt ?? a.createdAt, ...end].sort().at(-1) ?? null;
      }
    }
    expect(place).toEqual({
      position: i + 1,
      count: card.length,
      waitsOn,
      waitsOnAt: waitsOn ? sorted.indexOf(waitsOn) + 1 : null,
      freeSince,
    });
    expect(place?.waitsOn).toBe(waitsOn);
  }
}

test("the first blocker, its position and the latest settlement agree for every three-request order and interleaved runs", () => {
  for (const a of states)
    for (const b of states)
      for (const c of states)
        for (const runs of ["AAA", "ABA", "ABB", "ABC", "AAB"]) {
          const card = [a, b, c].map((state, i) => ask(String(i), { runId: runs.charAt(i), ...state }));
          checkLine(card.reverse());
        }
});

test("finding every blocker and settlement reads a bounded number of fields per request", () => {
  for (const n of [100, 500]) {
    let count = 0;
    const card = Array.from({ length: n }, (_, i) => ask(String(i), { status: "approved", createdAt: time(i) }));
    for (const a of card)
      Object.defineProperty(a, "runId", {
        get() {
          count++;
          return "one";
        },
      });
    expect(approvalLine(card).size).toBe(n);
    expect(count).toBeLessThan(n * 16);
  }
});

test("standalone requests never join cards whose message happens to share their id", () => {
  for (const id of ["one", "constructor", "__proto__", ""]) {
    const alone = ask(id, { messageId: null });
    const grouped = ask("other", { messageId: id, createdAt: time(1), runId: "other", status: "approved" });
    for (const list of [
      [alone, grouped],
      [grouped, alone],
    ]) {
      expect(approvalCards(list)).toEqual([[alone], [grouped]]);
      expect(approvalLines(list).get("other")?.waitsOn).toBeNull();
    }
  }
});

// b340517b64, ca73c3730c. Repeating a rule must leave other agents, connections and writes alone.
test("one always offer per agent and rule, with only matching permitted requests in its scope", () => {
  const rule = { tool: "sql", actions: ["read"] };
  const first = ask("a", { approveAlways: rule });
  for (const change of [
    {},
    { agentId: "second" },
    { connectorAccount: "two" },
    { tool: "custom" },
    { canDecide: false },
    { approveAlways: null },
    { approveAlways: { ...rule, actions: ["write"] } },
    { status: "approved" as const },
  ]) {
    const another = ask("b", { approveAlways: rule, ...change });
    const same = Object.keys(change).length === 0;
    const card = [first, another, ask("c", { approveAlways: rule })];
    expect(approveAlwaysAlso(card, first)).toEqual(same ? ["b", "c"] : ["c"]);
    expect([...approveAlwaysOn(card)]).toEqual("agentId" in change || change.approveAlways ? ["a", "b"] : ["a"]);
    expect(approvalRuns(card).flat()).toEqual(card);
    if (same) expect(runKeys(approvalRuns(card))).toEqual(runKeys(approvalRuns(card.slice(1))));
    else if ("canDecide" in change) expect(approvalRuns(card)).toHaveLength(1);
    else expect(approvalRuns(card).every((run) => run.length === 1)).toBeTrue();
  }
});

// 99db1648d2, 35e1e7925d. Only the server marks routine calls. A single one stays separate.
test("the digest partitions waiting requests at the exact expiration boundary", () => {
  for (const now of [0, 1, 2, 3])
    for (let flags = 0; flags < 256; flags++) {
      const card = Array.from({ length: 4 }, (_, i) =>
        ask(String(i), {
          expiresAt: time(i),
          routine: Boolean(flags & (1 << i)),
          canDecide: Boolean(flags & (16 << i)),
        }),
      );
      const waiting = card.slice(now + 1);
      const routine = waiting.filter((a) => a.routine && a.canDecide);
      if (routine.length === 1) routine.length = 0;
      expect(digestGroups(card, Date.parse(time(now))).routine).toEqual(routine);
      expect(digestCounts(card, Date.parse(time(now)))).toEqual({
        waiting: waiting.length,
        routine: routine.length,
        careful: waiting.length - routine.length,
      });
      expect(approveAllScope(card, Date.parse(time(now))).ids).toEqual(
        waiting.filter((a) => a.canDecide).map((a) => a.id),
      );
    }
});

// 75dea5ed19, 36ef7e6fcd. A message response can arrive behind the decision event.
test("an older message page cannot reopen an approval or remove a finished result", () => {
  for (const status of ["approved", "refused", "expired", "canceled"] as const) {
    const done = ask("a", {
      status,
      canDecide: false,
      result: status === "approved" ? { ok: true, text: "done" } : null,
    });
    for (const stale of [ask("a"), ...(status === "approved" ? [ask("a", { status, canDecide: false })] : [])]) {
      for (const reversed of [true, false]) {
        const qc = new QueryClient();
        const seed = () =>
          seedCards(qc, "o", { artifacts: [], choices: [], polls: [], blocks: [], approvals: [stale] });
        if (reversed) seed();
        cacheApproval(qc, "o", done);
        if (!reversed) seed();
        expect(qc.getQueryData(keys.approval("o", "a"))).toEqual(done);
        qc.clear();
      }
    }
  }
});

// 5f9c2b7752. The latest page wins overlaps, an older card contributes missing rows.
test("first and repeated lookups agree with the whole list for duplicate ids, separate caches and legacy cards", () => {
  for (const n of [1, 10, 120]) {
    const list = Array.from({ length: n }, (_, i) =>
      ask(String(i), { messageId: i % 2 ? "m" : "b", createdAt: time(i) }),
    );
    const dup = list.map((a) => ({ ...a, canDecide: false }));
    const ids = ["missing", "0", ...list.map((a) => a.id).reverse(), "0"];
    for (const rows of [[...list, ...dup], [...dup, ...list], []]) {
      const index = approvalIndex(rows);
      for (const id of ids) expect(index.get(id)).toBe(rows.find((a) => a.id === id));
      expect(listedApprovals(rows, ids)).toEqual(ids.flatMap((id) => rows.find((a) => a.id === id) ?? []));
      for (const target of ["m", "b", "m", "old"])
        for (const first of [undefined, rows[0], ask("old", { messageId: null })]) {
          const more = [...dup, ask("prior", { messageId: target })];
          const expected = approvalCardItems([...rows, ...more], target, first);
          const result = index.card(target, first, more);
          expect(result.length).toBe(expected.length);
          expect(result.every((item, i) => item === expected[i])).toBeTrue();
          result.reverse();
        }
    }
  }
});

test("a work switching to a different run never keeps the prior run's approval", () => {
  for (const a of states) {
    const old = ask("old", { ...a, runId: "old-run" });
    const current = ask("current", { runId: "current-run" });
    for (const list of [[old, current], [current, old], [old]]) {
      expect(workApproval(list, "current-run", "old", Date.parse(time(0)))).toBe(
        list.includes(current) ? current : null,
      );
      expect(workApproval(list, "old-run", "old", Date.parse(time(0)))).toBe(old);
    }
  }
});

test("many work lines sharing one page do not rescan all approvals per run", () => {
  let reads = 0;
  const list = Array.from({ length: 100 }, (_, i) => ({
    ...ask(String(i)),
    get runId() {
      reads++;
      return String(i);
    },
  }));
  for (const item of list) expect(workApproval(list, item.id, null, Date.parse(time(0)))).toBe(item);
  expect(reads).toBeLessThanOrEqual(list.length * 4);
});

test("first and cached work lookups follow the earliest permitted request at the current time", () => {
  const shape = record({
    runId: pick(["A", "B", null]),
    messageId: pick(["shown", "new", null]),
    canDecide: pick([true, false]),
    created: int(0, 3),
    expires: int(0, 5),
    status: pick(["pending", "pending", "refused"] as const),
  });
  forAll(array(shape, { max: 70 }), (rows) => {
    const list = rows.map(({ created, expires, ...row }, i) =>
      ask(String(i), { ...row, createdAt: time(created), expiresAt: time(expires) }),
    );
    for (const now of [1, 0, 3, 5])
      for (const runId of ["A", "B"])
        for (const hidden of [new Set(["shown"]), new Set<string>()]) {
          const matches = list
            .filter(
              (a) =>
                a.runId === runId &&
                a.messageId &&
                !hidden.has(a.messageId) &&
                a.status === "pending" &&
                a.canDecide &&
                a.expiresAt > time(now),
            )
            .sort(byAsked);
          expect(workApproval(list, runId, null, Date.parse(time(now)), hidden)).toBe(matches[0] ?? null);
        }
  });
});
