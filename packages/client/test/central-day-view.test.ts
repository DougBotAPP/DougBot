import { expect, test } from "bun:test";
import { centralDayView, DUE_GROUPS } from "../src/lib/central-day-view";
import type { DougCentralDay, DougCentralDayEvent, DougCentralDayTask } from "../src/lib/doug-central-day";

const spaces = new Map([
  ["a", "Acme"],
  ["b", "Beta"],
]);
const now = new Date(2026, 11, 20, 23, 55);
const later = new Date(2026, 11, 23);
const task = (id: string, dueDate: string | null, orgId = "a"): DougCentralDayTask => ({
  orgId,
  id,
  number: 1,
  title: id,
  dueDate,
  status: "todo",
  priority: "normal",
  canComplete: orgId === "a",
});
const meeting = (id: string, start: number, end: number, orgId = "a", allDay = false): DougCentralDayEvent => ({
  orgId,
  id,
  title: id,
  allDay,
  start: new Date(Date.UTC(2026, 11, 20, start)).toISOString(),
  end: new Date(Date.UTC(2026, 11, 20, end)).toISOString(),
});
const empty: DougCentralDay = { tasks: [], events: [], unavailable: [] };

test("moving the agenda highlights that date and retains every assignment in one group, ordered by due date", () => {
  const tasks = [
    task("undated", null),
    task("next year", "2027-01-02"),
    task("selected", "2026-12-23", "b"),
    task("late", "2026-12-18"),
    task("tomorrow", "2026-12-21"),
    task("today", "2026-12-20"),
    task("oldest", "2025-12-31"),
    task("also tomorrow", "2026-12-21"),
  ];
  const on = (day: Date) => centralDayView({ ...empty, tasks }, spaces, "", day, now);
  const view = on(later);
  expect(view.taskCount).toBe(tasks.length);
  expect(DUE_GROUPS.map((key) => view.tasks[key].map((row) => row.id))).toEqual([
    ["selected"],
    ["oldest", "late"],
    ["today"],
    ["tomorrow", "also tomorrow", "next year"],
    ["undated"],
  ]);
  expect(on(now).tasks.selected).toEqual([]);
  expect(on(now).tasks.today).toEqual(view.tasks.today);
  expect(on(new Date(2026, 11, 18)).tasks.overdue.map((row) => row.id)).toEqual(["oldest"]);
  expect(tasks[0]?.id).toBe("undated");
});

test("nested appointments in start order, overnight, adjacent, all-day and separate recurring occurrences", () => {
  const overnight = meeting("overnight", -1, 8);
  const long = meeting("long", 8, 12);
  const first = meeting("series", 8, 9);
  const second = meeting("series", 10, 11, "b");
  const third = meeting("series", 12, 13);
  const note = meeting("all day", 0, 24, "a", true);
  const events = [third, long, note, second, first, overnight];
  const view = centralDayView({ ...empty, events }, spaces, "", now, now);
  expect(view.events).toEqual([note, overnight, long, first, second, third]);
  expect(view.conflicts).toEqual(new Set([long, first, second]));
  expect(events[0]).toBe(third);
});

test("both lists and the partial notice stay within the account and selected workspace before checking conflicts", () => {
  const a = meeting("same", 11, 12);
  const b = meeting("same", 10, 12, "b");
  const data = {
    events: [a, b, meeting("private", 11, 12, "gone")],
    tasks: [task("same", null), task("same", null, "b"), task("private", null, "gone")],
    unavailable: ["gone", "b"],
  };
  const all = centralDayView(data, spaces, "", now, now);
  expect(all.events).toEqual([b, a]);
  expect(all.conflicts.size).toBe(2);
  expect(all.taskCount).toBe(2);
  expect(all.unavailable).toEqual(["b"]);
  const filtered = centralDayView(data, spaces, "a", now, now);
  expect(filtered.tasks.noDate).toEqual([task("same", null)]);
  expect(filtered.events).toEqual([a]);
  expect(filtered.conflicts.size).toBe(0);
  expect(filtered.unavailable).toEqual([]);
  expect(centralDayView(data, spaces, "gone", now, now)).toEqual(centralDayView(empty, spaces, "", now, now));
});
