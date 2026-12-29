import {
  and,
  type Database,
  type Executor,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  schema,
  sql,
} from "@dougbot/db";
import { occurrences } from "./calendar";
import { zonedParts, zonedTimeForward } from "./cron";
import { sha256 } from "./crypto";
import { oneLine } from "./mail/text";
import { isValidTimeZone } from "./management";
import { redactMeetingText } from "./meetings-hub";
import { can, getMembership } from "./organizations";
import type { GoogleCalendarReader } from "./ronda-changes";
import { localDate } from "./rrule";
import { localDateTimeOf } from "./schedule-reader";
import { dayBounds } from "./sector-cards/google-calendar";
import { readRefusal } from "./standing";
import { taskSeenSql } from "./task-access";
import { queueJoin } from "./task-queue";
import { maskCredentials } from "./tool-detail";
import { neutralizeUntrusted } from "./untrusted";

const {
  calendarAttendees: a,
  calendarEvents: e,
  meetingScheduledEvents: outside,
  issues,
  issueAssignees: plans,
} = schema;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// Match the Agenda's default duration and quarter-hour steps.
const DEFAULT_MINUTES = 30;
const STEP = 15 * MINUTE;

interface Query {
  orgId: string;
  personId: string;
  now: Date;
  since: Date;
  timezone: string;
  includeTasks: boolean;
  googleCalendar?: GoogleCalendarReader;
}

interface Signal {
  key: string;
  topic: "conflicts" | "next";
  text: string;
  urgent: boolean;
  taskId?: string;
  planAt?: string;
  expiresAt: string;
}

interface Span {
  start: number;
  end: number;
}

interface Meeting extends Span {
  title: string;
  description?: string;
  location?: string | null;
  issueId?: string | null;
  private?: boolean;
  changed?: number;
}

const line = (s: string) =>
  oneLine(
    maskCredentials(redactMeetingText(neutralizeUntrusted(s)))
      .replace(/https?:\/\/\S+/gi, "[link]")
      .replace(/[<>]/g, " "),
    140,
  );
const iso = (t: number) => new Date(t).toISOString();
const key = (kind: string, ...parts: unknown[]) => `agenda.${kind}.${sha256(JSON.stringify(parts)).slice(0, 24)}`;

/** Attendance, not mere access through a channel. Expand only this person's series, including moved exceptions. */
async function localMeetings(db: Executor, orgId: string, personId: string, from: Date, to: Date, quiet = false) {
  const [internal, cached] = await Promise.all([
    db
      .select({
        id: e.id,
        startAt: e.startAt,
        endAt: e.endAt,
        timezone: e.timezone,
        recurrence: e.recurrence,
        rule: e.rule,
        exdates: e.exdates,
        updated: e.updatedAt,
        title: quiet ? sql<string>`''` : e.title,
        description: quiet ? sql<string>`''` : e.description,
        location: quiet ? sql<null>`null` : e.location,
        issueId: quiet ? sql<null>`null` : e.issueId,
      })
      .from(a)
      .innerJoin(e, eq(e.id, a.eventId))
      .where(
        and(
          eq(a.orgId, orgId),
          eq(a.attendeeType, "person"),
          eq(a.attendeeId, personId),
          ne(a.status, "declined"),
          eq(e.orgId, orgId),
          isNull(e.deletedAt),
          eq(e.allDay, false),
          lt(e.startAt, to),
          or(gt(e.endAt, from), ne(e.recurrence, "none"), isNotNull(e.rule)),
        ),
      ),
    db
      .select({
        start: outside.startAt,
        end: outside.endAt,
        title: quiet ? sql<string>`''` : outside.title,
        description: quiet ? sql<string>`''` : outside.description,
        private: outside.isPrivate,
        created: outside.createdAt,
      })
      .from(outside)
      .where(
        and(
          eq(outside.orgId, orgId),
          eq(outside.ownerUserId, personId),
          ne(outside.provider, "internal"),
          gt(outside.endAt, from),
          lt(outside.startAt, to),
        ),
      ),
  ]);
  const expanded = internal.flatMap((row) => occurrences(row, from, to).map((o) => ({ row, ...o })));
  const series = expanded.filter((o) => o.occurrenceStart);
  // An override can be outside the window, all-day or declined, and still replaces the original occurrence.
  const overrides = series.length
    ? await db
        .select({ id: e.overrideOf, at: e.originalStart })
        .from(e)
        .where(
          and(
            eq(e.orgId, orgId),
            isNull(e.deletedAt),
            inArray(
              e.overrideOf,
              series.map((o) => o.row.id),
            ),
            inArray(
              e.originalStart,
              series.map((o) => o.start),
            ),
          ),
        )
    : [];
  const edited = new Set(overrides.map((r) => `${r.id}:${r.at?.toISOString()}`));
  const meetings: Meeting[] = [];
  for (const { row, start, end, occurrenceStart } of expanded) {
    if (occurrenceStart && edited.has(`${row.id}:${occurrenceStart}`)) continue;
    meetings.push({
      title: row.title,
      description: row.description,
      location: row.location,
      issueId: row.issueId,
      start: +start,
      end: +end,
      changed: +row.updated,
    });
  }
  for (const row of cached) {
    meetings.push({
      title: row.title,
      description: row.description,
      private: row.private,
      start: +row.start,
      end: +row.end,
      changed: +row.created,
    });
  }
  return meetings;
}

/** A local check at delivery time. An event ending at this instant has already released the person. */
export async function inMeeting(db: Executor, orgId: string, personId: string, now: Date): Promise<boolean> {
  return (await localMeetings(db, orgId, personId, now, new Date(+now + 1), true)).length > 0;
}

/** An event can reference a task with no time, or one the attendee has no right to read. */
async function relatedTasks(db: Database, q: Query, meetings: Meeting[]) {
  const ids = [...new Set(meetings.flatMap((m) => (m.issueId ? [m.issueId] : [])))];
  const result = new Map<string, string>();
  if (!q.includeTasks || !ids.length) return result;
  const rows = await db
    .select({
      id: issues.id,
      number: issues.number,
      title: issues.title,
      status: issues.status,
      due: issues.dueDate,
    })
    .from(issues)
    .where(
      and(
        eq(issues.orgId, q.orgId),
        inArray(issues.id, ids),
        inArray(issues.status, ["todo", "in_progress", "in_review"]),
        taskSeenSql("issues", sql`${q.personId}::text`),
      ),
    );
  for (const r of rows)
    result.set(r.id, `Open task #${r.number} ${line(r.title)} (${r.status}${r.due ? `, due ${r.due}` : ""})`);
  return result;
}

async function timedPlans(db: Database, q: Query, from: Date, to: Date) {
  const rows = await db
    .select({
      id: issues.id,
      number: issues.number,
      title: issues.title,
      at: plans.planAt,
      day: plans.planDay,
      minutes: plans.planMinutes,
    })
    .from(issues)
    .innerJoin(plans, queueJoin)
    .where(
      and(
        eq(issues.orgId, q.orgId),
        eq(plans.orgId, q.orgId),
        eq(plans.assigneeType, "person"),
        eq(plans.assigneeId, q.personId),
        inArray(issues.status, ["todo", "in_progress"]),
        taskSeenSql("issues", sql`${q.personId}::text`),
        gte(plans.planAt, from),
        lt(plans.planAt, to),
        sql`not exists (select 1 from ${plans} lead where lead.issue_id = ${issues.id}
      and lead.position = 0 and lead.assignee_type = 'agent')`,
      ),
    )
    .orderBy(plans.planAt, issues.number);
  return rows.flatMap((r) => {
    if (!r.at || r.day !== localDate(r.at, q.timezone)) return [];
    const start = +r.at;
    const end = start + (r.minutes ?? DEFAULT_MINUTES) * MINUTE;
    return end > +q.now ? [{ id: r.id, label: `#${r.number} ${line(r.title)}`, start, end }] : [];
  });
}

interface WorkWindowCache {
  dayFrom: number;
  dayTo: number;
  todayWindow?: { from: number; to: number } | null;
  byDay: Map<string, { from: number; to: number } | null>;
}

function workWindowFor(startMs: number, zone: string, cache?: WorkWindowCache): { from: number; to: number } | null {
  if (cache && startMs >= cache.dayFrom && startMs < cache.dayTo) {
    if (cache.todayWindow !== undefined) return cache.todayWindow;
    const { year, month, day } = zonedParts(new Date(startMs), zone);
    const from = zonedTimeForward(year, month, day, 9, 0, zone);
    const to = zonedTimeForward(year, month, day, 19, 0, zone);
    const win = from && to ? { from: +from, to: +to } : null;
    cache.todayWindow = win;
    cache.byDay.set(`${year}-${month}-${day}`, win);
    return win;
  }
  const { year, month, day } = zonedParts(new Date(startMs), zone);
  const k = `${year}-${month}-${day}`;
  if (cache?.byDay.has(k)) return cache.byDay.get(k) ?? null;
  const from = zonedTimeForward(year, month, day, 9, 0, zone);
  const to = zonedTimeForward(year, month, day, 19, 0, zone);
  const win = from && to ? { from: +from, to: +to } : null;
  cache?.byDay.set(k, win);
  return win;
}

/** First whole gap on the planned day, allowing time to approve. Other suggested slots also count as busy. */
function freeSlot(task: Span, busy: Span[], now: Date, zone: string, cache?: WorkWindowCache): Span | null {
  const window = workWindowFor(task.start, zone, cache);
  if (!window) return null;
  const { from, to } = window;
  const round = (t: number) => from + Math.ceil((t - from) / STEP) * STEP;
  let start = round(Math.max(+now + 10 * MINUTE, from));
  const duration = task.end - task.start;
  for (const b of busy) {
    if (b === task || b.end <= start) continue;
    if (b.start >= start + duration) break;
    start = round(b.end);
  }
  return start + duration <= to ? { start, end: start + duration } : null;
}

function insertSpanSorted(busy: Span[], span: Span) {
  let lo = 0;
  let hi = busy.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (busy[mid]!.start <= span.start) lo = mid + 1;
    else hi = mid;
  }
  busy.splice(lo, 0, span);
}

export async function agendaSignals(db: Database, q: Query): Promise<Signal[]> {
  const { orgId, personId, now, since } = q;
  const member = await getMembership(db, personId, orgId);
  if (!member || !can(member, "read") || readRefusal(member.standing)) return [];
  const zone = isValidTimeZone(q.timezone) ? q.timezone : "UTC";
  const today = dayBounds(now, zone);
  const from = new Date(Math.max(+since, +now - 2 * HOUR));
  const to = new Date(Math.max(+today.to, +now + 24 * HOUR));
  const [local, google, tasks] = await Promise.all([
    localMeetings(db, orgId, personId, from, to),
    q.googleCalendar?.(db, orgId, personId, from.toISOString(), to.toISOString(), zone).catch(() => null),
    q.includeTasks ? timedPlans(db, { ...q, timezone: zone }, today.from, today.to) : [],
  ]);
  // An occurrence can come from the hub, the internal calendar and the connector. Prefer its local context.
  const meetings = new Map<string, Meeting>();
  if (google?.connected) {
    let seenStartTitle: Set<string> | null = null;
    const startTitleKey = (start: number, title: string) => `${start}\0${title}`;
    for (const event of google.events) {
      if (!event.startAt.includes("T")) continue;
      const start = Date.parse(event.startAt);
      // A start alone is enough for preparation, never evidence of an end or a measured overlap.
      if (event.endAt === undefined) {
        if (start > +now && start < +to) {
          if (!seenStartTitle) {
            seenStartTitle = new Set<string>();
            for (const m of local) seenStartTitle.add(startTitleKey(m.start, m.title));
          }
          const k = startTitleKey(start, event.title);
          if (!seenStartTitle.has(k)) {
            seenStartTitle.add(k);
            local.push({ title: event.title, start, end: start });
          }
        }
        continue;
      }
      const end = Date.parse(event.endAt);
      if (start < +to && end > start && end > +from) {
        local.push({ title: event.title, start, end });
        if (seenStartTitle) seenStartTitle.add(startTitleKey(start, event.title));
      }
    }
  }
  for (const event of local) {
    const id = key("event", oneLine(event.title).toLowerCase(), event.start, event.end);
    if (!meetings.has(id) || event.private) meetings.set(id, event);
  }
  const when = (span: Span) => {
    const start = localDateTimeOf(new Date(span.start), zone);
    if (span.start === span.end) return start.replace("T", " ");
    const end = localDateTimeOf(new Date(span.end), zone);
    return `${start.replace("T", " ")}–${start.slice(0, 10) === end.slice(0, 10) ? end.slice(11) : end.replace("T", " ")}`;
  };
  const name = (m: Meeting) => (m.private ? "Private event" : line(m.title));
  const signals: Signal[] = [];
  const sorted = [...meetings.entries()].sort(([, a], [, b]) => a.start - b.start);
  const busy: Span[] = [...tasks];
  for (const m of meetings.values()) busy.push(m.start === m.end ? { start: m.start, end: +to } : m);
  busy.sort((a, b) => a.start - b.start);
  const windowCache: WorkWindowCache = { dayFrom: +today.from, dayTo: +today.to, byDay: new Map() };
  for (const task of tasks) {
    const minEnd = Math.max(task.start, +now);
    const clashes: [string, Meeting][] = [];
    for (const entry of sorted) {
      const m = entry[1];
      if (m.start >= task.end) break;
      if (m.start < m.end && m.end > minEnd) clashes.push(entry);
    }
    if (!clashes.length) continue;
    const slot = freeSlot(task, busy, now, zone, windowCache);
    if (slot) insertSpanSorted(busy, slot);
    const events =
      clashes
        .slice(0, 2)
        .map(([, m]) => `“${name(m)}” (${when(m)})`)
        .join(", ") + (clashes.length > 2 ? ` and ${clashes.length - 2} more` : "");
    const proposal = slot
      ? `Available slot for the task: ${when(slot)}. Confirm before moving it.`
      : "No full slot found in working hours. Ask which commitment can move.";
    const overlap = Math.min(task.end, ...clashes.map(([, m]) => m.end));
    signals.push({
      key: key("conflict", task.id, task.start, task.end, clashes.map(([id]) => id).sort()),
      topic: "conflicts",
      taskId: task.id,
      planAt: iso(task.start),
      urgent: task.start <= +now + HOUR && clashes.some(([, m]) => m.start <= +now + HOUR),
      expiresAt: iso(Math.min(overlap, slot?.start ?? Infinity)),
      text: `Agenda conflict (${zone}): ${task.label} (${when(task)}) overlaps ${events}. ${proposal}`,
    });
  }
  // Check occurrence time even for long-standing series. A new or edited invitation may arrive inside the hour.
  const due = sorted.filter(([, m]) => {
    if (m.private) return false;
    if (m.end > +from && m.end <= +now) return true;
    if (m.start <= +now || m.start > +now + HOUR) return false;
    return m.start - HOUR > +since || (m.changed !== undefined && m.changed > +since && m.changed <= +now);
  });
  const linked = await relatedTasks(
    db,
    q,
    due.map(([, m]) => m),
  );
  for (const [id, m] of due) {
    const ended = m.end <= +now;
    const task = m.issueId ? linked.get(m.issueId) : undefined;
    const context = [
      !ended && m.location && line(m.location),
      m.description && `Agenda notes: ${line(m.description)}`,
      task,
    ]
      .filter(Boolean)
      .join(" · ");
    const action = ended
      ? task
        ? "Confirm what changed for this task, its owner and deadline before proposing follow-up work."
        : "Confirm decisions, owners and deadlines before proposing follow-up tasks."
      : task
        ? "Prepare the pending task, its blockers and the decision needed in the meeting."
        : "Review open questions and the decision needed before the meeting.";
    signals.push({
      key: key(ended ? "after" : "brief", id),
      topic: "next",
      ...(task && m.issueId ? { taskId: m.issueId } : {}),
      urgent: false,
      expiresAt: iso(ended ? m.end + 2 * HOUR : m.start),
      text: `${ended ? "Scheduled end passed" : "Pre-meeting briefing"} (${zone}): “${name(m)}” (${when(m)}). ${context ? `${context}. ` : ""}${action}`,
    });
  }
  return signals;
}
