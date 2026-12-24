import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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

  test("open, what stopped is its row's to say: the line leaves it out and the dot still calls", () => {
    const s = todaySummary({
      ...none,
      shown: ["decisions"],
      stopped: ["Time Doug sem o material da casa"],
      decisions: 2,
      open: true,
    });
    expect(s).toEqual({ parts: [{ kind: "decisions", count: 2 }], calls: true });
    const strip = readFileSync(join(import.meta.dir, "../../src/features/chats/TodayStrip.tsx"), "utf8");
    // The card passes whether it is open, and with nothing else to say it is called "Hoje", never "nothing waits".
    expect(strip).toMatch(/working: new Set\(work\.map\(\(w\) => w\.agentId\)\)\.size,\s+open,/);
    expect(strip).toMatch(/open && stopped\.parts\.length > 0\s+\? t\("mobile\.time\.today"\)/);
  });

  test("its widgets run to the card's edges: a tile is cut by the card, never by a line inside it", () => {
    const strip = readFileSync(join(import.meta.dir, "../../src/features/chats/TodayStrip.tsx"), "utf8");
    expect(strip).toContain("style={styles.scroller}");
    expect(strip).toContain("scroller: { marginHorizontal: -8 }");
    expect(strip).toContain('row: { gap: 8, alignItems: "center", paddingHorizontal: 8 }');
  });

  test("its dot calls (amber) when something stopped or a decision waits, not for work under way", () => {
    expect(todaySummary({ ...none, shown: ["decisions"], decisions: 1 }).calls).toBe(true);
    expect(todaySummary({ ...none, shown: [], stopped: ["O MacBook Air desconectou"] }).calls).toBe(true);
    expect(todaySummary({ ...none, shown: ["working", "changes"], working: 3, changes: 2 }).calls).toBe(false);
  });
});
