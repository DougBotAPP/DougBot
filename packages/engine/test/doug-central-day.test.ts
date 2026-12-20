import { afterEach, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import {
  addChannelMember,
  completeDougCentralTask,
  createCalendarEvent,
  createIssue,
  createOrganization,
  deleteCalendarEvent,
  ForbiddenError,
  getDougCentralDay,
  getIssue,
  listIssueActivity,
  NotFoundError,
  respondToEvent,
  updateCalendarEvent,
  updateIssue,
} from "../src";
import { addMember, everyoneWithout, type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

const from = "2026-03-09T04:00:00.000Z";
const to = "2026-03-10T04:00:00.000Z";
const actor = (userId: string) => ({ type: "person" as const, userId });
const person = (id: string) => ({ type: "person" as const, id });

test("the queue follows each assignment and completing #1 only changes its own workspace", async () => {
  f = await setup();
  const { db, org, owner, agent } = f;
  const bia = await addMember(db, org.id, "member", "bia");
  const { organization: other } = await createOrganization(db, bia.id, { name: "Other" });
  const mine = person(bia.id);
  const first = await createIssue(f, actor(owner.id), org.id, {
    title: "Shared",
    priority: "high",
    assignees: [person(owner.id), { type: "agent", id: agent.id }, mine],
  });
  const second = await createIssue(f, actor(bia.id), other.id, {
    title: "Future",
    dueDate: "2027-01-03",
    assignees: [mine],
  });
  await updateIssue(f, actor(bia.id), other.id, second.id, { status: "in_review" });
  const someone = await createIssue(f, actor(owner.id), org.id, { title: "Other", assignees: [person(owner.id)] });
  const read = () => getDougCentralDay({ db }, bia.id, from, to);
  expect((await read()).tasks).toEqual([
    {
      orgId: org.id,
      id: first.id,
      number: 1,
      title: "Shared",
      priority: "high",
      status: "todo",
      dueDate: null,
      canComplete: true,
    },
    {
      orgId: other.id,
      id: second.id,
      number: 1,
      title: "Future",
      priority: "normal",
      status: "in_review",
      dueDate: "2027-01-03",
      canComplete: true,
    },
  ]);
  const complete = (orgId: string, id: string) => completeDougCentralTask({ db }, bia.id, { orgId, id });
  await expect(complete(org.id, second.id)).rejects.toBeInstanceOf(NotFoundError);
  await expect(complete(org.id, someone.id)).rejects.toBeInstanceOf(NotFoundError);
  await expect(completeDougCentralTask(f, owner.id, { orgId: other.id, id: second.id })).rejects.toBeInstanceOf(
    NotFoundError,
  );
  await completeDougCentralTask(f, bia.id, { orgId: org.id, id: first.id });
  expect((await read()).tasks.map((t) => t.id)).toEqual([second.id]);
  expect((await getIssue(db, actor(bia.id), org.id, { id: first.id })).status).toBe("done");
  const activity = await listIssueActivity(db, actor(owner.id), org.id, first.id);
  expect(activity.filter((a) => a.event === "status_changed")).toMatchObject([{ author: mine }]);
  await expect(complete(org.id, first.id)).rejects.toBeInstanceOf(NotFoundError);
  await updateIssue(f, actor(bia.id), other.id, second.id, { assignees: [] });
  await expect(complete(other.id, second.id)).rejects.toBeInstanceOf(NotFoundError);
  await updateIssue(f, actor(bia.id), other.id, second.id, { assignees: [mine], status: "canceled" });
  expect((await read()).tasks).toEqual([]);
  await expect(complete(other.id, second.id)).rejects.toBeInstanceOf(NotFoundError);
});

test("audience, posting rights, standing, hidden desks and lost memberships also gate stale actions", async () => {
  f = await setup();
  const { db, org, owner } = f;
  const who = await addMember(db, org.id, "member");
  const task = await createIssue(f, actor(owner.id), org.id, { title: "Open", assignees: [person(who.id)] });
  const ref = { orgId: org.id, id: task.id };
  const read = () => getDougCentralDay({ db }, who.id, from, to);
  const complete = () => completeDougCentralTask({ db }, who.id, ref);
  const hidden = { db, hidden: () => true };
  expect((await getDougCentralDay(hidden, who.id, from, to)).tasks).toEqual([]);
  await expect(completeDougCentralTask(hidden, who.id, ref)).rejects.toBeInstanceOf(NotFoundError);
  // A stale assignment cannot grant access after its audience changes.
  await db
    .update(schema.issues)
    .set({ restricted: true, audienceUserIds: [owner.id] })
    .where(eq(schema.issues.id, task.id));
  expect((await read()).tasks).toEqual([]);
  await expect(complete()).rejects.toBeInstanceOf(NotFoundError);
  await db.update(schema.issues).set({ restricted: false, status: "in_progress" }).where(eq(schema.issues.id, task.id));
  expect((await read()).tasks).toMatchObject([{ ...ref, status: "in_progress", canComplete: true }]);
  for (const standing of ["hold", "active", "suspended"] as const) {
    await db
      .update(schema.organizations)
      .set({ standing, deletionDueAt: standing === "active" ? new Date() : null })
      .where(eq(schema.organizations.id, org.id));
    expect((await read()).tasks.map((t) => t.canComplete)).toEqual(standing === "suspended" ? [] : [false]);
    await expect(complete()).rejects.toBeInstanceOf(ForbiddenError);
  }
  await db.update(schema.organizations).set({ standing: "active" }).where(eq(schema.organizations.id, org.id));
  await everyoneWithout(db, org.id, "post");
  expect((await read()).tasks).toMatchObject([{ ...ref, status: "in_progress", canComplete: false }]);
  await expect(complete()).rejects.toBeInstanceOf(ForbiddenError);
  await db
    .delete(schema.organizationMembers)
    .where(and(eq(schema.organizationMembers.orgId, org.id), eq(schema.organizationMembers.userId, who.id)));
  expect(await read()).toEqual({ tasks: [], events: [], unavailable: [] });
  await expect(complete()).rejects.toBeInstanceOf(NotFoundError);
});

test("only personal events overlap [from, to), with wall-clock recurrence, exceptions and individual responses", async () => {
  f = await setup();
  const deps = f;
  const { db, org, owner, general } = deps;
  const bia = await addMember(db, org.id, "member", "bia");
  await addChannelMember(db, owner.id, org.id, general.id, { userId: bia.id });
  const slot = { start: "2026-03-09T13:00:00Z", end: "2026-03-09T14:00:00Z" };
  const create = (title: string, start: string, end: string) =>
    createCalendarEvent(deps, owner.id, org.id, { title, start, end, participants: [] });
  await create("Ends at start", "2026-03-09T03:00:00Z", from);
  await create("Begins at end", to, "2026-03-10T05:00:00Z");
  const overnight = await create("Crosses midnight", "2026-03-09T03:50:00Z", "2026-03-09T04:10:00Z");
  const day = await createCalendarEvent(deps, owner.id, org.id, {
    title: "All day",
    allDay: true,
    startDate: "2026-03-09",
    timezone: "America/New_York",
    participants: [],
  });
  const sunday = await createCalendarEvent(deps, owner.id, org.id, {
    title: "Sundays",
    allDay: true,
    startDate: "2026-03-01",
    timezone: "America/New_York",
    recurrence: "weekly",
    participants: [],
  });
  const spring = await getDougCentralDay(deps, owner.id, "2026-03-08T05:00:00Z", from);
  expect(spring.events.find((e) => e.id === sunday.id)?.end).toBe(from);
  const fall = await getDougCentralDay(deps, owner.id, "2026-11-02T04:30:00Z", "2026-11-02T05:00:00Z");
  expect(fall.events.find((e) => e.id === sunday.id)?.end).toBe("2026-11-02T05:00:00.000Z");
  await createCalendarEvent(deps, bia.id, org.id, { title: "Private", ...slot, participants: [] });
  const channel = await createCalendarEvent(deps, owner.id, org.id, {
    title: "Channel",
    start: "2026-03-09T10:00:00Z",
    end: "2026-03-09T11:00:00Z",
    participants: [],
    channelId: general.id,
  });
  const series = await createCalendarEvent(deps, owner.id, org.id, {
    title: "Weekly",
    start: "2026-03-02T14:00:00Z",
    end: "2026-03-02T15:00:00Z",
    timezone: "America/New_York",
    recurrence: "weekly",
    participants: [person(bia.id)],
  });
  const read = async (id: string) => (await getDougCentralDay({ db }, id, from, to)).events;
  const own = await read(owner.id);
  expect(own.map((e) => e.id)).toEqual([overnight.id, day.id, channel.id, series.id]);
  expect(own[1]).toEqual({ orgId: org.id, id: day.id, title: "All day", start: from, end: to, allDay: true });
  const invited = await read(bia.id);
  expect(invited.map((e) => e.title).sort()).toEqual(["Private", "Weekly"]);
  const weekly = invited.find((e) => e.id === series.id);
  expect(weekly).toMatchObject({ orgId: org.id, start: "2026-03-09T13:00:00.000Z", end: "2026-03-09T14:00:00.000Z" });
  await respondToEvent(deps, bia.id, org.id, series.id, "declined");
  expect((await read(bia.id)).map((e) => e.title)).toEqual(["Private"]);
  const single = { scope: "this" as const, occurrenceStart: slot.start };
  const moved = await updateCalendarEvent(deps, owner.id, org.id, series.id, {
    ...single,
    start: "2026-03-09T17:00:00Z",
    end: "2026-03-09T18:00:00Z",
  });
  expect((await read(owner.id)).filter((e) => e.title === "Weekly").map((e) => e.id)).toEqual([moved.id]);
  await updateCalendarEvent(deps, owner.id, org.id, series.id, { ...single, start: to, end: "2026-03-10T05:00:00Z" });
  expect((await read(owner.id)).some((e) => e.title === "Weekly")).toBe(false);
  await deleteCalendarEvent(deps, owner.id, org.id, series.id, single);
  expect((await read(owner.id)).some((e) => e.title === "Weekly")).toBe(false);
});

test("the full queue survives another workspace's broken calendar", async () => {
  f = await setup();
  const { db, org, owner } = f;
  const tasks = await db
    .insert(schema.issues)
    .values(
      Array.from({ length: 501 }, (_, i) => ({
        orgId: org.id,
        number: i + 1,
        title: String(i),
        createdByType: "person",
        createdById: owner.id,
      })),
    )
    .returning({ id: schema.issues.id });
  await db
    .insert(schema.issueAssignees)
    .values(tasks.map(({ id }) => ({ orgId: org.id, issueId: id, assigneeType: "person", assigneeId: owner.id })));
  const { organization: other } = await createOrganization(db, owner.id, { name: "Other" });
  await db.insert(schema.calendarEvents).values({
    orgId: other.id,
    title: "Bad series",
    createdByType: "person",
    createdById: owner.id,
    startAt: new Date(from),
    endAt: new Date(to),
    rule: { freq: "invalid" },
  });
  const day = await getDougCentralDay(f, owner.id, from, to);
  expect(day.unavailable).toEqual([other.id]);
  expect(day.tasks).toHaveLength(501);
  expect(day.tasks.every((t) => t.orgId === org.id)).toBe(true);
  expect(day.events).toEqual([]);
});
