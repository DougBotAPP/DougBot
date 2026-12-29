import { expect, test } from "bun:test";
import { asExchanges, buildConsultationTree, exchangeIds, firstLoadedOfRun } from "../src/lib/consult-group";
import { byTime, ordered } from "../src/lib/message-order";
import { stopsMovedOn } from "../src/lib/work";

const instants = ["", ".0", ".000000", ".000001", ".00001", ".001", ".0010", ".001001", ".999999"];
const reply = (fraction: string, id: string, run: string, canceled = false) => ({
  author: { type: "agent" as const, id: "ada" },
  id,
  agentRunId: run,
  threadId: null,
  createdAt: `2026-01-02T03:04:05${fraction}Z`,
  meta: { canceled },
});

test("a run's first loaded reply keeps microseconds and preserves source order for equal instants", () => {
  for (const a of instants)
    for (const b of instants) {
      const one = reply(a, "x", "run"),
        two = reply(b, "y", "run");
      const expected = Number(a) <= Number(b) ? "x" : "y";
      expect(ordered([two, one])[0]?.id).toBe(expected);
      expect(firstLoadedOfRun("run", [one, two])).toBe(expected);
      expect(firstLoadedOfRun("run", [one], [two])).toBe(expected);
    }
});

test("only a strictly later reply from another run moves a stop on, at every UTC precision", () => {
  for (const a of instants)
    for (const b of instants) {
      const stop = reply(a, "stop", "old", true),
        next = reply(b, "reply", "new");
      for (const rows of [
        [stop, next],
        [next, stop],
        [stop, next, { ...stop, id: "other", agentRunId: "other", threadId: "private" }],
      ]) {
        expect(stopsMovedOn(rows).has("old")).toBe(Number(b) > Number(a));
      }
    }
});

test("reply, exchange and delegation order agree even when imported offsets tie to the millisecond", () => {
  const times = ["2026-01-02T03:04:05.000001Z", "2026-01-02T05:04:05.000002+02:00", "2026-01-02T03:04:05.000003Z"];
  const list = times.map((createdAt, i) => ({
    createdAt,
    id: String(i),
    runId: String(i),
    agentRunId: "a",
    agentId: "a",
    consultedAgentId: "b",
    consultedRunId: null,
    status: "open" as const,
    waiting: null,
    question: "?",
    answer: null,
    answeredAt: null,
    expiresAt: createdAt,
  }));
  for (const order of [list, list.toReversed(), [...list.slice(1), ...list.slice(0, 1)]]) {
    expect(ordered(order).map((q) => q.id)).toEqual(["0", "1", "2"]);
    expect(firstLoadedOfRun("a", order)).toBe("0");
    expect(exchangeIds(order, "1")).toEqual(["0", "1", "2"]);
    expect(asExchanges(order).map((q) => q.runId)).toEqual(["0", "0", "0"]);
    expect(buildConsultationTree(order).map((n) => n.item.id)).toEqual(["0", "1", "2"]);
  }
});

test("pending messages follow confirmed ones and equal instants sort by id across offsets", () => {
  for (const fraction of instants) {
    const earlier = reply(fraction, "a", "r");
    const same = { ...earlier, id: "b", createdAt: `2026-01-02T02:04:05${fraction}-01:00` };
    expect(byTime(earlier, same)).toBeLessThan(0);
    expect(byTime(same, earlier)).toBeGreaterThan(0);
    expect(byTime({ ...earlier, local: "pending" }, same)).toBeGreaterThan(0);
  }
});
