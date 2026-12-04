import { describe, expect, test } from "bun:test";
import { TODAY_PARTS_MAX, todaySummary } from "../../src/features/chats/today";

const none = { stopped: [], decisions: 0, changes: 0, working: 0 } as const;

describe("what Conversas' closed Hoje says (the owner, 4 December 2026)", () => {
  test("what stopped first, then the person's widgets that count something, in their order", () => {
    const s = todaySummary({
      ...none,
      shown: ["working", "decisions", "changes", "agenda"],
      stopped: ["Rosa parou"],
      decisions: 4,
      changes: 1,
      working: 2,
    });
    expect(s.parts).toEqual([
      { kind: "stopped", text: "Rosa parou" },
      { kind: "working", count: 2 },
      { kind: "decisions", count: 4 },
    ]);
    expect(s.parts.length).toBe(TODAY_PARTS_MAX);
  });

  test("only widgets the person shows and only counts above zero; nothing to say, no parts", () => {
    expect(todaySummary({ ...none, shown: ["agenda", "tasks"], decisions: 4 }).parts).toEqual([]);
    expect(todaySummary({ ...none, shown: ["decisions", "changes"], changes: 1 }).parts).toEqual([
      { kind: "changes", count: 1 },
    ]);
    expect(todaySummary({ ...none, shown: ["decisions"] })).toEqual({ parts: [], calls: false });
  });

  test("its dot calls (amber) when something stopped or a decision waits, not for work under way", () => {
    expect(todaySummary({ ...none, shown: ["decisions"], decisions: 1 }).calls).toBe(true);
    expect(todaySummary({ ...none, shown: [], stopped: ["O MacBook Air desconectou"] }).calls).toBe(true);
    expect(todaySummary({ ...none, shown: ["working", "changes"], working: 3, changes: 2 }).calls).toBe(false);
  });
});
