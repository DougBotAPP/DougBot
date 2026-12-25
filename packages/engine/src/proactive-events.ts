import { and, type Database, eq, inArray, isNull, rowsOf, type SQL, schema, sql } from "@dougbot/db";
import { sweepKanbanRoutineEvents } from "./kanban-events";
import { can, getMembership } from "./organizations";
import { RONDA_KANBAN_STALE_HOURS, RONDA_WHATSAPP_UNANSWERED_MS } from "./ronda-changes";
import { fireRoutineEvent } from "./routines";
import { activeWhatsAppChat } from "./whatsapp/auto-reply";

const { calendarEvents, issues, routineRuns, routines, whatsappAccounts, whatsappChats } = schema;

const uuidListSql = (ids: string[]) =>
  sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );

/**
 * Keys folded into merged or gathered `routine_runs.event->'dedupeKeys'` for the given routines: materialized once per
 * sweep query so already-fired events are skipped in SQL even when multiple events merged into a single run.
 */
const mergedKeysCteSql = (routineIds: string[]) => sql`with merged_keys as materialized (
  select distinct rr.routine_id, k.val as dedupe_key
  from ${routineRuns} rr
  cross join lateral jsonb_array_elements_text(rr.event->'dedupeKeys') as k(val)
  where rr.routine_id in (${uuidListSql(routineIds)})
    and jsonb_typeof(rr.event->'dedupeKeys') = 'array'
    and (rr.dedupe_key is null or jsonb_array_length(rr.event->'dedupeKeys') > 1)
)`;

/**
 * True iff at least one active listening routine in `orgCol` has not yet recorded `dedupeKeyExpr` (either in
 * `routine_runs.dedupe_key` via its unique index or in `merged_keys`).
 */
const unseenByAnyRoutineSql = (routineIds: string[], orgCol: SQL, dedupeKeyExpr: SQL) => sql`exists (
  select 1 from ${routines} rt
  where rt.id in (${uuidListSql(routineIds)})
    and rt.org_id = ${orgCol}
    and not exists (
      select 1 from ${routineRuns} rr
      where rr.routine_id = rt.id
        and rr.dedupe_key = ${dedupeKeyExpr}
    )
    and not exists (
      select 1 from merged_keys mk
      where mk.routine_id = rt.id
        and mk.dedupe_key = ${dedupeKeyExpr}
    )
)`;

/** Default window before a meeting starts to fire `calendar.event_starting_soon` (30 minutes). */
export const CALENDAR_STARTING_SOON_MS = 30 * 60_000;
/** How far back `calendar.event_ended` looks so an event that just ended isn't missed between sweeps (2 hours). */
export const CALENDAR_ENDED_LOOKBACK_MS = 2 * 3_600_000;

export interface ProactiveSweepResult {
  calendarStartingSoon: number;
  calendarEnded: number;
  issueOverdue: number;
  kanbanDueSoon: number;
  kanbanStale: number;
  whatsappUnanswered: number;
}

/**
 * Lightweight time-based sweep for proactive routine events (ADR doug-0089):
 * - `calendar.event_starting_soon`
 * - `calendar.event_ended`
 * - `issue.overdue`
 * - `kanban.card_due_soon`
 * - `kanban.card_stale`
 * - `whatsapp.chat_unanswered`
 *
 * Only queries tables for organizations that actually have an active routine listening to that event, and uses
 * deterministic window-scoped `dedupeKey`s so the same window never triggers twice.
 */
export async function sweepProactiveRoutineEvents(
  deps: { db: Database },
  options: {
    now?: Date;
    calendarStartingSoonMs?: number;
    calendarEndedLookbackMs?: number;
    kanbanStaleHours?: number;
    whatsappUnansweredMs?: number;
  } = {},
): Promise<ProactiveSweepResult> {
  const { db } = deps;
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const startingSoonMs = options.calendarStartingSoonMs ?? CALENDAR_STARTING_SOON_MS;
  const endedLookbackMs = options.calendarEndedLookbackMs ?? CALENDAR_ENDED_LOOKBACK_MS;
  const whatsappUnansweredMs = options.whatsappUnansweredMs ?? RONDA_WHATSAPP_UNANSWERED_MS;

  const active = await db
    .select({
      id: routines.id,
      orgId: routines.orgId,
      event: routines.event,
      createdByUserId: routines.createdByUserId,
    })
    .from(routines)
    .where(
      and(
        eq(routines.active, true),
        isNull(routines.deletedAt),
        eq(routines.triggerType, "event"),
        inArray(routines.event, [
          "calendar.event_starting_soon",
          "calendar.event_ended",
          "issue.overdue",
          "kanban.card_due_soon",
          "kanban.card_stale",
          "whatsapp.chat_unanswered",
        ]),
      ),
    );

  const result: ProactiveSweepResult = {
    calendarStartingSoon: 0,
    calendarEnded: 0,
    issueOverdue: 0,
    kanbanDueSoon: 0,
    kanbanStale: 0,
    whatsappUnanswered: 0,
  };
  if (active.length === 0) return result;

  const routinesFor = (ev: string) => active.filter((r) => r.event === ev);
  const orgsOf = (list: typeof active) => [...new Set(list.map((r) => r.orgId))];

  // 1. calendar.event_starting_soon
  const startingRoutines = routinesFor("calendar.event_starting_soon");
  if (startingRoutines.length > 0) {
    const startingOrgs = orgsOf(startingRoutines);
    const startingIds = startingRoutines.map((r) => r.id);
    const horizon = new Date(nowMs + startingSoonMs);
    const dedupeKey = sql`'calendar.event_starting_soon:' || ${calendarEvents.id}::text || ':' || to_char(${calendarEvents.startAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
    const events = rowsOf<{
      id: string;
      org_id: string;
      title: string;
      start_at: Date | string;
      end_at: Date | string;
    }>(
      await db.execute(sql`${mergedKeysCteSql(startingIds)}
        select ${calendarEvents.id} as id, ${calendarEvents.orgId} as org_id, ${calendarEvents.title} as title,
          ${calendarEvents.startAt} as start_at, ${calendarEvents.endAt} as end_at
        from ${calendarEvents}
        where ${calendarEvents.orgId} in (${uuidListSql(startingOrgs)})
          and ${calendarEvents.deletedAt} is null
          and ${calendarEvents.startAt} >= ${now.toISOString()}::timestamptz
          and ${calendarEvents.startAt} <= ${horizon.toISOString()}::timestamptz
          and ${unseenByAnyRoutineSql(startingIds, sql`${calendarEvents.orgId}`, dedupeKey)}`),
    );
    for (const ev of events) {
      const startAt = ev.start_at instanceof Date ? ev.start_at : new Date(ev.start_at);
      const endAt = ev.end_at instanceof Date ? ev.end_at : new Date(ev.end_at);
      result.calendarStartingSoon += await fireRoutineEvent(
        deps,
        ev.org_id,
        "calendar.event_starting_soon",
        {
          summary: `Calendar event "${ev.title}" starts at ${startAt.toISOString()} (event ${ev.id})`,
          eventId: ev.id,
          title: ev.title,
          startAt: startAt.toISOString(),
          endAt: endAt.toISOString(),
        },
        { dedupeKey: `calendar.event_starting_soon:${ev.id}:${startAt.toISOString()}` },
      ).catch(() => 0);
    }
  }

  // 2. calendar.event_ended
  const endedRoutines = routinesFor("calendar.event_ended");
  if (endedRoutines.length > 0) {
    const endedOrgs = orgsOf(endedRoutines);
    const endedIds = endedRoutines.map((r) => r.id);
    const floor = new Date(nowMs - endedLookbackMs);
    const dedupeKey = sql`'calendar.event_ended:' || ${calendarEvents.id}::text || ':' || to_char(${calendarEvents.endAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
    const events = rowsOf<{
      id: string;
      org_id: string;
      title: string;
      start_at: Date | string;
      end_at: Date | string;
    }>(
      await db.execute(sql`${mergedKeysCteSql(endedIds)}
        select ${calendarEvents.id} as id, ${calendarEvents.orgId} as org_id, ${calendarEvents.title} as title,
          ${calendarEvents.startAt} as start_at, ${calendarEvents.endAt} as end_at
        from ${calendarEvents}
        where ${calendarEvents.orgId} in (${uuidListSql(endedOrgs)})
          and ${calendarEvents.deletedAt} is null
          and ${calendarEvents.endAt} >= ${floor.toISOString()}::timestamptz
          and ${calendarEvents.endAt} <= ${now.toISOString()}::timestamptz
          and ${unseenByAnyRoutineSql(endedIds, sql`${calendarEvents.orgId}`, dedupeKey)}`),
    );
    for (const ev of events) {
      const startAt = ev.start_at instanceof Date ? ev.start_at : new Date(ev.start_at);
      const endAt = ev.end_at instanceof Date ? ev.end_at : new Date(ev.end_at);
      result.calendarEnded += await fireRoutineEvent(
        deps,
        ev.org_id,
        "calendar.event_ended",
        {
          summary: `Calendar event "${ev.title}" ended at ${endAt.toISOString()} (event ${ev.id})`,
          eventId: ev.id,
          title: ev.title,
          startAt: startAt.toISOString(),
          endAt: endAt.toISOString(),
        },
        { dedupeKey: `calendar.event_ended:${ev.id}:${endAt.toISOString()}` },
      ).catch(() => 0);
    }
  }

  // 3. issue.overdue
  const overdueRoutines = routinesFor("issue.overdue");
  if (overdueRoutines.length > 0) {
    const overdueOrgs = orgsOf(overdueRoutines);
    const overdueIds = overdueRoutines.map((r) => r.id);
    const todayUtc = now.toISOString().slice(0, 10);
    const dedupeKey = sql`'issue.overdue:' || ${issues.id}::text || ':' || to_char(${issues.dueDate}, 'YYYY-MM-DD')`;
    const rows = rowsOf<{
      id: string;
      org_id: string;
      number: number;
      title: string;
      status: string;
      due_date: string | null;
    }>(
      await db.execute(sql`${mergedKeysCteSql(overdueIds)}
        select ${issues.id} as id, ${issues.orgId} as org_id, ${issues.number} as number,
          ${issues.title} as title, ${issues.status} as status,
          to_char(${issues.dueDate}, 'YYYY-MM-DD') as due_date
        from ${issues}
        where ${issues.orgId} in (${uuidListSql(overdueOrgs)})
          and ${issues.status} in ('todo', 'in_progress', 'in_review')
          and ${issues.dueDate} is not null
          and ${issues.dueDate} < ${todayUtc}::date
          and ${unseenByAnyRoutineSql(overdueIds, sql`${issues.orgId}`, dedupeKey)}`),
    );
    for (const iss of rows) {
      if (!iss.due_date) continue;
      const dueEnd = Date.parse(`${iss.due_date}T23:59:59Z`);
      if (Number.isNaN(dueEnd) || dueEnd >= nowMs) continue;
      result.issueOverdue += await fireRoutineEvent(
        deps,
        iss.org_id,
        "issue.overdue",
        {
          summary: `Issue #${iss.number} "${iss.title}" is past its due date (${iss.due_date}) (id ${iss.id})`,
          issueId: iss.id,
          number: iss.number,
          title: iss.title,
          status: iss.status,
          dueDate: iss.due_date,
        },
        { dedupeKey: `issue.overdue:${iss.id}:${iss.due_date}` },
      ).catch(() => 0);
    }
  }

  // 4. whatsapp.chat_unanswered
  const waRoutines = routinesFor("whatsapp.chat_unanswered").filter((r) => Boolean(r.createdByUserId));
  if (waRoutines.length > 0) {
    const waOrgs = orgsOf(waRoutines);
    const waIds = waRoutines.map((r) => r.id);
    const thresholdDate = new Date(nowMs - whatsappUnansweredMs);
    const maxLookbackDate = new Date(nowMs - 7 * 86_400_000);
    const dedupeKey = sql`'whatsapp.chat_unanswered:' || ${whatsappChats.id}::text || ':' || floor(extract(epoch from ${whatsappChats.lastAt}))::bigint::text`;
    const rows = rowsOf<{
      chat_id: string;
      org_id: string;
      account_id: string;
      name: string;
      jid: string;
      last_at: Date | string | null;
      account_label: string;
      people: string[] | null;
    }>(
      await db.execute(sql`${mergedKeysCteSql(waIds)}
        select ${whatsappChats.id} as chat_id, ${whatsappChats.orgId} as org_id,
          ${whatsappChats.accountId} as account_id, ${whatsappChats.name} as name, ${whatsappChats.jid} as jid,
          ${whatsappChats.lastAt} as last_at, ${whatsappAccounts.label} as account_label,
          ${whatsappAccounts.people} as people
        from ${whatsappChats}
        inner join ${whatsappAccounts} on ${whatsappAccounts.id} = ${whatsappChats.accountId}
        where ${whatsappChats.orgId} in (${uuidListSql(waOrgs)})
          and ${whatsappChats.lastFromMe} = false
          and ${activeWhatsAppChat}
          and ${whatsappChats.needsPerson} = false
          and ${whatsappChats.lastAt} is not null
          and ${whatsappChats.lastAt} <= ${thresholdDate.toISOString()}::timestamptz
          and ${whatsappChats.lastAt} >= ${maxLookbackDate.toISOString()}::timestamptz
          and ${unseenByAnyRoutineSql(waIds, sql`${whatsappChats.orgId}`, dedupeKey)}`),
    );
    for (const r of rows) {
      if (!r.last_at) continue;
      const lastAt = r.last_at instanceof Date ? r.last_at : new Date(r.last_at);
      const people = Array.isArray(r.people) ? r.people : [];
      const msgSec = Math.floor(lastAt.getTime() / 1000);
      const who = r.name || r.jid.replace(/@.*/, "");
      result.whatsappUnanswered += await fireRoutineEvent(
        deps,
        r.org_id,
        "whatsapp.chat_unanswered",
        {
          summary: `WhatsApp chat with "${who}" on "${r.account_label}" has been unanswered since ${lastAt.toISOString()} (chat ${r.chat_id})`,
          chatId: r.chat_id,
          accountId: r.account_id,
          accountLabel: r.account_label,
          contact: who,
          lastAt: lastAt.toISOString(),
        },
        {
          dedupeKey: `whatsapp.chat_unanswered:${r.chat_id}:${msgSec}`,
          visibleTo: async (userId) => {
            if (people.includes(userId)) return true;
            const m = await getMembership(db, userId, r.org_id);
            return Boolean(m && can(m, "manage_connectors"));
          },
        },
      ).catch(() => 0);
    }
  }

  // 5 & 6. kanban.card_due_soon and kanban.card_stale
  if (routinesFor("kanban.card_due_soon").length > 0 || routinesFor("kanban.card_stale").length > 0) {
    const kb = await sweepKanbanRoutineEvents(deps, {
      now,
      defaultStaleHours: options.kanbanStaleHours ?? RONDA_KANBAN_STALE_HOURS,
    });
    result.kanbanDueSoon = kb.dueSoon;
    result.kanbanStale = kb.stale;
  }

  return result;
}
