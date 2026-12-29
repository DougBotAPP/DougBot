import { describe, expect, test } from "bun:test";
import type { IssueColumn, IssueStatus } from "@dougbot/client";
import { issuePlacement, rankAt } from "@dougbot/ui/issue-rank";
import { exhaust, product } from "@dougbot/ui/testing/property";
import { boardStages, columnIdOf, columnTitle, groupByColumn, isCustomBoard } from "../src/lib/issues";

const col = (id: string, stage: IssueStatus, position = 0, name: string | null = null): IssueColumn => ({
  id,
  stage,
  name,
  position,
});
const defaults = [
  col("todo", "todo"),
  col("prog", "in_progress"),
  col("rev", "in_review"),
  col("done", "done"),
  col("cx", "canceled"),
];
const issue = (number: number, status: IssueStatus, columnId: string | null, boardRank: number) => ({
  number,
  status,
  columnId,
  boardRank,
});

describe("the task board", () => {
  // 4cba0db219. A plain picker needs no repeated stage headings.
  test("board property: headers require a real name or an extra visible column", () => {
    exhaust(product(defaults, [null, "", "  ", " Name "], [false, true]), ([base, name, extra]) => {
      const column = { ...base, name };
      const cols = defaults.map((c) => (c === base ? column : c));
      if (extra) cols.push(col("extra", base.stage, 1));
      expect(isCustomBoard(cols)).toBe(name === " Name " || (extra && base.stage !== "canceled"));
      expect(columnTitle(column, (s) => s)).toBe(name === " Name " ? "Name" : base.stage);
    });
  });

  test("stages in board order with their columns by position; canceled only when asked", () => {
    const cols = [...defaults, col("ideas", "todo", -1, "Ideias")];
    const stages = boardStages(cols, false);
    expect(stages.map((s) => s.stage)).toEqual(["todo", "in_progress", "in_review", "done"]);
    expect(stages[0]?.columns.map((c) => c.id)).toEqual(["ideas", "todo"]);
    expect(boardStages(cols, true).at(-1)?.stage).toBe("canceled");
  });

  test("a column's title: its name, else its stage's", () => {
    const stageName = (s: IssueStatus) => `stage:${s}`;
    expect(columnTitle(col("a", "todo"), stageName)).toBe("stage:todo");
    expect(columnTitle(col("a", "todo", 0, "Ideias"), stageName)).toBe("Ideias");
    expect(columnTitle(col("a", "todo", 0, "  "), stageName)).toBe("stage:todo");
  });

  test("an issue sits in its column, or the first of its stage when the column is missing or of another stage", () => {
    const cols = [...defaults, col("week", "todo", 1)];
    expect(columnIdOf(issue(1, "todo", "week", 0), cols)).toBe("week");
    expect(columnIdOf(issue(1, "todo", null, 0), cols)).toBe("todo");
    expect(columnIdOf(issue(1, "in_review", "week", 0), cols)).toBe("rev");
    expect(columnIdOf(issue(1, "todo", "gone", 0), cols)).toBe("todo");
  });

  test("cards group by column, lowest rank first (newest number on ties)", () => {
    const cols = [...defaults, col("week", "todo", 1)];
    const map = groupByColumn(
      [
        issue(1, "todo", "todo", 5),
        issue(2, "todo", "todo", -3),
        issue(3, "todo", "week", 0),
        issue(4, "todo", "todo", 5),
      ],
      cols,
    );
    expect(map.get("todo")?.map((i) => i.number)).toEqual([2, 4, 1]);
    expect(map.get("week")?.map((i) => i.number)).toEqual([3]);
    expect(map.get("done")).toEqual([]);
  });

  test("the rank where a card is dropped", () => {
    const others = [{ boardRank: -10 }, { boardRank: 0 }, { boardRank: 20 }];
    expect(rankAt([], 0, 5000)).toBe(-5000);
    expect(rankAt(others, 0)).toBe(-1010);
    expect(rankAt(others, 3)).toBe(1020);
    expect(rankAt(others, 1)).toBe(-5);
    // Adjacent doubles have no interior rank. Halve only while a midpoint is representable.
    exhaust(product([-1_700_000_000_000, -1_800_000_000_000, -1_900_000_000_000], [false, true]), ([start, right]) => {
      let lo = start;
      let hi = start + 1000;
      const unit = 2 ** (Math.floor(Math.log2(Math.abs(start))) - 52);
      while (hi - lo > unit) {
        const mid = rankAt([{ boardRank: lo }, { boardRank: hi }], 1);
        if (mid === null) throw new Error("Missing representable position");
        expect(mid).toBeGreaterThan(lo);
        expect(mid).toBeLessThan(hi);
        if (right) lo = mid;
        else hi = mid;
      }
      expect(hi - lo).toBe(unit);
    });
    expect(rankAt(others, 2)).toBe(10);
  });
});

// 9d3fadc91f. A task may outlive its column, or move to another stage before the board reloads.
test("batch column assignment agrees with single placement for missing, reordered and stale columns", () => {
  const cols = [...defaults, col("week", "todo", 1)];
  for (const columns of [[], defaults, cols, cols.toReversed(), [...cols, col("late", "todo", 0)]]) {
    const tasks = Array.from({ length: 80 }, (_, i) =>
      issue(i, i % 3 ? "todo" : "in_review", [null, "gone", "week", "rev", "late"][i % 5] ?? null, i % 4),
    );
    const lanes = groupByColumn(tasks, columns);
    for (const c of columns) {
      const expected = tasks
        .filter((t) => columnIdOf(t, columns) === c.id)
        .sort((a, b) => a.boardRank - b.boardRank || b.number - a.number);
      expect(lanes.get(c.id)).toEqual(expected);
    }
  }
});

test("every drop preserves neighbour order and leaves a strict slot including repeated rounded midpoints", () => {
  const insert = (values: number[], at: number) => {
    const rows = values.map((boardRank, i) => ({ boardRank, id: String(i) }));
    const snapshot = structuredClone(rows);
    const p = issuePlacement(rows, at);
    const next = rows.map((r) => p.changes?.get(r.id) ?? r.boardRank);
    expect(rows).toEqual(snapshot);
    if (p.changes) expect(p.boardBeforeId).toBe(rows[at]?.id ?? null);
    else expect(rankAt(rows, at)).toBe(p.boardRank);
    next.splice(at, 0, p.boardRank);
    expect(next.every((v, i) => Number.isFinite(v) && (!i || v >= (next[i - 1] ?? Infinity)))).toBe(true);
    expect(next.filter((r) => r === p.boardRank)).toHaveLength(1);
    return next;
  };
  const M = Number.MAX_VALUE,
    D = Number.MIN_VALUE;
  const vals = [-M, -1.7e12, -1.7e12 + 2 ** -12, -D, 0, D, 1, M];
  exhaust(product(vals, vals, vals, [0, 1, 2, 3]), ([x, y, z, at]) => {
    insert(
      [x, y, z].sort((a, b) => a - b),
      at,
    );
  });
  for (const right of [false, true]) {
    let values = [-1.7e12, -1.7e12 + 1000];
    for (let k = 0; k < 100; k++) values = insert(values, right ? values.length - 1 : 1);
    expect(new Set(values).size).toBe(values.length);
  }
});
