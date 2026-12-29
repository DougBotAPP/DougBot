import { describe, expect, test } from "bun:test";
import { array, bool, forAll, int, record } from "@dougbot/ui/testing/property";
import type { Agenda, AgendaEvent, AgendaTask } from "../src/api/types";
import {
  agendaDay,
  agendaNow,
  agendaRange,
  atMinutes,
  clashAt,
  dayEnd,
  dayLoad,
  dayOfTask,
  daysLate,
  dropTime,
  firstFit,
  fitTasks,
  freeMinutes,
  freeSpans,
  lengthsFor,
  placeFrom,
  placeLink,
  teamRows,
  undatedTasks,
  withDone,
  withMoves,
} from "../src/lib/agenda";
import { agendaAnchor, calendarConflict, eventInstant, slotClock } from "../src/lib/calendar-conflict";

const TODAY = "2026-12-21";
const now = atMinutes(TODAY, 10 * 60 + 20);
const N = 10 * 60 + 20;
const task = (id: string, over: Partial<AgendaTask> = {}): AgendaTask => ({
  id,
  number: 1,
  title: id,
  status: "todo",
  priority: "normal",
  dueDate: null,
  day: TODAY,
  at: null,
  minutes: null,
  project: null,
  repeat: null,
  blocked: false,
  assignees: [{ type: "person", id: "me" }],
  own: true,
  doneAt: null,
  ...over,
});
const at = (h: number, m = 0, day = TODAY) => atMinutes(day, h * 60 + m).toISOString();
const event = (id: string, start: string, end: string, over: Partial<AgendaEvent> = {}): AgendaEvent => ({
  id,
  provider: "internal",
  title: id,
  start,
  end,
  allDay: false,
  startDate: null,
  endDate: null,
  location: null,
  others: 0,
  call: null,
  ...over,
});
const agenda = (over: Partial<Agenda> = {}): Agenda => ({
  events: [event("e1", at(9), at(9, 30)), event("e2", at(11), at(12)), event("e3", at(12, 30), at(13, 30))],
  tasks: [],
  done: [],
  team: [],
  proposals: [],
  calendar: { connected: true, syncing: false },
  ...over,
});

describe("the Agenda's days (docs/adr/doug-0222-agenda.md)", () => {
  test("a task is on the day planned, else on its deadline, and one left behind is today's", () => {
    expect(dayOfTask({ day: "2026-12-23", dueDate: "2026-12-30" }, TODAY)).toBe("2026-12-23");
    expect(dayOfTask({ day: null, dueDate: "2026-12-30" }, TODAY)).toBe("2026-12-30");
    expect(dayOfTask({ day: "2026-12-18", dueDate: null }, TODAY)).toBe(TODAY);
    expect(dayOfTask({ day: null, dueDate: null }, TODAY)).toBeNull();
    expect(daysLate({ dueDate: "2026-12-19" }, TODAY)).toBe(2);
    expect(daysLate({ dueDate: TODAY }, TODAY)).toBe(0);
  });

  test("a time to come is on the line, a time gone by goes back to the ones with none", () => {
    const day = agendaDay(agenda({ tasks: [task("a", { at: at(14) }), task("b", { at: at(9) })] }), TODAY, now);
    expect(day.blocks.map((b) => b.id)).toEqual(["e1", "e2", "e3", "a"]);
    expect(day.loose.map((t) => t.id)).toEqual(["b"]);
  });

  test("late and what matters come first among the ones with no time", () => {
    const day = agendaDay(
      agenda({
        tasks: [
          task("low", { priority: "low" }),
          task("high", { priority: "high" }),
          task("late", { dueDate: "2026-12-18" }),
        ],
      }),
      TODAY,
      now,
    );
    expect(day.loose.map((t) => t.id)).toEqual(["late", "high", "low"]);
  });

  test("an event of whole days heads each one, one past midnight is cut at it", () => {
    const events = [
      event("trip", at(0), at(23), { allDay: true, startDate: "2026-12-20", endDate: "2026-12-22" }),
      event("night", at(22), at(2, 0, "2026-12-22")),
    ];
    const first = agendaDay(agenda({ events }), TODAY, now);
    expect(first.allDay.map((e) => e.id)).toEqual(["trip"]);
    expect(first.blocks.map((b) => [b.start, b.end])).toEqual([[22 * 60, 24 * 60]]);
    expect(agendaDay(agenda({ events }), "2026-12-22", now).blocks.map((b) => [b.start, b.end])).toEqual([[0, 120]]);
  });

  test("the holes of the day, from a round time, and where a task fits", () => {
    const { blocks } = agendaDay(agenda(), TODAY, now);
    expect(freeSpans(blocks, N, 19 * 60)).toEqual([
      [630, 660],
      [720, 750],
      [810, 1140],
    ]);
    expect(firstFit(blocks, 45, N, 19 * 60)).toBe(810);
    expect(clashAt(blocks, 11 * 60 + 30, 30)?.id).toBe("e2");
    expect(clashAt(blocks, 12 * 60, 30)).toBeNull();
    expect(dropTime([810, 1140], 0, 30)).toBe(810);
    expect(dropTime([810, 1140], 1, 30)).toBe(1110);
    expect(dropTime([720, 750], 1, 60)).toBe(720);
  });

  test("now: the meeting going on, else a task that fits before the next thing", () => {
    const short = task("short", { minutes: 30 });
    const long = task("long", { minutes: 120, priority: "high" });
    const day = agendaDay(agenda({ tasks: [long, short] }), TODAY, now);
    const what = agendaNow(day, N);
    expect(what).toMatchObject({ kind: "task", task: { id: "short" }, next: { id: "e2" } });
    expect(placeFrom(what, N)).toBe(N + 30);
    expect(agendaNow(day, N, new Set(["short"]))).toMatchObject({ kind: "free", waiting: true });
    expect(agendaNow(day, 11 * 60 + 5)).toMatchObject({ kind: "running", block: { id: "e2" } });
    expect(agendaNow(agendaDay(agenda({ events: [] }), TODAY, now), N)).toEqual({
      kind: "free",
      next: null,
      waiting: false,
    });
  });

  test("fitting the day puts each where there is room and never over something", () => {
    const tasks = [task("a", { minutes: 30 }), task("b", { minutes: 45 }), task("c", { minutes: 600 })];
    const day = agendaDay(agenda({ tasks }), TODAY, now);
    const moves = fitTasks(day, day.loose, N, dayEnd(day, N));
    expect(moves.map((m) => [m.issueId, m.at])).toEqual([
      ["a", at(10, 30)],
      ["b", at(13, 30)],
    ]);
    const after = agendaDay(withMoves(agenda({ tasks }), moves), TODAY, now);
    for (const b of after.blocks) expect(clashAt(after.blocks, b.start, b.end - b.start, b.id)).toBeNull();
    expect(after.loose.map((t) => t.id)).toEqual(["c"]);
  });

  test("the deadline goes along only with a plan of one's own on that very day", () => {
    const mine = task("a", { dueDate: TODAY });
    const promised = task("b", { dueDate: "2026-12-30" });
    const { tasks } = withMoves(agenda({ tasks: [mine, promised] }), [
      { issueId: "a", day: "2026-12-22", at: null },
      { issueId: "b", day: "2026-12-22", at: null },
    ]);
    expect(tasks.map((t) => t.dueDate)).toEqual(["2026-12-22", "2026-12-30"]);
  });

  test("done and back", () => {
    const data = agenda({ tasks: [task("a", { at: at(14) })] });
    const done = withDone(data, "a", true, now);
    expect([done.tasks.length, agendaDay(done, TODAY, now).blocks.find((b) => b.id === "a")?.done]).toEqual([0, true]);
    expect(withDone(done, "a", false, now).tasks[0]?.status).toBe("todo");
  });

  test("the day's load counts an hour once; the evening opens after six", () => {
    const events = [event("x", at(14), at(15)), event("y", at(14, 30), at(15, 30))];
    const day = agendaDay(agenda({ events, tasks: [task("a")] }), TODAY, now);
    expect(dayLoad(day)).toBe(120);
    expect(dayEnd(day, N)).toBe(19 * 60);
    expect(dayEnd(day, 20 * 60)).toBe(23 * 60);
  });

  test("the team: what waits on me, then who is free; a call's link in a place", () => {
    const item = { number: 1, title: "t", status: "in_review", state: "review", runId: null, since: at(9) } as const;
    const rows = teamRows(
      [
        { ...item, id: "1", agentId: "x" },
        { ...item, id: "2", agentId: "x" },
      ],
      ["x", "y"],
    );
    expect(rows.map((r) => [r.agentId, r.item?.id ?? null, r.more])).toEqual([
      ["x", "1", 1],
      ["y", null, 0],
    ]);
    expect(placeLink("Sala 2, https://meet.example.com/abc")).toBe("https://meet.example.com/abc");
    expect(placeLink("Sala 2")).toBeNull();
    expect(undatedTasks({ tasks: [task("a", { day: null }), task("b")] }).map((t) => t.id)).toEqual(["a"]);
  });
});

describe("how full a day is", () => {
  test("today counts only what is left of it, less the tasks with no time", () => {
    const meeting = event("m", at(11), at(12));
    const data = agenda({ events: [meeting], tasks: [task("a", { minutes: 45 })] });
    const day = agendaDay(data, TODAY, now);
    // From 10:30, the next round time: the meeting and the task with no time come off.
    const left = dayEnd(day, N) - (N + 10) - 60 - 45;
    expect(freeMinutes(day, now)).toBe(left);
    expect(freeMinutes(day, atMinutes(TODAY, 23 * 60 + 59))).toBe(0);
  });

  test("another day never reads less than nothing", () => {
    const tasks = Array.from({ length: 12 }, (_, i) => task(`t${i}`, { day: "2026-12-22", minutes: 60 }));
    expect(freeMinutes(agendaDay(agenda({ tasks }), "2026-12-22", now), now)).toBe(0);
  });

  test("a task's own length is always among the ones offered", () => {
    expect(lengthsFor({ minutes: 45 })).toEqual([15, 30, 45, 60, 120]);
    expect(lengthsFor({ minutes: 60 })).toEqual([15, 30, 60, 120]);
  });
});

describe("a timed event on my agenda", () => {
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const slot = { start: new Date(at(14)), end: new Date(at(14, 30)) };
  const meeting = event("meeting", at(13, 30), at(14, 20));
  test("keeps the duration and exact minute, and meetings touching either end are free", () => {
    const data = agenda({ events: [meeting, event("after", at(14, 50), at(15))] });
    const advice = calendarConflict(data, slot, local, null);
    const next = { start: new Date(at(14, 20)), end: new Date(at(14, 50)) };
    expect(advice?.next).toEqual(next);
    expect(calendarConflict(data, next, local, null)).toBeNull();
    expect(calendarConflict(data, { start: slot.end, end: slot.start }, local, null)).toBeNull();
  });

  test("skips a short gap, a connected event and a planned task even in an unsorted answer", () => {
    const data = agenda({
      events: [event("call", at(14, 40), at(15), { provider: "google_calendar" }), meeting],
      tasks: [
        task("planned", { at: at(14, 50), minutes: 45 }),
        task("loose"),
        task("done", { at: at(15, 40), status: "done" }),
      ],
    });
    const advice = calendarConflict(data, slot, local, null);
    expect(advice?.until.toISOString()).toBe(at(14, 20));
    expect(advice?.next).toEqual({ start: new Date(at(15, 35)), end: new Date(at(16, 5)) });
  });

  test("excludes only the occurrence being edited, including when moved onto a sibling", () => {
    const data = agenda({ events: [meeting, event(meeting.id, at(14, 40), at(15))] });
    expect(calendarConflict(data, slot, local, meeting)).toBeNull();
    expect(calendarConflict(data, { ...slot, end: new Date(at(15)) }, local, meeting)?.next?.start.toISOString()).toBe(
      at(15),
    );
  });

  test("all-day dates stay inclusive in the displayed zone, and no suggestion leaves the checked range", () => {
    const trip = event("away", "2027-03-26T00:00Z", "2027-03-28T00:00Z", {
      allDay: true,
      startDate: "2027-03-26",
      endDate: "2027-03-27",
    });
    const late = { start: new Date("2027-03-28T01:00Z"), end: new Date("2027-03-28T01:30Z") };
    const zone = "America/Sao_Paulo";
    expect(Date.parse(agendaRange(agendaAnchor(late.start)).from)).toBeLessThan(Date.parse(trip.end));
    const advice = calendarConflict(agenda({ events: [trip] }), late, zone, null);
    expect(advice?.next?.start.toISOString()).toBe("2027-03-28T03:00:00.000Z");
    expect(advice?.next && slotClock("pt-BR", zone, advice.next.start, "2027-03-27")).toContain("28");
    expect(
      calendarConflict(agenda({ events: [{ ...trip, endDate: "2027-05-01" }] }), late, zone, null)?.next,
    ).toBeNull();
  });

  test("preserves elapsed duration across a clock change, rejecting nonexistent times and keeping the repeated hour", () => {
    const zone = "Europe/Lisbon";
    const exact = new Date("2027-10-31T00:30Z");
    expect(eventInstant("2027-10-31", "01:30", zone, exact)).toEqual(exact);
    expect(eventInstant("2027-03-28", "01:30", zone)).toBeNull();
    const start = new Date("2027-03-28T00:00Z");
    const end = new Date("2027-03-28T00:45Z");
    const data = agenda({ events: [event("late", start.toISOString(), "2027-03-28T00:30Z")] });
    const advice = calendarConflict(data, { start, end }, zone, null);
    expect(advice?.next?.end.toISOString()).toBe("2027-03-28T01:15:00.000Z");
    expect(advice?.next && slotClock("pt-BR", zone, advice.next.end, "2027-03-28")).toBe("02:15");
  });
});

test("fitting tasks agrees with checking every quarter hour, including partial steps and overlapping appointments", () => {
  const appointment = record({ start: int(500, 850), duration: int(1, 100), done: bool });
  forAll(
    record({
      busy: array(appointment),
      queue: array(record({ minutes: int(10, 120), blocked: bool })),
      from: int(500, 620),
    }),
    ({ busy, queue, from }) => {
      const blocks = busy
        .map(({ start, duration, done }, i) => ({ id: String(i), title: "", start, end: start + duration, done }))
        .sort((a, b) => a.start - b.start);
      const day = { ymd: TODAY, blocks, loose: [], allDay: [] };
      const tasks = queue.map((t, i) => task(String(i), t));
      const original = structuredClone(day);
      const occupied = blocks.filter((b) => !b.done).map(({ start, end }) => [start, end] as const);
      const expected = [];
      for (const [i, { minutes, blocked }] of queue.entries()) {
        if (blocked) continue;
        for (let start = from; start + Math.max(minutes, 15) <= 900; start++) {
          if (start % 15 || occupied.some(([a, b]) => start < b && a < start + Math.max(minutes, 15))) continue;
          occupied.push([start, start + minutes]);
          expected.push({ issueId: String(i), at: at(0, start), day: TODAY });
          break;
        }
      }
      expect(fitTasks(day, tasks, from, 900)).toEqual(expected);
      expect(day).toEqual(original);
    },
  );
});

test("a drop fits entirely inside an uneven gap whenever the task fits", () => {
  forAll(record({ length: int(1, 240), room: int(0, 480), percent: int(-10, 110) }), ({ length, room, percent }) => {
    const end = 600 + length + room;
    const start = dropTime([600, end], percent / 100, length);
    expect(start % 15).toBe(0);
    expect(start).toBeGreaterThanOrEqual(600);
    expect(start + length).toBeLessThanOrEqual(end);
    expect(dropTime([600, end], 1, length)).toBe(600 + 15 * Math.floor(room / 15));
  });
});

test("each team row keeps the agent's first assignment and counts all remaining ones", () => {
  forAll(array(int(0, 6)), (ids) => {
    const team = ids.map((n, i) => ({
      agentId: String(n),
      id: String(i),
      number: i,
      title: "",
      status: "todo" as const,
      state: null,
      runId: null,
      since: "",
    }));
    const agents = ["0", "2", "8"];
    const order = [...new Set([...ids.map(String), ...agents])];
    expect(teamRows(team, agents)).toEqual(
      order.map((agentId) => {
        const all = team.filter((t) => t.agentId === agentId);
        return { agentId, item: all[0] ?? null, more: Math.max(0, all.length - 1) };
      }),
    );
  });
});

test("fitting a queue across a missing hour reserves real time once and stops at the next appointment", () => {
  const was = process.env.TZ;
  try {
    for (const [zone, ymd, jump] of [
      ["America/New_York", "2026-03-08", 60],
      ["Australia/Lord_Howe", "2026-10-04", 30],
      ["America/Sao_Paulo", "2018-11-04", 60],
    ] as const) {
      process.env.TZ = zone;
      const day = { ymd, blocks: [{ id: "event", title: "", start: 240, end: 300 }], allDay: [], loose: [] };
      for (const minutes of [15, 30, 45, 60, 75, 90]) {
        const tasks = Array.from({ length: 16 }, (_, i) => task(String(i), { minutes }));
        const moves = fitTasks(day, tasks, 0, 300);
        const midnight = +atMinutes(ymd, 0);
        expect(moves.map((m) => Date.parse(m.at ?? ""))).toEqual(
          Array.from({ length: Math.floor((240 - jump) / minutes) }, (_, i) => midnight + i * minutes * 60000),
        );
      }
    }
    process.env.TZ = "Pacific/Apia";
    const skipped = { ymd: "2011-12-30", blocks: [], allDay: [], loose: [] };
    expect(fitTasks(skipped, [task("a")], 0, 1440)).toEqual([]);
  } finally {
    if (was === undefined) delete process.env.TZ;
    else process.env.TZ = was;
  }
});

test("fitting a long queue stays within the plan endpoint limit and leaves overflow in queue order", () => {
  for (const n of [59, 60, 61, 96, 400]) {
    const tasks = Array.from({ length: n }, (_, i) => task(String(i), { minutes: 5, blocked: i % 4 === 0 }));
    const day = { ymd: TODAY, blocks: [], loose: tasks, allDay: [] };
    const moves = fitTasks(day, tasks, 0, 1440);
    expect(moves.map((m) => m.issueId)).toEqual(
      tasks
        .filter((t) => !t.blocked)
        .slice(0, 60)
        .map((t) => t.id),
    );
  }
});
