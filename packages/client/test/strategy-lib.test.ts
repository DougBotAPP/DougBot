import { describe, expect, test } from "bun:test";
import type { AgentAction, StrategyChange, StrategyView } from "../src";
import { strategyChangeOf, swapAct, swapLook, swapState, wholeMoney } from "../src/lib/strategy";

const CHANGE: StrategyChange = {
  about: "Padaria Sol",
  headline: "Público novo",
  why: "",
  by: "Ana",
  previous: { headline: "Remarketing", since: "2026-12-02T12:00:00.000Z" },
  parts: [],
};
const action = (over: Partial<AgentAction> = {}) =>
  ({
    id: "a1",
    kind: "strategy.changed",
    target: { type: "memory", id: "v2" },
    params: { change: CHANGE },
    createdAt: "2026-12-15T12:00:00.000Z",
    undoableUntil: "2026-12-22T12:00:00.000Z",
    undoneAt: null,
    ...over,
  }) as AgentAction;
const version = (id: string, since: string, until: string | null = null) => ({
  id,
  headline: id,
  parts: [],
  why: "",
  by: null,
  since,
  until,
  endedBecause: "",
});
const live = (current: StrategyView["current"], history: StrategyView["history"] = []): StrategyView[] => [
  { key: "padaria sol", about: "padaria sol", current, history },
];

describe("strategy cards", () => {
  test("a swap, a detail, the first one", () => {
    expect(swapLook(CHANGE)).toBe("swap");
    expect(swapLook({ ...CHANGE, previous: null })).toBe("first");
    const same = { ...CHANGE, previous: { headline: CHANGE.headline, since: "" } };
    expect(swapLook({ ...same, parts: [{ label: "Verba", before: "1", after: "2" }] })).toBe("parts");
  });

  test("where it stands: a list read before the swap never says it is over", () => {
    const swap = { action: action(), change: CHANGE };
    expect(swapState(swap, undefined)).toEqual({ kind: "now" });
    expect(swapState(swap, live(version("v1", "2026-12-02T12:00:00.000Z")))).toEqual({ kind: "now" });
    expect(swapState(swap, live(version("v2", "2026-12-15T12:00:00.000Z")))).toEqual({ kind: "now" });
    const later = "2026-12-20T12:00:00.000Z";
    const past = { kind: "past", until: later } as const;
    expect(swapState(swap, live(version("v3", later), [version("v2", "2026-12-15T12:00:00.000Z", later)]))).toEqual(
      past,
    );
    // Out of the history the server sends.
    expect(swapState(swap, live(version("v3", later)))).toEqual(past);
    expect(swapState({ action: action({ undoneAt: later }), change: CHANGE }, undefined)).toEqual({ kind: "undone" });
  });

  test("Desfazer, then Refazer, while the time lasts", () => {
    const swap = { action: action(), change: CHANGE };
    const [within, after] = [Date.parse("2026-12-16T00:00:00Z"), Date.parse("2026-12-30T00:00:00Z")];
    expect(swapAct(swap, { kind: "now" }, within)).toBe("undo");
    expect(swapAct(swap, { kind: "undone" }, within)).toBe("redo");
    expect(swapAct(swap, { kind: "now" }, after)).toBeNull();
    expect(swapAct(swap, { kind: "past", until: "" }, within)).toBeNull();
  });

  test("a receipt of anything else is no strategy, and money stays whole", () => {
    for (const change of [undefined, "x", [], {}, { about: "A" }])
      expect(strategyChangeOf({ params: { change } as never })).toBeNull();
    expect(wholeMoney("de R$ 38 a € 61 em 7 dias")).toBe("de R$ 38 a € 61 em 7 dias");
  });
});
