import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  createAgendaTask,
  createCalendarEvent,
  createIssue,
  getIssue,
  nextRepeatDay,
  personAgenda,
  planTasks,
  remindPlannedTasks,
  respondToEvent,
  sameTimeOn,
  stopRepeating,
  updateIssue,
  ValidationError,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});

const person = (userId: string) => ({ type: "person" as const, userId });
const week = { from: "2026-12-21T03:00:00.000Z", to: "2026-12-28T03:00:00.000Z", lastDay: "2026-12-27" };
const SP = "America/Sao_Paulo";
const NOW = new Date("2026-12-21T13:20:00.000Z");
const deps = () => ({ db: f.db, pubsub: f.pubsub, now: () => NOW });
const read = (userId: string) => personAgenda(deps(), userId, f.org.id, week);

describe("agenda", () => {
  test("a task written there is the person's alone, on its day and time", async () => {
    f = await setup();
    const diego = await addMember(f.db, f.org.id, "member", "Diego");
    const clara = await addMember(f.db, f.org.id, "member", "Clara");
    const made = await createAgendaTask(deps(), diego.id, f.org.id, {
      title: "Ligar para a gráfica",
      day: "2026-12-21",
      at: "2026-12-21T19:00:00.000Z",
      minutes: 15,
    });
    const [task] = (await read(diego.id)).tasks;
    expect(task).toMatchObject({
      id: made.id,
      day: "2026-12-21",
      dueDate: "2026-12-21",
      at: "2026-12-21T19:00:00.000Z",
      minutes: 15,
      own: true,
    });
    expect((await read(clara.id)).tasks).toEqual([]);
    expect(getIssue(f.db, person(clara.id), f.org.id, { id: made.id })).rejects.toThrow();
  });

  test("a plan moves the person's day and not the deadline, unless it was the day planned on a task of theirs", async () => {
    f = await setup();
    const diego = await addMember(f.db, f.org.id, "member", "Diego");
    const to = [{ type: "person" as const, id: diego.id }];
    const asked = await createIssue(deps(), person(f.owner.id), f.org.id, {
      title: "Do time",
      assignees: to,
      dueDate: "2026-12-24",
    });
    const own = await createAgendaTask(deps(), diego.id, f.org.id, { title: "Minha", day: "2026-12-21" });
    await planTasks(deps(), diego.id, f.org.id, [
      { issueId: asked.id, day: "2026-12-22", at: "2026-12-22T17:00:00.000Z", minutes: 45 },
      { issueId: own.id, day: "2026-12-23", at: null },
    ]);
    const tasks = new Map((await read(diego.id)).tasks.map((t) => [t.id, t]));
    expect(tasks.get(asked.id)).toMatchObject({ day: "2026-12-22", dueDate: "2026-12-24", minutes: 45, own: false });
    expect(tasks.get(own.id)).toMatchObject({ day: "2026-12-23", dueDate: "2026-12-23", at: null, own: true });
    // Someone else put on the task leaves the plan as it was.
    await updateIssue(deps(), person(f.owner.id), f.org.id, asked.id, {
      assignees: [...to, { type: "person", id: f.owner.id }],
    });
    expect((await read(diego.id)).tasks.find((t) => t.id === asked.id)?.day).toBe("2026-12-22");
    expect((await read(f.owner.id)).tasks.find((t) => t.id === asked.id)?.day).toBeNull();
  });

  test("all the moves or none: a task that isn't theirs stops them", async () => {
    f = await setup();
    const diego = await addMember(f.db, f.org.id, "member", "Diego");
    const own = await createAgendaTask(deps(), diego.id, f.org.id, { title: "Minha", day: "2026-12-21" });
    const other = await createIssue(deps(), person(f.owner.id), f.org.id, { title: "De ninguém" });
    const moves = [own.id, other.id].map((issueId) => ({ issueId, day: "2026-12-22", at: null }));
    expect(planTasks(deps(), diego.id, f.org.id, moves)).rejects.toBeInstanceOf(ValidationError);
    expect((await read(diego.id)).tasks[0]?.day).toBe("2026-12-21");
    // A time on another day than its own is refused too.
    expect(
      planTasks(deps(), diego.id, f.org.id, [{ issueId: own.id, day: "2026-12-22", at: "2026-12-26T12:00:00.000Z" }]),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  test("meetings the person goes to, what they finished, and what agents have of theirs", async () => {
    f = await setup();
    const diego = await addMember(f.db, f.org.id, "member", "Diego");
    const event = (title: string, ids: string[]) =>
      createCalendarEvent(deps(), f.owner.id, f.org.id, {
        title,
        start: "2026-12-21T14:00:00.000Z",
        end: "2026-12-21T15:00:00.000Z",
        participants: ids.map((id) => ({ type: "person" as const, id })),
      });
    await event("Pauta", [f.owner.id, diego.id]);
    const refused = await event("Recusada", [f.owner.id, diego.id]);
    await respondToEvent(deps(), diego.id, f.org.id, refused.id, "declined");
    const own = await createAgendaTask(deps(), diego.id, f.org.id, { title: "Feita", day: "2026-12-21" });
    await updateIssue(deps(), person(diego.id), f.org.id, own.id, { status: "done" });
    const handed = await createIssue(deps(), person(diego.id), f.org.id, {
      title: "Capas",
      assignees: [
        { type: "agent", id: f.agent.id },
        { type: "person", id: diego.id },
      ],
      dueDate: "2026-12-21",
    });
    await updateIssue(deps(), person(diego.id), f.org.id, handed.id, { status: "in_review" });
    const range = { ...week, from: "2020-01-01T00:00:00.000Z", to: "2020-01-08T00:00:00.000Z" };
    const agenda = await read(diego.id);
    expect(agenda.events.map((e) => [e.title, e.others])).toEqual([["Pauta", 1]]);
    expect(agenda.tasks).toEqual([]);
    expect(agenda.team).toMatchObject([{ id: handed.id, agentId: f.agent.id, state: "review" }]);
    expect((await personAgenda(deps(), diego.id, f.org.id, range)).done.map((t) => t.id)).toEqual([own.id]);
    expect((await personAgenda(deps(), f.owner.id, f.org.id, range)).done).toEqual([]);
  });
});

describe("a task that repeats", () => {
  test("the next day of its rule, never one already past", () => {
    const friday = { freq: "weekly" as const, byWeekday: ["FR"], timezone: SP, start: "2026-12-18" };
    expect(nextRepeatDay(friday, "2026-12-18", new Date("2026-12-18T15:00:00Z"))).toBe("2026-12-25");
    // Done on Monday, three days late: this week's Friday.
    expect(nextRepeatDay(friday, "2026-12-18", NOW)).toBe("2026-12-25");
    // Done ahead of its day: the one after it.
    expect(nextRepeatDay(friday, "2026-12-25", NOW)).toBe("2027-01-01");
    const daily = { freq: "daily" as const, timezone: SP, start: "2026-12-01" };
    // 22:30 in São Paulo is the next day in UTC: the day is the person's.
    expect(nextRepeatDay(daily, "2026-12-21", new Date("2026-12-22T01:30:00Z"))).toBe("2026-12-22");
    expect(nextRepeatDay({ ...daily, timezone: "Pacific/Auckland" }, "2026-12-21", NOW)).toBe("2026-12-23");
  });

  test("the same time of the day, across a clock change", () => {
    const at = new Date("2026-10-30T13:00:00Z"); // 9:00 in New York, daylight time
    expect(sameTimeOn(at, "2026-11-02", "America/New_York").toISOString()).toBe("2026-11-02T14:00:00.000Z");
  });

  test("done, the next one comes with its plan; opened again, it goes back", async () => {
    f = await setup();
    const diego = await addMember(f.db, f.org.id, "member", "Diego");
    const today = new Date().toISOString().slice(0, 10);
    const first = await createAgendaTask(deps(), diego.id, f.org.id, {
      title: "Conferir o caixa",
      day: today,
      at: `${today}T15:00:00.000Z`,
      minutes: 15,
      repeat: { freq: "daily", timezone: "UTC" },
    });
    const far = { from: new Date().toISOString(), to: new Date(Date.now() + 5 * 86_400_000).toISOString() };
    const mine = async () =>
      (await personAgenda(deps(), diego.id, f.org.id, { ...far, lastDay: far.to.slice(0, 10) })).tasks;
    const tomorrow = new Date(Date.parse(today) + 86_400_000).toISOString().slice(0, 10);
    const set = (status: "done" | "todo") => updateIssue(deps(), person(diego.id), f.org.id, first.id, { status });
    await set("done");
    const [next, ...rest] = await mine();
    expect(rest).toEqual([]);
    expect(next).toMatchObject({
      title: "Conferir o caixa",
      day: tomorrow,
      dueDate: tomorrow,
      at: `${tomorrow}T15:00:00.000Z`,
      minutes: 15,
      repeat: { freq: "daily" },
    });
    await set("todo");
    expect((await mine()).map((t) => [t.id, t.repeat?.freq])).toEqual([[first.id, "daily"]]);
    // Done once more it still comes back, and stopped it doesn't.
    await set("done");
    const [again] = await mine();
    expect(again?.day).toBe(tomorrow);
    await stopRepeating(deps(), diego.id, f.org.id, again?.id ?? "");
    await updateIssue(deps(), person(diego.id), f.org.id, again?.id ?? "", { status: "done" });
    expect(await mine()).toEqual([]);
  });
});

test("a task with a time is said once, ten minutes before, and again only at a new time", async () => {
  f = await setup();
  const diego = await addMember(f.db, f.org.id, "member", "Diego");
  await f.db
    .update(schema.organizationMembers)
    .set({ timezone: SP })
    .where(eq(schema.organizationMembers.userId, diego.id));
  const day = "2026-12-21";
  const made = await createAgendaTask(deps(), diego.id, f.org.id, {
    title: "Ligar para a gráfica",
    day,
    at: "2026-12-21T17:00:00.000Z",
  });
  const at = (time: string) => remindPlannedTasks({ db: f.db, pubsub: f.pubsub }, new Date(`${day}T${time}:00.000Z`));
  expect(await at("16:40")).toBe(0);
  expect(await at("16:52")).toBe(1);
  expect(await at("16:53")).toBe(0);
  const [row] = await f.db.select().from(schema.notifications).where(eq(schema.notifications.userId, diego.id));
  expect(row).toMatchObject({ kind: "task_reminder", latest: { title: "Ligar para a gráfica", text: "14:00" } });
  await planTasks(deps(), diego.id, f.org.id, [{ issueId: made.id, day, at: "2026-12-21T19:00:00.000Z" }]);
  expect(await at("18:55")).toBe(1);
  // One set for a few minutes from now is on the person's mind already.
  await planTasks(deps(), diego.id, f.org.id, [{ issueId: made.id, day, at: "2026-12-21T13:25:00.000Z" }]);
  expect(await at("13:21")).toBe(0);
});
