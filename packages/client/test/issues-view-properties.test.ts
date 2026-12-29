import { expect, test } from "bun:test";
import { ISSUE_LIST_COLUMNS } from "@dougbot/tokens/issues-view";
import {
  clampColumnWidth,
  ISSUE_COLUMN_WIDTHS,
  issuesByAssignee,
  sortIssues,
  withColumnWidth,
} from "../src/lib/issues-view";

test("every dated task precedes undated tasks, with stable ties even on the last ISO date", () => {
  const values = [null, "2024-02-29", "9999-12-31", "0001-01-01"];
  for (const a of values)
    for (const b of values)
      for (const c of values) {
        const tasks = [a, b, c].map((dueDate, i) => ({ dueDate, i, updatedAt: "", priority: "normal" as const }));
        const sorted = sortIssues(tasks, "due");
        const expected = values
          .slice(1)
          .sort()
          .concat(null)
          .flatMap((d) => tasks.filter((t) => t.dueDate === d));
        expect(sorted).toEqual(expected);
        expect(tasks.map((t) => t.i)).toEqual([0, 1, 2]);
      }
});

// a689a49523. One task can appear in multiple lanes, once per distinct person or agent.
test("assignee groups have the same members and order as independent scans", () => {
  for (const n of [0, 1, 2, 17, 200])
    for (let seed = 0; seed < 8; seed++) {
      const tasks = Array.from({ length: n }, (_, i) => ({
        number: i,
        assignees: Array.from({ length: (i + seed) % 5 }, (_, j) => ({
          type: j % 2 ? "agent" : "person",
          id: String((seed * i + (j % 2)) % 11),
        })),
      }));
      const byKey = issuesByAssignee(tasks);
      expect(byKey.get("none") ?? []).toEqual(tasks.filter((t) => !t.assignees.length));
      for (const type of ["person", "agent"])
        for (let j = 0; j <= 11; j++) {
          const expected = tasks.filter((t) => t.assignees.some((a) => a.type === type && a.id === String(j)));
          const actual = byKey.get(`${type}:${j}`) ?? [];
          expect(actual.length).toBe(expected.length);
          expect(actual.every((t, i) => t === expected[i])).toBeTrue();
        }
    }
});

test("resizing is idempotent and restores defaults without losing another column", () => {
  for (const column of ISSUE_LIST_COLUMNS) {
    const { min, base, max } = ISSUE_COLUMN_WIDTHS[column];
    for (const width of [-1, min - 0.51, min, min + 0.5, base, max, max + 1, 10000]) {
      const other = column === "title" ? "due" : "title";
      const before = { [other]: 200 };
      const next = withColumnWidth(before, column, width);
      const clamped = clampColumnWidth(column, width);
      expect(Number.isInteger(clamped) && clamped >= min && clamped <= max).toBeTrue();
      expect(next[column]).toBe(column !== "title" && clamped === base ? undefined : clamped);
      expect(withColumnWidth(next, column, width)).toEqual(next);
      expect(withColumnWidth(next, column, null)).toEqual(before);
    }
  }
});
