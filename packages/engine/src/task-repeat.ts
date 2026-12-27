import type { PubSub } from "@dougbot/adapters";
import { and, type Database, eq, isNotNull, type SQL, schema, sql } from "@dougbot/db";
import { ValidationError } from "./errors";
import { assigneesOfIssue } from "./issue-assignees";
import { createIssue, type IssueDeps } from "./issues";
import { localDate, nextOccurrence, normalizeRule, type ScheduleRule } from "./rrule";

const { issues, issueAssignees } = schema;

type IssueRow = typeof issues.$inferSelect;

/** What a task that comes back repeats on: a date rule in the zone it was made in, never by the hour. */
export type RepeatRule = Pick<ScheduleRule, "interval" | "byWeekday" | "byMonthDay" | "timezone" | "start"> & {
  freq: "daily" | "weekly" | "monthly" | "yearly";
};

/** The rule as stored, checked. `start`: the first day, from which "every 2 weeks" counts. */
export function cleanRepeat(input: RepeatRule, day: string): RepeatRule {
  if (!["daily", "weekly", "monthly", "yearly"].includes(input.freq)) throw new ValidationError("invalid repeat");
  const rule = normalizeRule(
    {
      freq: input.freq,
      interval: input.interval ?? 1,
      ...(input.byWeekday?.length ? { byWeekday: input.byWeekday } : {}),
      ...(input.byMonthDay?.length ? { byMonthDay: input.byMonthDay } : {}),
      timezone: input.timezone,
      start: day,
      times: ["12:00"],
    },
    new Date(`${day}T12:00:00Z`),
  );
  const { time: _t, times: _ts, until: _u, count: _c, ...own } = rule;
  return own as RepeatRule;
}

/**
 * The next day of the rule after `day`, and never today or before it: a task done three days late comes back on its
 * next day, not on the ones it missed.
 */
export function nextRepeatDay(rule: RepeatRule, day: string | null, now: Date): string | null {
  const today = localDate(now, rule.timezone);
  const after = day && day > today ? day : today;
  // Noon in the rule's zone is inside the day whatever the zone does with its clocks: past it, that day is over.
  const at = nextOccurrence({ ...rule, times: ["12:00"] }, lastMoment(after, rule.timezone));
  return at ? localDate(at, rule.timezone) : null;
}

/** The last hour of `day` in the zone. */
function lastMoment(day: string, timezone: string): Date {
  let at = new Date(`${day}T00:00:00Z`).getTime() - 14 * 3_600_000;
  while (localDate(new Date(at + 3_600_000), timezone) <= day) at += 3_600_000;
  return new Date(at);
}

const TIME_FMTS = new Map<string, Intl.DateTimeFormat>();

function timeFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = TIME_FMTS.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, hour: "2-digit", minute: "2-digit" });
    if (TIME_FMTS.size < 128) TIME_FMTS.set(timezone, fmt);
  }
  return fmt;
}

/** The same time of the day on the day `to`, kept across a clock change. */
export function sameTimeOn(at: Date, to: string, timezone: string): Date {
  const time = timeFormatter(timezone).format(at);
  const before = new Date(Date.parse(`${to}T00:00:00Z`) - 14 * 3_600_000);
  return nextOccurrence({ freq: "daily", timezone, start: to, times: [time] }, before) ?? at;
}

/**
 * A task that repeats was done: the next one is made, the same task on the rule's next day, and it takes the rule over
 * (claimed in one statement, so done twice at once makes one). Opened again, the next one is taken back while nobody
 * touched it. Returns the next task's id, or null.
 */
export async function followRepeat(
  deps: IssueDeps & { db: Database; pubsub?: PubSub },
  before: Pick<IssueRow, "status">,
  issue: IssueRow,
  now = new Date(),
): Promise<string | null> {
  if (issue.status === before.status || !issue.repeat) return null;
  if (issue.status === "done") return makeNext(deps, issue, now);
  if (before.status === "done") await takeNextBack(deps, issue);
  return null;
}

async function makeNext(deps: IssueDeps, issue: IssueRow, now: Date): Promise<string | null> {
  const { db } = deps;
  const rule = issue.repeat?.rule as RepeatRule | null | undefined;
  if (!rule || issue.createdByType !== "person") return null;
  const [claimed] = await db
    .update(issues)
    .set({ repeat: { rule: null, from: issue.repeat?.from ?? null } })
    .where(and(eq(issues.id, issue.id), ruleHeld))
    .returning({ id: issues.id });
  if (!claimed) return null;
  const plans = await db.select().from(issueAssignees).where(eq(issueAssignees.issueId, issue.id));
  const day = plans.find((p) => p.planDay)?.planDay ?? issue.dueDate;
  const next = nextRepeatDay(rule, day, now);
  if (!next) return null;
  try {
    const made = await createIssue(deps, { type: "person", userId: issue.createdById }, issue.orgId, {
      title: issue.title,
      description: issue.description,
      priority: issue.priority,
      labels: issue.labels,
      projectId: issue.projectId,
      criteria: issue.criteria.map((c) => c.text),
      assignees: await assigneesOfIssue(db, issue.id),
      dueDate: issue.dueDate ? next : null,
      ...(issue.restricted
        ? { audience: { mode: "people" as const, userIds: issue.audienceUserIds } }
        : { channelId: issue.channelId }),
    });
    await db
      .update(issues)
      .set({ repeat: { rule: rule as unknown as Record<string, unknown>, from: issue.id } })
      .where(eq(issues.id, made.id));
    const planUpdates = plans
      .filter((p) => p.planDay || p.planMinutes)
      .map((p) => ({
        assigneeType: p.assigneeType,
        assigneeId: p.assigneeId,
        planDay: p.planDay ? next : null,
        planAt: p.planAt ? sameTimeOn(p.planAt, next, rule.timezone).toISOString() : null,
        planMinutes: p.planMinutes ?? null,
      }));
    if (planUpdates.length > 0) {
      await db.execute(sql`
        update ${issueAssignees} as a
        set plan_day = v.plan_day,
            plan_at = v.plan_at,
            plan_minutes = v.plan_minutes
        from (values ${sql.join(
          planUpdates.map(
            (u) =>
              sql`(${u.assigneeType}::text, ${u.assigneeId}::text, ${u.planDay}::date, ${u.planAt}::timestamptz, ${u.planMinutes}::int)`,
          ),
          sql`, `,
        )}) as v(assignee_type, assignee_id, plan_day, plan_at, plan_minutes)
        where a.issue_id = ${made.id}::uuid
          and a.assignee_type = v.assignee_type
          and a.assignee_id = v.assignee_id`);
    }
    return made.id;
  } catch (error) {
    // Nothing was made: the rule goes back, so doing the task again makes it.
    await db.update(issues).set({ repeat: issue.repeat }).where(eq(issues.id, issue.id));
    throw error;
  }
}

const ruleHeld: SQL = sql`${issues.repeat}->>'rule' is not null`;

async function takeNextBack(deps: IssueDeps, issue: IssueRow) {
  const { db } = deps;
  const [next] = await db
    .select()
    .from(issues)
    .where(
      and(
        eq(issues.orgId, issue.orgId),
        isNotNull(issues.repeat),
        sql`${issues.repeat}->>'from' = ${issue.id}`,
        eq(issues.status, "todo"),
        // Nobody wrote on it or changed it since it was made: its plan is no change to the task.
        sql`${issues.updatedAt} < ${issues.createdAt} + interval '5 seconds'`,
        ruleHeld,
      ),
    );
  if (!next) return;
  const { deleteIssue } = await import("./issue-deletion");
  await deleteIssue(deps as Parameters<typeof deleteIssue>[0], issue.createdById, issue.orgId, next.id);
  await db
    .update(issues)
    .set({ repeat: { rule: next.repeat?.rule ?? null, from: issue.repeat?.from ?? null } })
    .where(eq(issues.id, issue.id));
}
