import { holdEvents } from "@dougbot/adapters";
import { and, type Database, eq, gt, inArray, isNotNull, isNull, lt, ne, or, schema, sql } from "@dougbot/db";
import { eventTimes, occurrences } from "./calendar";
import { DOUG_CENTRAL_TIMEOUT_MS, type DougCentralDeps, dougCentralMemberships, withinTime } from "./doug-central";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { updateIssue } from "./issues";
import { can, getMembership, type Membership } from "./organizations";
import { localDate } from "./rrule";
import { readRefusal, workRefusal } from "./standing";
import { taskSeenSql } from "./task-access";
import { QUEUE_STATUSES, queueJoin, queueOrder } from "./task-queue";
import { agendaEnd } from "./team-agenda";

const { issues, issueAssignees, calendarEvents, calendarAttendees } = schema;
const DAY_MS = 86_400_000;

/** The same queue and audience for a read and a completion. A number is local to one workspace. */
const mine = (m: Membership, userId: string) =>
  and(
    eq(issues.orgId, m.orgId),
    eq(issueAssignees.orgId, m.orgId),
    eq(issueAssignees.assigneeType, "person"),
    eq(issueAssignees.assigneeId, userId),
    inArray(issues.status, [...QUEUE_STATUSES]),
    can(m, "administrator") ? undefined : taskSeenSql("issues", sql`${userId}::text`, { notAdmin: true }),
  );

async function openTasksBatch(db: Database, memberships: Membership[], userId: string, admin: boolean) {
  if (memberships.length === 0) return new Map<string, ReturnType<typeof toTaskView>[]>();
  const orgIds = memberships.map((m) => m.orgId);
  const byOrgMeta = new Map(memberships.map((m) => [m.orgId, !workRefusal(m.standing) && can(m, "post")]));
  // listIssues caps the board at 500. Read just these fields for the person's whole queue, regardless of due date.
  const rows = await db
    .select({
      orgId: issues.orgId,
      id: issues.id,
      number: issues.number,
      title: issues.title,
      status: issues.status,
      priority: issues.priority,
      dueDate: issues.dueDate,
    })
    .from(issues)
    .innerJoin(issueAssignees, and(queueJoin, eq(issueAssignees.orgId, issues.orgId)))
    .where(
      and(
        inArray(issues.orgId, orgIds),
        inArray(issueAssignees.orgId, orgIds),
        eq(issueAssignees.assigneeType, "person"),
        eq(issueAssignees.assigneeId, userId),
        inArray(issues.status, [...QUEUE_STATUSES]),
        admin ? undefined : taskSeenSql("issues", sql`${userId}::text`, { notAdmin: true }),
      ),
    )
    .orderBy(...queueOrder());
  const grouped = new Map<string, ReturnType<typeof toTaskView>[]>();
  for (const row of rows) {
    const item = toTaskView(row, byOrgMeta.get(row.orgId) ?? false);
    const list = grouped.get(row.orgId);
    if (list) list.push(item);
    else grouped.set(row.orgId, [item]);
  }
  return grouped;
}

const toTaskView = (
  row: {
    orgId: string;
    id: string;
    number: number;
    title: string;
    status: string;
    priority: typeof issues.$inferSelect.priority;
    dueDate: string | null;
  },
  canComplete: boolean,
) => ({ ...row, status: row.status as (typeof QUEUE_STATUSES)[number], canComplete });

async function personalEventRowsBatch(db: Database, orgIds: string[], userId: string, from: Date, to: Date) {
  if (orgIds.length === 0) return new Map<string, PersonalEventRow[]>();
  // Calendar readers also see their channels' events. Here only the creator and invited people have a slot.
  const e = calendarEvents;
  const a = calendarAttendees;
  const previousDay = new Date(from.getTime() - DAY_MS);
  const rows = await db
    .select({
      orgId: e.orgId,
      id: e.id,
      title: e.title,
      startAt: e.startAt,
      endAt: e.endAt,
      allDay: e.allDay,
      timezone: e.timezone,
      recurrence: e.recurrence,
      rule: e.rule,
      exdates: e.exdates,
      overrideOf: e.overrideOf,
      originalStart: e.originalStart,
      response: a.status,
    })
    .from(e)
    .leftJoin(a, and(eq(a.orgId, e.orgId), eq(a.eventId, e.id), eq(a.attendeeType, "person"), eq(a.attendeeId, userId)))
    .where(
      and(
        inArray(e.orgId, orgIds),
        isNull(e.deletedAt),
        or(isNotNull(a.id), and(eq(e.createdByType, "person"), eq(e.createdById, userId))),
        or(
          and(lt(e.startAt, to), or(gt(e.endAt, from), ne(e.recurrence, "none"), isNotNull(e.rule))),
          // A moved occurrence can replace a slot here even when its new time falls outside the day.
          // Bound that lookup by the original duration, with the same allowance for whole days as below.
          and(
            lt(e.originalStart, to),
            sql`exists (select 1 from ${e} s where s.id = ${e.overrideOf} and s.org_id = ${e.orgId}
              and ${e.originalStart} + (s.end_at - s.start_at) > ${previousDay.toISOString()}::timestamptz)`,
          ),
        ),
      ),
    );
  const grouped = new Map<string, PersonalEventRow[]>();
  for (const row of rows) {
    const list = grouped.get(row.orgId);
    if (list) list.push(row);
    else grouped.set(row.orgId, [row]);
  }
  return grouped;
}

type PersonalEventRow = {
  orgId: string;
  id: string;
  title: string;
  startAt: Date;
  endAt: Date;
  allDay: boolean;
  timezone: string;
  recurrence: typeof calendarEvents.$inferSelect.recurrence;
  rule: typeof calendarEvents.$inferSelect.rule;
  exdates: typeof calendarEvents.$inferSelect.exdates;
  overrideOf: string | null;
  originalStart: Date | null;
  response: typeof calendarAttendees.$inferSelect.status | null;
};

function expandPersonalEvents(orgId: string, rows: PersonalEventRow[], from: Date, to: Date) {
  const previousDay = new Date(from.getTime() - DAY_MS);
  const replaced = new Set(
    rows.filter((r) => r.overrideOf && r.originalStart).map((r) => `${r.overrideOf}|${r.originalStart?.toISOString()}`),
  );
  return rows.flatMap((row) => {
    if (row.response === "declined") return [];
    // occurrences keeps the elapsed duration. For whole days, include the previous midnight as well and
    // recompute the end in local dates so a 23-hour Sunday doesn't appear again on Monday (or lose an hour in fall).
    const { timezone, allDay, id, title } = row;
    const days =
      allDay && (row.rule || row.recurrence !== "none")
        ? (Date.parse(localDate(row.endAt, timezone)) - Date.parse(localDate(row.startAt, timezone))) / DAY_MS
        : 0;
    return occurrences(row, days ? previousDay : from, to).flatMap((slot) => {
      if (slot.occurrenceStart && replaced.has(`${id}|${slot.occurrenceStart}`)) return [];
      let { start, end } = slot;
      if (days && slot.occurrenceStart) {
        const startDate = localDate(start, timezone);
        ({ start, end } = eventTimes({ allDay, startDate, endDate: agendaEnd(startDate, days) }, timezone));
      }
      if (end <= from || start >= to) return [];
      return [{ orgId, id, title, start: start.toISOString(), end: end.toISOString(), allDay }];
    });
  });
}

export async function getDougCentralDay(deps: DougCentralDeps, userId: string, fromIso: string, toIso: string) {
  const from = new Date(fromIso);
  const to = new Date(toIso);
  // Two local midnights can be more than 24 hours apart when the clock goes back.
  if (!(from < to) || to.getTime() - from.getTime() > 26 * 3_600_000) {
    throw new ValidationError("Expected a day with to after from");
  }
  const memberships = await dougCentralMemberships(deps, userId);
  const readable = memberships.filter((m) => !readRefusal(m.standing) && can(m, "read"));
  if (readable.length === 0) return { tasks: [], events: [], unavailable: [] };
  const adminOrgs = readable.filter((m) => can(m, "administrator"));
  const memberOrgs = readable.filter((m) => !can(m, "administrator"));
  let adminTasks: Map<string, ReturnType<typeof toTaskView>[]>;
  let memberTasks: Map<string, ReturnType<typeof toTaskView>[]>;
  let eventRowsByOrg: Map<string, PersonalEventRow[]>;
  try {
    [adminTasks, memberTasks, eventRowsByOrg] = await withinTime(
      Promise.all([
        openTasksBatch(deps.db, adminOrgs, userId, true),
        openTasksBatch(deps.db, memberOrgs, userId, false),
        personalEventRowsBatch(
          deps.db,
          readable.map((m) => m.orgId),
          userId,
          from,
          to,
        ),
      ]),
      deps.timeoutMs ?? DOUG_CENTRAL_TIMEOUT_MS,
    );
  } catch {
    return { tasks: [], events: [], unavailable: readable.map((m) => m.orgId) };
  }
  const tasks: ReturnType<typeof toTaskView>[] = [];
  const events: ReturnType<typeof expandPersonalEvents> = [];
  const unavailable: string[] = [];
  for (const m of readable) {
    try {
      const orgEvents = expandPersonalEvents(m.orgId, eventRowsByOrg.get(m.orgId) ?? [], from, to);
      const orgTasks = (can(m, "administrator") ? adminTasks : memberTasks).get(m.orgId) ?? [];
      tasks.push(...orgTasks);
      events.push(...orgEvents);
    } catch {
      unavailable.push(m.orgId);
    }
  }
  return {
    tasks,
    events: events.sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id)),
    unavailable,
  };
}

export async function completeDougCentralTask(
  deps: DougCentralDeps,
  userId: string,
  { orgId, id }: { orgId: string; id: string },
) {
  const events = holdEvents(deps.pubsub);
  await deps.db.transaction(async (db) => {
    const membership = await getMembership(db, userId, orgId);
    if (!membership || deps.hidden?.(membership)) {
      throw new NotFoundError("You are not in this workspace", "doug_central.not_member");
    }
    const refusal = workRefusal(membership.standing);
    if (refusal) throw refusal;
    if (!can(membership, "post")) throw new ForbiddenError();
    // Keep both the task and this person's assignment locked through updateIssue's status change.
    const [task] = await db
      .select({ id: issues.id })
      .from(issues)
      .innerJoin(issueAssignees, queueJoin)
      .where(and(eq(issues.id, id), mine(membership, userId)))
      .for("update");
    if (!task) throw new NotFoundError("Issue not found");
    await updateIssue({ db, pubsub: events.pubsub }, { type: "person", userId }, orgId, id, { status: "done" });
  });
  await events.flush();
  return { orgId, id };
}
