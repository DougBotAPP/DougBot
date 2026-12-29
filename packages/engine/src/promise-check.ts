import { type Database, rowsOf, sql } from "@dougbot/db";
import { ValidationError } from "./errors";

/**
 * "Antes de você prometer": a deadline a person is typing ("entrego até sexta", "amanhã às 15h") checked against what
 * they already have that day, before the promise leaves. Only their own real commitments are read, as they see them:
 * open tasks they are on with that due date, cards of a board they are a member of due that day, and the meetings of
 * their own calendar. When the day is full, or a meeting runs into the hour promised, the apps offer one quieter
 * alternative in the composer (`packages/client/src/lib/promise-check.ts` finds and rewrites the phrase). Nothing is
 * stored, sent or told anyone: this is a read for the person typing.
 */

export const PROMISE_CHECK = {
  /** Commitments (tasks, cards, meeting hours) from which a day counts as full. */
  busyAt: 3,
  /** Days after the promised one where an alternative is looked for. */
  lookAhead: 7,
  /** A meeting ending this close before the promised time leaves no room to deliver. */
  marginMin: 60,
  /** The latest hour an alternative on the same day is offered at. */
  lastHour: 19,
} as const;

export interface PromiseMeeting {
  title: string;
  /** Local wall time in the person's zone, `HH:MM`. */
  start: string;
  end: string;
}

export interface PromiseDay {
  day: string;
  tasks: number;
  cards: number;
  meetings: PromiseMeeting[];
}

export type PromiseConflict =
  | { kind: "busy_day"; day: string; tasks: number; cards: number; meetings: number }
  | { kind: "meeting"; day: string; title: string; until: string };

export interface PromiseVerdict {
  conflict: PromiseConflict | null;
  /** One quieter moment to promise instead: a day, with a time when one was promised. */
  alternative: { day: string; time?: string } | null;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const minutesOf = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};
const hhmm = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** `YYYY-MM-DD` plus some days, on the calendar alone (no clock, no zone). */
export function addDays(day: string, days: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + days)).toISOString().slice(0, 10);
}

/** 0 Sunday … 6 Saturday. */
export const weekdayOf = (day: string) => new Date(`${day}T12:00:00Z`).getUTCDay();
const weekend = (day: string) => [0, 6].includes(weekdayOf(day));

/** How full a day is: each task and card one, each started hour of meetings one. */
export function loadOf(d: PromiseDay): number {
  const meetingMinutes = d.meetings.reduce((sum, m) => sum + Math.max(0, minutesOf(m.end) - minutesOf(m.start)), 0);
  return d.tasks + d.cards + Math.ceil(meetingMinutes / 60);
}

/**
 * The verdict for a promise on `day` (at `time`, when one was said) given the person's days from `day` on (missing
 * days are empty). Pure: the same days always give the same answer.
 */
export function promiseVerdict(input: { day: string; time?: string; days: PromiseDay[] }): PromiseVerdict {
  const byDay = new Map(input.days.map((d) => [d.day, d]));
  const dayOf = (day: string): PromiseDay => byDay.get(day) ?? { day, tasks: 0, cards: 0, meetings: [] };
  const asked = dayOf(input.day);
  const skipWeekends = !weekend(input.day);

  if (input.time) {
    const at = minutesOf(input.time);
    // A meeting running into the stretch right before the promised hour: no time left to finish.
    const clash = asked.meetings
      .filter((m) => minutesOf(m.start) < at && minutesOf(m.end) > at - PROMISE_CHECK.marginMin)
      .sort((a, b) => minutesOf(b.end) - minutesOf(a.end))[0];
    if (clash) {
      const free = Math.ceil((minutesOf(clash.end) + PROMISE_CHECK.marginMin) / 60) * 60;
      const laterToday = free <= PROMISE_CHECK.lastHour * 60 && !overlaps(asked, free) ? hhmm(free) : null;
      const conflict: PromiseConflict = { kind: "meeting", day: input.day, title: clash.title, until: clash.end };
      if (laterToday) return { conflict, alternative: { day: input.day, time: laterToday } };
      const next = quieterDay(input.day, dayOf, skipWeekends, (d) => !overlaps(d, at));
      return { conflict, alternative: next ? { day: next, time: input.time } : null };
    }
  }

  if (loadOf(asked) < PROMISE_CHECK.busyAt) return { conflict: null, alternative: null };
  const conflict: PromiseConflict = {
    kind: "busy_day",
    day: input.day,
    tasks: asked.tasks,
    cards: asked.cards,
    meetings: asked.meetings.length,
  };
  const next = quieterDay(input.day, dayOf, skipWeekends, (d) => !input.time || !overlaps(d, minutesOf(input.time)));
  return { conflict, alternative: next ? { day: next, ...(input.time ? { time: input.time } : {}) } : null };
}

function overlaps(d: PromiseDay, at: number) {
  return d.meetings.some((m) => minutesOf(m.start) < at && minutesOf(m.end) > at - PROMISE_CHECK.marginMin);
}

/** The first day after `from` (weekdays only, unless the promise was itself for a weekend) that isn't full. */
function quieterDay(
  from: string,
  dayOf: (day: string) => PromiseDay,
  skipWeekends: boolean,
  fits: (d: PromiseDay) => boolean,
): string | null {
  for (let i = 1; i <= PROMISE_CHECK.lookAhead; i++) {
    const day = addDays(from, i);
    if (skipWeekends && weekend(day)) continue;
    const d = dayOf(day);
    if (loadOf(d) < PROMISE_CHECK.busyAt && fits(d)) return day;
  }
  return null;
}

const VALID_ZONES = new Map<string, boolean>();

function validZone(timezone: string) {
  const cached = VALID_ZONES.get(timezone);
  if (cached !== undefined) return cached;
  let ok: boolean;
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
    ok = true;
  } catch {
    ok = false;
  }
  if (VALID_ZONES.size < 256) VALID_ZONES.set(timezone, ok);
  return ok;
}

/**
 * The person's own commitments from `day` through `lookAhead` days after, in their zone. Only what they are on:
 * tasks assigned to them (open), cards they are a member of (not done, not archived) and their own calendar's
 * meetings (private ones count, their titles stay out).
 */
export async function commitmentsFrom(
  db: Database,
  input: { orgId: string; userId: string; day: string; timezone: string },
): Promise<PromiseDay[]> {
  const last = addDays(input.day, PROMISE_CHECK.lookAhead);
  const tasks = rowsOf<{ day: string; n: number }>(
    await db.execute(sql`
      select i.due_date::text as day, count(*)::int as n
      from issues i
      join issue_assignees a on a.issue_id = i.id and a.assignee_type = 'person' and a.assignee_id = ${input.userId}
      where i.org_id = ${input.orgId}::uuid
        and i.status not in ('done', 'canceled')
        and i.due_date between ${input.day}::date and ${last}::date
      group by i.due_date`),
  );
  const cards = rowsOf<{ day: string; n: number }>(
    await db.execute(sql`
      select c.due as day, count(*)::int as n
      from kanban_cards c
      where c.org_id = ${input.orgId}::uuid
        and c.done = false
        and c.archived_at is null
        and c.due between ${input.day} and ${last}
        and c.members @> ${JSON.stringify([{ type: "person", id: input.userId }])}::jsonb
      group by c.due`),
  );
  const meetings = rowsOf<{ day: string; title: string; start: string; finish: string; private: boolean }>(
    await db.execute(sql`
      select to_char(e.start_at at time zone ${input.timezone}, 'YYYY-MM-DD') as day,
             e.title,
             e.is_private as private,
             to_char(e.start_at at time zone ${input.timezone}, 'HH24:MI') as start,
             case when (e.end_at at time zone ${input.timezone})::date > (e.start_at at time zone ${input.timezone})::date
               then '23:59' else to_char(e.end_at at time zone ${input.timezone}, 'HH24:MI') end as finish
      from meeting_scheduled_events e
      where e.org_id = ${input.orgId}::uuid
        and e.owner_user_id = ${input.userId}
        and (e.start_at at time zone ${input.timezone})::date between ${input.day}::date and ${last}::date
      order by e.start_at`),
  );
  const days = new Map<string, PromiseDay>();
  const at = (day: string) => {
    let d = days.get(day);
    if (!d) {
      d = { day, tasks: 0, cards: 0, meetings: [] };
      days.set(day, d);
    }
    return d;
  };
  for (const r of tasks) at(r.day).tasks += Number(r.n);
  for (const r of cards) at(r.day).cards += Number(r.n);
  for (const r of meetings) at(r.day).meetings.push({ title: r.private ? "" : r.title, start: r.start, end: r.finish });
  return [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
}

/** `POST …/promise-check`: the person's own days read, then `promiseVerdict`. */
export async function checkPromise(
  db: Database,
  input: { orgId: string; userId: string; day: string; time?: string | null; timezone: string },
): Promise<PromiseVerdict> {
  if (!DAY.test(input.day)) throw new ValidationError("A day is YYYY-MM-DD", "promise.bad_day");
  if (input.time && !TIME.test(input.time)) throw new ValidationError("A time is HH:MM", "promise.bad_time");
  if (!validZone(input.timezone)) throw new ValidationError("Unknown time zone", "promise.bad_timezone");
  const days = await commitmentsFrom(db, input);
  return promiseVerdict({ day: input.day, ...(input.time ? { time: input.time } : {}), days });
}
