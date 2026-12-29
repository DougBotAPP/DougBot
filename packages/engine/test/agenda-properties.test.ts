import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import {
  AGENDA_MOVES_MAX,
  calendarRange,
  confirmCalendarProposal,
  createCalendarEvent,
  dismissCalendarProposal,
  drainOutbox,
  findFreeTime,
  personAgenda,
  planTasks,
  postPersonMessage,
  proposeCalendarEvent,
  respondToEvent,
  updateCalendarEvent,
  ValidationError,
} from "../src";
import { addMember, setupEach } from "./fixtures";
import { waitForWriter } from "./wait-for-writer";

const setup = setupEach(afterEach);
const day = "2028-02-29";
const now = new Date(`${day}T09:00:00Z`);
const range = { from: now.toISOString(), to: "2028-03-03T00:00:00Z", lastDay: "2028-03-02" };
const id = (i: number) => `0193bcde-0000-4000-8000-${String(i).padStart(12, "0")}`;
const { issues, issueAssignees, calendarEvents, calendarProposals, messages } = schema;

async function board(n: number) {
  const f = await setup();
  const { db, org, owner } = f;
  const rows = Array.from({ length: n }, (_, i) => ({
    id: id(i),
    orgId: org.id,
    number: i + 1,
    title: `Delivery ${i}`,
    createdByType: "person",
    createdById: owner.id,
  }));
  await db.insert(issues).values(rows);
  await db.insert(issueAssignees).values(
    rows.map(({ id: issueId }) => ({
      orgId: org.id,
      issueId,
      assigneeType: "person",
      assigneeId: owner.id,
      planMinutes: 35,
    })),
  );
  const plan = (moves: Parameters<typeof planTasks>[3]) => planTasks({ ...f, now: () => now }, owner.id, org.id, moves);
  const read = () => db.select().from(issueAssignees).orderBy(issueAssignees.issueId);
  return { ...f, plan, read };
}

test("all plan sizes have one query bound and preserve omitted durations, explicit nulls and reminder cutoffs", async () => {
  const { plan, read } = await board(AGENDA_MOVES_MAX);
  const counts = [];
  for (const n of [1, 2, 12, AGENDA_MOVES_MAX]) {
    const moves = Array.from({ length: n }, (_, i) => ({
      issueId: id(i),
      day,
      at: new Date(+now + i * 60000).toISOString(),
      ...(i % 3 === 0 ? {} : { minutes: i % 3 === 1 ? null : 60 }),
    }));
    const result = await countQueries(() => plan([...moves].reverse()));
    counts.push(result.queries);
    const actual = await read();
    for (const [i, m] of moves.entries()) {
      expect(actual[i]).toMatchObject({
        planDay: day,
        planAt: new Date(m.at),
        planMinutes: i % 3 === 0 ? 35 : i % 3 === 1 ? null : 60,
        planRemindedAt: i < 12 ? new Date(m.at) : null,
      });
    }
  }
  expect(new Set(counts).size).toBe(1);
});

test("a task UUID has one spelling in the database even when moved twice", async () => {
  const { plan, read } = await board(2);
  for (const upper of [true, false]) {
    const first = upper ? id(1).toUpperCase() : id(1);
    const last = upper ? id(1) : id(1).toUpperCase();
    await plan([
      { issueId: first, day: null, at: null, minutes: 6 },
      { issueId: last, day, at: null, minutes: 8 },
    ]);
    expect((await read())[1]).toMatchObject({ planDay: day, planMinutes: 8 });
  }
});

test("impossible days fail validation and an invalid move rolls the entire plan back", async () => {
  const { plan, read, owner, org, ...f } = await board(3);
  const original = await read();
  for (const invalid of ["0000-01-01", "2027-02-29", "2028-02-30", "2028-04-31", "2028-00-01", "2028-01-00"]) {
    await expect(
      plan([
        { issueId: id(0), day, at: null },
        { issueId: id(1), day: invalid, at: null },
      ]),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(personAgenda(f, owner.id, org.id, { ...range, lastDay: invalid })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(await read()).toEqual(original);
  }
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "an assignee removed while the planner waits aborts the other updates",
  async () => {
    const { db, plan, read } = await board(3);
    for (const missing of [2, 0]) {
      let result: Promise<unknown> | undefined;
      await db.transaction(async (tx) => {
        await tx.delete(issueAssignees).where(eq(issueAssignees.issueId, id(missing)));
        result = plan([1, missing].map((i) => ({ issueId: id(i), day, at: null }))).catch((error) => error);
        await waitForWriter(tx);
      });
      const failure = await result;
      expect(failure).toBeInstanceOf(ValidationError);
      expect((await read()).every((r) => r.planDay === null)).toBe(true);
    }
  },
);

test("free time respects the entire local business day even for slots ending after midnight", async () => {
  const { db, org } = await setup();
  for (const timezone of ["UTC", "America/New_York", "Asia/Kathmandu", "Pacific/Auckland"])
    for (const durationMinutes of [15, 30, 45, 90, 540, 600]) {
      const fmt = new Intl.DateTimeFormat("en-GB", {
        timeZone: timezone,
        hourCycle: "h23",
        hour: "2-digit",
        minute: "2-digit",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        weekday: "short",
      });
      const from = new Date("2028-03-10T00:00Z");
      const slots = await findFreeTime(db, org.id, [], { timezone, durationMinutes, from, days: 5, limit: 300 });
      if (durationMinutes <= 90) expect(slots.length).toBeGreaterThan(0);
      for (const slot of slots) {
        const a = fmt.format(new Date(slot.start)),
          b = fmt.format(new Date(slot.end));
        expect(a.slice(0, -5)).toEqual(b.slice(0, -5));
        expect(a).not.toMatch(/^(Sat|Sun)/);
        expect(a.slice(-5) >= "09:00" && b.slice(-5) <= "18:00").toBe(true);
        expect(Date.parse(slot.end) - Date.parse(slot.start)).toBe(durationMinutes * 60000);
      }
    }
});

test("d4a0348250: the personal agenda matches the calendar for invitations, refusals and edited occurrences", async () => {
  const f = await setup();
  const { db, org, owner, general } = f;
  const reader = await addMember(db, org.id, "member", "Lu");
  const guests = [{ type: "person" as const, id: reader.id }];
  const common = { start: now.toISOString(), end: new Date(+now + 3600000).toISOString(), channelId: general.id };
  await createCalendarEvent(f, owner.id, org.id, { ...common, title: "Channel only", participants: [] });
  const meeting = await createCalendarEvent(f, owner.id, org.id, {
    ...common,
    title: "Standup",
    participants: guests,
    rule: { freq: "daily" },
  });
  const changed = await updateCalendarEvent(f, owner.id, org.id, meeting.id, {
    scope: "this",
    title: "Special",
    occurrenceStart: "2028-03-01T09:00:00.000Z",
  });
  for (const target of [meeting, changed])
    for (const status of ["accepted", "declined", "accepted"] as const) {
      await respondToEvent(f, reader.id, org.id, target.id, status);
      const full = await calendarRange(f, reader.id, org.id, range.from, range.to);
      const agenda = await personAgenda(f, reader.id, org.id, range);
      const expected = full.events.filter((e) =>
        e.rsvp.some((p) => p.type === "person" && p.id === reader.id && p.status !== "declined"),
      );
      expect(agenda.events.map((e) => [e.id, e.start, e.end, e.title, e.others])).toEqual(
        expected.map((e) => [e.id, e.start, e.end, e.title, e.participants.length - 1]),
      );
      expect(agenda.events.every((e) => e.title !== "Channel only")).toBe(true);
      expect(agenda.events.filter((e) => e.start.startsWith("2028-03-01"))).toHaveLength(
        target === changed && status === "declined" ? 0 : 1,
      );
    }
});

test("742d1f0eab, 2fb82318bb: proposal cards preserve their localized title and concurrent decisions create at most one event", async () => {
  const f = await setup();
  const { db, org, owner, agent, general } = f;
  const q = await postPersonMessage(f, owner.id, org.id, general.id, { body: "@dev schedule" });
  await drainOutbox(db, f.handlers);
  const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, q.id));
  if (!run) throw Error("missing run");
  const context = {
    orgId: org.id,
    channelId: general.id,
    agentId: agent.id,
    runId: run.id,
    threadRootId: q.id,
    triggerMessageId: q.id,
  };
  const reader = await addMember(db, org.id, "member", "Guest");
  for (const [i, actions] of ["cc", "dd", "cd", "dc", "ccdc"].entries()) {
    const title = ["Encontro", "会議", "Call 🎙️", "منصة", "Revisão"][i] ?? "Meeting";
    const proposal = await proposeCalendarEvent(f, context, {
      title,
      start: now.toISOString(),
      end: new Date(+now + 1800000).toISOString(),
      participants: [{ type: "person", id: reader.id }],
    });
    const args = [f, owner.id, org.id, proposal.id] as const;
    const [p] = await db.select().from(calendarProposals).where(eq(calendarProposals.id, proposal.id));
    const card = async () =>
      (
        await db
          .select()
          .from(messages)
          .where(eq(messages.id, p?.messageId ?? ""))
      )[0];
    expect((await card())?.meta).toMatchObject({
      bodyCode: "calendar_proposal",
      bodyParams: { title },
      calendarProposal: { id: proposal.id, status: "pending" },
    });
    expect((await personAgenda(f, owner.id, org.id, range)).proposals).toEqual([proposal]);
    expect((await personAgenda(f, reader.id, org.id, range)).proposals).toEqual([]);
    const attempts = await Promise.allSettled(
      [...actions].map((a) => (a === "c" ? confirmCalendarProposal(...args) : dismissCalendarProposal(...args))),
    );
    const winners = attempts.flatMap((r, j) => (r.status === "fulfilled" ? [actions[j]] : []));
    expect(winners).toHaveLength(1);
    const confirmed = winners[0] === "c";
    expect(await db.select().from(calendarEvents).where(eq(calendarEvents.title, title))).toHaveLength(
      confirmed ? 1 : 0,
    );
    expect((await card())?.meta).toMatchObject({
      bodyCode: "calendar_proposal",
      bodyParams: { title },
      calendarProposal: { id: proposal.id, status: confirmed ? "confirmed" : "dismissed" },
    });
    expect((await personAgenda(f, owner.id, org.id, range)).proposals).toEqual([]);
  }
});

test("free time agrees with a stepped search through unsorted overlapping blocks, including shared meetings", async () => {
  const f = await setup();
  const { db, org, owner, agent } = f;
  const people = [
    { type: "person" as const, id: owner.id },
    { type: "agent" as const, id: agent.id },
  ];
  const blocks = [
    [135, 175],
    [29, 46],
    [60, 150],
    [420, 465],
    [1, 8],
    [220, 295],
    [440, 555],
  ] as const;
  const iso = (minutes: number) => new Date(+now + minutes * 60000).toISOString();
  for (const [i, [start, end]] of blocks.entries())
    await createCalendarEvent(f, owner.id, org.id, {
      title: String(i),
      start: iso(start),
      end: iso(end),
      participants: people,
    });
  for (const durationMinutes of [15, 30, 35, 45, 75, 90, 120, 240])
    for (const offset of [0, 1, 180, 205]) {
      const slots = await findFreeTime(db, org.id, people, {
        from: new Date(iso(offset)),
        days: 1,
        timezone: "UTC",
        durationMinutes,
        limit: 100,
      });
      const expected = [];
      for (let t = Math.ceil(offset / 30) * 30; t + durationMinutes <= 540; ) {
        if (blocks.some(([a, b]) => a < t + durationMinutes && t < b)) t += 30;
        else {
          expected.push({ start: iso(t), end: iso(t + durationMinutes) });
          t += durationMinutes;
        }
      }
      expect(slots.filter((s) => s.start.startsWith(day))).toEqual(expected);
    }
});

test("a person and an agent with the same id have distinct calendars", async () => {
  const { db, org, owner, agent } = await setup();
  const [meeting] = await db
    .insert(calendarEvents)
    .values({
      orgId: org.id,
      createdByType: "person",
      createdById: owner.id,
      title: "Call",
      startAt: now,
      endAt: new Date(+now + 3600000),
    })
    .returning();
  if (!meeting) throw Error("missing event");
  await db
    .insert(schema.calendarAttendees)
    .values({ orgId: org.id, eventId: meeting.id, attendeeType: "agent", attendeeId: agent.id });
  for (const type of ["person", "agent"] as const) {
    const first = await findFreeTime(db, org.id, [{ type, id: agent.id }], {
      from: now,
      days: 1,
      timezone: "UTC",
      durationMinutes: 30,
      limit: 1,
    });
    expect(first[0]?.start).toBe(new Date(+now + (type === "agent" ? 3600000 : 0)).toISOString());
  }
});

test("moving an occurrence across either range boundary frees its old slot even after declining the edit", async () => {
  const f = await setup();
  const { db, org, owner } = f;
  const reader = await addMember(db, org.id, "member", "Lu");
  const participants = [{ type: "person" as const, id: reader.id }];
  const iso = (hours: number) => new Date(+now + hours * 3600000).toISOString();
  const meeting = await createCalendarEvent(f, owner.id, org.id, {
    title: "Series",
    start: iso(0),
    end: iso(1),
    participants,
    rule: { freq: "daily" },
  });
  const window = { from: iso(24), to: iso(31), lastDay: "2028-03-01" };
  for (const hour of [27, 24 * 5, 3]) {
    const edited = await updateCalendarEvent(f, owner.id, org.id, meeting.id, {
      scope: "this",
      occurrenceStart: iso(24),
      start: iso(hour),
      end: iso(hour + 1),
    });
    for (const status of ["accepted", "declined"] as const) {
      await respondToEvent(f, reader.id, org.id, edited.id, status);
      const shouldShow = status === "accepted" && hour === 27;
      const agenda = await personAgenda(f, reader.id, org.id, window);
      const full = await calendarRange(f, reader.id, org.id, window.from, window.to);
      const slots = await findFreeTime(db, org.id, participants, {
        from: new Date(window.from),
        days: 1,
        durationMinutes: 60,
        limit: 9,
        timezone: "UTC",
      });
      expect({
        agenda: agenda.events.map((e) => e.start),
        calendar: full.events.map((e) => e.start),
        free: slots.map((s) => s.start),
      }).toEqual({
        agenda: shouldShow ? [iso(27)] : [],
        calendar: hour === 27 ? [iso(27)] : [],
        free: Array.from({ length: 9 }, (_, i) => 24 + i)
          .filter((h) => !(shouldShow && h === 27))
          .map(iso),
      });
    }
  }
});

test("splitting a finite series beyond the display limit keeps exactly the remaining slots", async () => {
  const f = await setup();
  const { org, owner } = f;
  const iso = (index: number) => new Date(+now + index * 86400000).toISOString();
  for (const index of [399, 400, 401, 550]) {
    const count = index + 3;
    const series = await createCalendarEvent(f, owner.id, org.id, {
      title: "Series",
      start: iso(0),
      end: new Date(+now + 3600000).toISOString(),
      participants: [],
      timezone: "UTC",
      rule: { freq: "daily", count },
    });
    const tail = await updateCalendarEvent(f, owner.id, org.id, series.id, {
      title: "Tail",
      scope: "following",
      occurrenceStart: iso(index),
    });
    expect(tail.rule?.count).toBe(3);
    const list = await calendarRange(f, owner.id, org.id, iso(index - 1), iso(count + 2));
    expect(list.events.filter((e) => e.seriesId === series.id || e.seriesId === tail.id).map((e) => e.start)).toEqual(
      [index - 1, index, index + 1, index + 2].map(iso),
    );
  }
});
