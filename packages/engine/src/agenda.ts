import type { PubSub } from "@dougbot/adapters";
import {
  and,
  type Database,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  rowsOf,
  schema,
  sql,
} from "@dougbot/db";
import { type CalendarProposalView, calendarRange } from "./calendar";
import { ValidationError } from "./errors";
import { publishUserEvent } from "./events";
import { assigneesOf } from "./issue-assignees";
import {
  agentWorkOnIssues,
  announceUpdatedIssues,
  createIssue,
  type IssueDeps,
  type IssuePriority,
  type IssueWork,
  updateIssue,
} from "./issues";
import { isValidTimeZone } from "./management";
import { freshExternalCalendars, type MeetingHubDeps } from "./meetings-hub";
import { notify } from "./notifications";
import { requirePermission } from "./organizations";
import { enqueueIndexes } from "./search";
import { taskSeenSql } from "./task-access";
import { queueJoin, queueOrder } from "./task-queue";
import { cleanRepeat, type RepeatRule } from "./task-repeat";

/**
 * Agenda (docs/adr/doug-0222-agenda.md): one person's days, their meetings and their tasks on one line, with what
 * their agents are doing beside it. When a person means to do a task is theirs (`issue_assignees.plan_*`); the task's
 * deadline is the task's.
 */

const { issues, issueAssignees, issueActivity, issueProjects, meetingScheduledEvents } = schema;

/** Days the agenda reads at once. */
export const AGENDA_DAYS_MAX = 45;
const TASKS_MAX = 400;
const TEAM_MAX = 60;
/** The most one press moves: a day's tasks fitted at once. */
export const AGENDA_MOVES_MAX = 60;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** How long before its time a task is said. */
export const REMIND_BEFORE_MS = 10 * 60_000;
/** A time set this close is one the person has just chosen: no reminder of it. */
const JUST_SET_MS = 12 * 60_000;

export interface AgendaEventView {
  id: string;
  provider: "internal" | "google_calendar" | "microsoft_teams";
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  /** All-day: the local days, inclusive. */
  startDate: string | null;
  endDate: string | null;
  location: string | null;
  /** How many go besides the person. */
  others: number;
  /** A call whose link `agendaMeetingLink` opens. */
  call: "google_meet" | "microsoft_teams" | null;
}

export interface AgendaTaskView {
  id: string;
  number: number;
  title: string;
  status: "todo" | "in_progress" | "done";
  priority: IssuePriority;
  /** The deadline, the task's own. */
  dueDate: string | null;
  /** This person's plan: the day, the time and how long. */
  day: string | null;
  at: string | null;
  minutes: number | null;
  project: { id: string; name: string; color: string } | null;
  repeat: RepeatRule | null;
  blocked: boolean;
  assignees: { type: "person" | "agent"; id: string }[];
  /** Only this person's, made by them: its deadline follows their plan while both are the same day. */
  own: boolean;
  /** Done: when. */
  doneAt: string | null;
}

export interface AgendaTeamView {
  id: string;
  number: number;
  title: string;
  agentId: string;
  status: "todo" | "in_progress" | "in_review";
  /** `review` waits on a person's look; else what the agent's run is doing (null: nothing yet). */
  state: "review" | IssueWork["state"] | null;
  runId: string | null;
  since: string;
}

export interface AgendaView {
  events: AgendaEventView[];
  tasks: AgendaTaskView[];
  done: AgendaTaskView[];
  team: AgendaTeamView[];
  proposals: CalendarProposalView[];
  /** `connected`: a calendar outside DougBot is read here. `syncing`: it is being read now, ask again shortly. */
  calendar: { connected: boolean; syncing: boolean };
}

export interface AgendaDeps extends IssueDeps {
  /** The person's calendars; null: only DougBot's. */
  hub?: MeetingHubDeps | null;
  now?: () => Date;
}

const checkDay = (value: string, name: string) => {
  if (!DAY.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`)))
    throw new ValidationError(`${name} must be a date (YYYY-MM-DD)`);
  return value;
};
const instant = (value: string, name: string) => {
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) throw new ValidationError(`${name} must be a time (ISO 8601)`);
  return at;
};

const taskFields = {
  id: issues.id,
  number: issues.number,
  title: issues.title,
  status: issues.status,
  priority: issues.priority,
  dueDate: issues.dueDate,
  blocked: issues.blocked,
  repeat: issues.repeat,
  createdByType: issues.createdByType,
  createdById: issues.createdById,
  updatedAt: issues.updatedAt,
  day: issueAssignees.planDay,
  at: issueAssignees.planAt,
  minutes: issueAssignees.planMinutes,
  projectId: issueProjects.id,
  projectName: issueProjects.name,
  projectColor: issueProjects.color,
};

/**
 * The person's agenda from `from` to `to` (instants; `today` and the days are the person's own calendar): meetings of
 * DougBot's calendar and the ones connected, their open tasks up to the last day and the ones with no date, what they
 * finished since `from`, and the tasks of theirs that agents have.
 */
export async function personAgenda(
  deps: AgendaDeps,
  userId: string,
  orgId: string,
  query: { from: string; to: string; lastDay: string },
): Promise<AgendaView> {
  const { db } = deps;
  await requirePermission(db, userId, orgId, "read");
  const from = instant(query.from, "from");
  const to = instant(query.to, "to");
  const lastDay = checkDay(query.lastDay, "lastDay");
  if (to <= from) throw new ValidationError("to must be after from");
  if (to.getTime() - from.getTime() > AGENDA_DAYS_MAX * 86_400_000) throw new ValidationError("The range is too long");
  const me = sql`${userId}::text`;
  const mine = and(
    eq(issues.orgId, orgId),
    eq(issueAssignees.assigneeType, "person"),
    eq(issueAssignees.assigneeId, userId),
    taskSeenSql("issues", me),
  );
  const tasksOf = () =>
    db
      .select(taskFields)
      .from(issues)
      .innerJoin(issueAssignees, queueJoin)
      .leftJoin(issueProjects, eq(issueProjects.id, issues.projectId));
  // The calendars outside are read again first when their last read is old; a slow one is not waited for.
  const calendar = deps.hub
    ? await freshExternalCalendars(deps.hub, userId, orgId).catch(() => ({ connected: false, syncing: false }))
    : { connected: false, syncing: false };
  const [range, outside, open, finished, team] = await Promise.all([
    calendarRange({ db, pubsub: deps.pubsub }, userId, orgId, query.from, query.to),
    db
      .select()
      .from(meetingScheduledEvents)
      .where(
        and(
          eq(meetingScheduledEvents.orgId, orgId),
          eq(meetingScheduledEvents.ownerUserId, userId),
          ne(meetingScheduledEvents.provider, "internal"),
          gt(meetingScheduledEvents.endAt, from),
          lte(meetingScheduledEvents.startAt, to),
        ),
      )
      .orderBy(meetingScheduledEvents.startAt)
      .limit(300),
    tasksOf()
      .where(
        and(
          mine,
          inArray(issues.status, ["todo", "in_progress"]),
          or(
            sql`coalesce(${issueAssignees.planDay}, ${issues.dueDate}) <= ${lastDay}::date`,
            and(isNull(issueAssignees.planDay), isNull(issues.dueDate)),
          ),
        ),
      )
      .orderBy(sql`coalesce(${issueAssignees.planDay}, ${issues.dueDate}) asc nulls last`, ...queueOrder())
      .limit(TASKS_MAX),
    tasksOf()
      .where(and(mine, eq(issues.status, "done"), gte(issues.updatedAt, from)))
      .limit(100),
    teamOf(db, userId, orgId),
  ]);
  const doneAt = await finishedAt(
    db,
    finished.map((t) => t.id),
    from,
  );
  const assignees = await assigneesOf(
    db,
    [...open, ...finished].map((t) => t.id),
  );
  const view = (r: (typeof open)[number]): AgendaTaskView => {
    const who = assignees.get(r.id) ?? [];
    return {
      id: r.id,
      number: r.number,
      title: r.title,
      status: r.status as AgendaTaskView["status"],
      priority: r.priority,
      dueDate: r.dueDate,
      day: r.day,
      at: r.at?.toISOString() ?? null,
      minutes: r.minutes,
      project: r.projectId ? { id: r.projectId, name: r.projectName ?? "", color: r.projectColor ?? "graphite" } : null,
      repeat: (r.repeat?.rule as RepeatRule | null | undefined) ?? null,
      blocked: r.blocked !== null,
      assignees: who,
      own: who.length === 1 && r.createdByType === "person" && r.createdById === userId,
      doneAt: doneAt.get(r.id) ?? null,
    };
  };
  return {
    events: [
      ...range.events
        // Theirs only: not a channel's they weren't asked to, nor one they said no to.
        .filter((e) => e.rsvp.some((a) => a.type === "person" && a.id === userId && a.status !== "declined"))
        .map(
          (e): AgendaEventView => ({
            id: e.id,
            provider: "internal",
            title: e.title,
            start: e.start,
            end: e.end,
            allDay: e.allDay,
            startDate: e.startDate,
            endDate: e.endDate,
            location: e.location,
            others: e.participants.filter((p) => !(p.type === "person" && p.id === userId)).length,
            call: null,
          }),
        ),
      ...outside.map(
        (e): AgendaEventView => ({
          id: e.id,
          provider: e.provider as AgendaEventView["provider"],
          title: e.title,
          start: e.startAt.toISOString(),
          end: e.endAt.toISOString(),
          allDay: false,
          startDate: null,
          endDate: null,
          location: null,
          others: Math.max(0, (Array.isArray(e.attendees) ? e.attendees.length : 0) - 1),
          call: e.urlHash ? ((e.platform as AgendaEventView["call"]) ?? null) : null,
        }),
      ),
    ].sort((a, b) => a.start.localeCompare(b.start)),
    // An agent put first has it: it is in the team's list, not on the person's day.
    tasks: open.map(view).filter((t) => t.assignees[0]?.type !== "agent"),
    done: finished.map(view).filter((t) => t.doneAt !== null),
    team,
    proposals: range.proposals,
    calendar,
  };
}

/** When each of these was last marked done, only since `from`. */
async function finishedAt(db: Database, ids: string[], from: Date): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: issueActivity.issueId, at: sql<string>`max(${issueActivity.createdAt})` })
    .from(issueActivity)
    .where(
      and(
        inArray(issueActivity.issueId, ids),
        eq(issueActivity.event, "status_changed"),
        sql`${issueActivity.data}->>'to' = 'done'`,
        gte(issueActivity.createdAt, from),
      ),
    )
    .groupBy(issueActivity.issueId);
  return new Map(rows.map((r) => [r.id, new Date(r.at).toISOString()]));
}

/** The open tasks agents have that this person made or is on: what is ready for a look first, then what runs. */
async function teamOf(db: Database, userId: string, orgId: string): Promise<AgendaTeamView[]> {
  const rows = await db
    .select()
    .from(issues)
    .where(
      and(
        eq(issues.orgId, orgId),
        inArray(issues.status, ["todo", "in_progress", "in_review"]),
        taskSeenSql("issues", sql`${userId}::text`),
        sql`exists (select 1 from ${issueAssignees} a where a.issue_id = ${issues.id} and a.assignee_type = 'agent')`,
        or(
          and(eq(issues.createdByType, "person"), eq(issues.createdById, userId)),
          sql`exists (select 1 from ${issueAssignees} p where p.issue_id = ${issues.id}
            and p.assignee_type = 'person' and p.assignee_id = ${userId})`,
        ),
      ),
    )
    .orderBy(sql`${issues.updatedAt} desc`)
    .limit(TEAM_MAX);
  const assignees = await assigneesOf(
    db,
    rows.map((r) => r.id),
  );
  const work = await agentWorkOnIssues(db, rows, assignees);
  const rank = (t: AgendaTeamView) =>
    t.state === "review" ? 0 : t.state === "waiting_approval" || t.state === "waiting_input" ? 1 : t.state ? 2 : 3;
  return rows
    .flatMap((r): AgendaTeamView[] => {
      const w = work.get(r.id);
      const agentId = w?.agentId ?? assignees.get(r.id)?.find((a) => a.type === "agent")?.id;
      if (!agentId) return [];
      return [
        {
          id: r.id,
          number: r.number,
          title: r.title,
          agentId,
          status: r.status as AgendaTeamView["status"],
          state: r.status === "in_review" ? "review" : (w?.state ?? null),
          runId: w?.runId ?? null,
          since: w?.since ?? r.updatedAt.toISOString(),
        },
      ];
    })
    .sort((a, b) => rank(a) - rank(b));
}

export interface AgendaMove {
  issueId: string;
  /** The day the person means to do it; null: back to the deadline's day, or to none. */
  day: string | null;
  /** The time of that day (ISO 8601); null: any time. */
  at: string | null;
  minutes?: number | null;
}

/** A plan as stored: a time is always inside its day in the person's zone, which the caller's app decided. */
function planOf(move: Pick<AgendaMove, "day" | "at" | "minutes">, now: Date) {
  const day = move.day === null ? null : checkDay(move.day, "day");
  const at = move.at ? instant(move.at, "at") : null;
  if (at && !day) throw new ValidationError("a time needs its day");
  if (at && day && Math.abs(at.getTime() - Date.parse(`${day}T12:00:00Z`)) > 27 * 3_600_000)
    throw new ValidationError("the time isn't on that day");
  return {
    planDay: day,
    planAt: at,
    ...(move.minutes !== undefined ? { planMinutes: checkMinutes(move.minutes) } : {}),
    // Set for a moment from now, the person has it in mind: nothing to remind.
    planRemindedAt: at && at.getTime() - now.getTime() < JUST_SET_MS ? at : null,
  };
}

const checkMinutes = (value: number | null | undefined) => {
  if (value === null || value === undefined) return null;
  if (!Number.isInteger(value) || value < 5 || value > 24 * 60) throw new ValidationError("minutes must be 5 to 1440");
  return value;
};

/**
 * Moves tasks on the person's own days, all or none: fitted into the day, dragged, left for tomorrow, or put back.
 * It is no change to the task (no activity, `updatedAt` stays), but on a task that is theirs alone the deadline goes
 * along while it is the day they had planned.
 */
export async function planTasks(deps: AgendaDeps, userId: string, orgId: string, moves: AgendaMove[]) {
  const { db } = deps;
  await requirePermission(db, userId, orgId, "post");
  if (moves.length > AGENDA_MOVES_MAX) throw new ValidationError(`At most ${AGENDA_MOVES_MAX} tasks at once`);
  const byId = new Map(moves.map((m) => [m.issueId, m]));
  if (byId.size === 0) return;
  const now = deps.now?.() ?? new Date();
  const rows = await db
    .select({
      id: issues.id,
      dueDate: issues.dueDate,
      createdByType: issues.createdByType,
      createdById: issues.createdById,
      day: issueAssignees.planDay,
    })
    .from(issues)
    .innerJoin(issueAssignees, queueJoin)
    .where(
      and(
        eq(issues.orgId, orgId),
        inArray(issues.id, [...byId.keys()]),
        eq(issueAssignees.assigneeType, "person"),
        eq(issueAssignees.assigneeId, userId),
        taskSeenSql("issues", sql`${userId}::text`),
      ),
    );
  if (rows.length !== byId.size) throw new ValidationError("Only a task you have can be on your agenda");
  const plans = rows.map((r) => {
    const move = byId.get(r.id) as AgendaMove;
    return { row: r, move, plan: planOf(move, now) };
  });
  const assignees = await assigneesOf(
    db,
    rows.map((r) => r.id),
  );
  const dueUpdates = plans.filter(({ row, plan }) => {
    const own =
      (assignees.get(row.id)?.length ?? 0) === 1 && row.createdByType === "person" && row.createdById === userId;
    return own && row.day && row.dueDate === row.day && plan.planDay !== row.day;
  });
  await db.transaction(async (tx) => {
    const planRows = plans.map(({ row, move, plan }) => ({
      issue_id: row.id,
      plan_day: plan.planDay,
      plan_at: plan.planAt ? plan.planAt.toISOString() : null,
      set_minutes: move.minutes !== undefined,
      plan_minutes: "planMinutes" in plan ? (plan.planMinutes ?? null) : null,
      plan_reminded_at: plan.planRemindedAt ? plan.planRemindedAt.toISOString() : null,
    }));
    await tx.execute(sql`
      update ${issueAssignees} ia
      set
        plan_day = v.plan_day,
        plan_at = v.plan_at,
        plan_minutes = case when v.set_minutes then v.plan_minutes else ia.plan_minutes end,
        plan_reminded_at = v.plan_reminded_at
      from jsonb_to_recordset(${JSON.stringify(planRows)}::jsonb)
        as v(issue_id uuid, plan_day date, plan_at timestamptz, set_minutes boolean, plan_minutes int, plan_reminded_at timestamptz)
      where ia.issue_id = v.issue_id
        and ia.assignee_type = 'person'
        and ia.assignee_id = ${userId}
    `);
    if (dueUpdates.length > 0) {
      const updatedAt = new Date();
      const dueRows = dueUpdates.map(({ row, plan }) => ({
        id: row.id,
        due_date: plan.planDay,
      }));
      await tx.execute(sql`
        update ${issues} i
        set
          due_date = v.due_date,
          updated_at = ${updatedAt.toISOString()}::timestamptz
        from jsonb_to_recordset(${JSON.stringify(dueRows)}::jsonb) as v(id uuid, due_date date)
        where i.id = v.id and i.org_id = ${orgId}::uuid
      `);
      await tx.insert(issueActivity).values(
        dueUpdates.map(({ row, plan }) => ({
          orgId,
          issueId: row.id,
          kind: "event" as const,
          authorType: "person" as const,
          authorId: userId,
          text: plan.planDay ? `set the due date to ${plan.planDay}` : "removed the due date",
          event: "due_date",
          data: { dueDate: plan.planDay || null },
        })),
      );
      await enqueueIndexes(
        tx,
        orgId,
        "issue",
        dueUpdates.map(({ row }) => row.id),
      );
    }
  });
  if (dueUpdates.length > 0 && deps.pubsub) {
    const updatedIssues = await db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.orgId, orgId),
          inArray(
            issues.id,
            dueUpdates.map(({ row }) => row.id),
          ),
        ),
      );
    await announceUpdatedIssues(deps, orgId, updatedIssues);
  }
  // The person's other screens: the plan is theirs, so nobody else hears it.
  await publishUserEvent(deps.pubsub, orgId, userId, { type: "calendar.changed" });
}

export interface AgendaTaskInput {
  title: string;
  day?: string | null;
  at?: string | null;
  minutes?: number | null;
  priority?: IssuePriority;
  projectId?: string | null;
  repeat?: RepeatRule | null;
}

/**
 * A task written on the agenda: the person's, seen by them (and administrators, ADR 0151) until they open it to
 * others, due on the day it was put on. One that repeats starts on the first day its rule names.
 */
export async function createAgendaTask(deps: AgendaDeps, userId: string, orgId: string, input: AgendaTaskInput) {
  const now = deps.now?.() ?? new Date();
  const plan = planOf({ day: input.day ?? null, at: input.at ?? null, minutes: input.minutes ?? null }, now);
  if (input.repeat && !plan.planDay) throw new ValidationError("a task that repeats needs its first day");
  if (input.repeat && !isValidTimeZone(input.repeat.timezone)) throw new ValidationError("invalid time zone");
  const repeat = input.repeat && plan.planDay ? cleanRepeat(input.repeat, plan.planDay) : null;
  const made = await createIssue(deps, { type: "person", userId }, orgId, {
    title: input.title,
    assignees: [{ type: "person", id: userId }],
    audience: { mode: "people", userIds: [userId] },
    dueDate: plan.planDay,
    priority: input.priority,
    projectId: input.projectId ?? null,
  });
  await deps.db.update(issueAssignees).set(plan).where(eq(issueAssignees.issueId, made.id));
  if (repeat)
    await deps.db
      .update(issues)
      .set({ repeat: { rule: repeat as unknown as Record<string, unknown>, from: null } })
      .where(eq(issues.id, made.id));
  await publishUserEvent(deps.pubsub, orgId, userId, { type: "calendar.changed" });
  return made;
}

/** Stops a task from coming back: the one that is there stays. */
export async function stopRepeating(deps: AgendaDeps, userId: string, orgId: string, issueId: string) {
  await updateIssue(deps, { type: "person", userId }, orgId, issueId, {});
  await deps.db
    .update(issues)
    .set({ repeat: null })
    .where(and(eq(issues.orgId, orgId), eq(issues.id, issueId)));
  await publishUserEvent(deps.pubsub, orgId, userId, { type: "calendar.changed" });
}

export const taskReminderGroup = (issueId: string, at: Date) => `task_reminder:${issueId}:${at.getTime()}`;

/**
 * One pass of the reminders (the workers' `taskReminders` tick): every open task whose person gave it a time that is
 * at most `REMIND_BEFORE_MS` away is said to them once. Marked first, so two servers say it once.
 */
export async function remindPlannedTasks(deps: { db: Database; pubsub?: PubSub }, now = new Date()): Promise<number> {
  const { db } = deps;
  const due = await db
    .select({ id: issueAssignees.id })
    .from(issueAssignees)
    .innerJoin(issues, queueJoin)
    .where(
      and(
        isNotNull(issueAssignees.planAt),
        gt(issueAssignees.planAt, now),
        lte(issueAssignees.planAt, new Date(now.getTime() + REMIND_BEFORE_MS)),
        eq(issueAssignees.assigneeType, "person"),
        sql`${issueAssignees.planRemindedAt} is distinct from ${issueAssignees.planAt}`,
        inArray(issues.status, ["todo", "in_progress"]),
      ),
    )
    .limit(500);
  let sent = 0;
  for (const { id } of due) {
    const [row] = await db
      .update(issueAssignees)
      .set({ planRemindedAt: sql`${issueAssignees.planAt}` })
      .where(
        and(eq(issueAssignees.id, id), sql`${issueAssignees.planRemindedAt} is distinct from ${issueAssignees.planAt}`),
      )
      .returning();
    if (!row?.planAt) continue;
    const [issue] = await db.select().from(issues).where(eq(issues.id, row.issueId));
    if (!issue) continue;
    const [zone] = rowsOf<{ tz: string | null }>(
      await db.execute(sql`
        select coalesce(m.timezone, s.timezone) as tz from organization_members m
        left join organization_settings s on s.org_id = m.org_id
        where m.org_id = ${row.orgId}::uuid and m.user_id = ${row.assigneeId}`),
    );
    const said = await notify(deps, {
      orgId: row.orgId,
      userIds: [row.assigneeId],
      kind: "task_reminder",
      groupKey: taskReminderGroup(issue.id, row.planAt),
      source: { issueId: issue.id, issueNumber: issue.number },
      latest: {
        title: issue.title,
        expiresAt: row.planAt.toISOString(),
        // The time where the person is, for the phone's notice, which is written here.
        text: clockIn(row.planAt, zone?.tz),
      },
    }).catch(() => []);
    if (said.length > 0) sent++;
  }
  return sent;
}

function clockIn(at: Date, timezone: string | null | undefined) {
  const timeZone = timezone && isValidTimeZone(timezone) ? timezone : "UTC";
  return new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit" }).format(at);
}
