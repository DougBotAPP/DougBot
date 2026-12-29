import { isDeepStrictEqual } from "node:util";
import { holdEvents } from "@dougbot/adapters";
import { and, type Database, eq, gt, isNull, or, prepareSql, rowsOf, type SQL, schema, sql } from "@dougbot/db";
import { formatList } from "@dougbot/i18n/format";
import { type AppLocale, appLocale } from "@dougbot/i18n/locale";
import { serverText } from "@dougbot/i18n/server";
import type { Agent } from "./agents";
import { backgroundAiState } from "./ai-status";
import { digestCardIds } from "./approvals-digest";
import { managesAgentSql } from "./audience";
import { groupBy } from "./groups";
import type { JobDeps } from "./jobs";
import { stillDecides } from "./notification-access";
import {
  deliverReminders,
  type NotificationDeps,
  type NotificationKind,
  type NotificationSource,
  notify,
  resolveNotifications,
  rewriteNotification,
} from "./notifications";
import { maySql, type RolePermission } from "./permissions";
import { defineLodiLane, liveLodiSwitches } from "./right-hand-lane";
import { lodiPrefsSql, zoneSql } from "./right-hand-prefs";
import { lodiFor, saidKey, saidMany } from "./right-hand-proactive";
import { rondaModelOf } from "./ronda";
import { routineBrainOf } from "./routine-brain";
import { outsideRoutineFailure, ROUTINE_RESUME_PREFIX } from "./routine-ledger";
import { ROUTINE_FATIGUE_LIMIT } from "./routine-state";
import { resumeRoutinesBySystem } from "./routines";
import { accountInUse, openOrg } from "./standing";
import { knownZones } from "./time-zone-names";
import { DEFAULT_AGENT_BUDGET_NANO_USD, monthStartUtc } from "./usage";

/**
 * "Cuidar da equipe": the right hand looks for what stops the team and acts. It calls no model.
 *
 * - It fixes what is safe by itself, silently (the audit log says so): a scheduled routine that paused itself as
 *   `failing` for causes outside it is resumed once those passed (`resumeCleared`), and a routine's first failure for
 *   such a cause gets one more try before anyone is told (`routine-ledger.ts`).
 * - It tells the one person who can fix the rest, through "Esperando você" (`team_watch`), once, with the cause and
 *   the one way out: an AI sign-in that ended, an app, a mailbox or a database to reconnect, a budget used up or
 *   about to be, a computer gone while agents wait for it (`tellProblems`).
 * - It reminds a person, once a day and never twice of the same thing, of what they left unread there for hours
 *   (`remindUnread`).
 *
 * What was already old when it first looked (`OLD_NEWS_MS`) is nobody's news: it is neither told nor reminded of, so
 * the day it starts in a workspace is as quiet as any other.
 *
 * The contract with the rest of the server is `teamWatchLane` below: the server reads the jobs, the sweep and the
 * switch from it, so nothing else is wired by hand.
 * - `enqueueTeamWatches` runs on the worker's `rightHand` tick, every 10 minutes, for every workspace at once. It
 *   queues `TEAM_WATCH_JOB` (payload `{}`, the organization on the job) only for open workspaces that have the right
 *   hand, whose `organization_settings.team_watch` is on (no row counts as on) and that have something the job would
 *   act on: every 10 minutes while something is new, every hour while it only stands.
 * - `runTeamWatch` is that job. It reads the switch again and may run twice: every step is once-only by a key. With
 *   the switch off it closes the rows it had open.
 */

export const TEAM_WATCH_JOB = "team_watch.check";

/** What it tells, by cause (`latest.reason`, worded by `notifications.teamWatch.<cause>`). */
export const TEAM_WATCH_CAUSES = [
  "sign_in",
  "connector",
  "mailbox",
  "database",
  "budget_out",
  "budget_low",
  "computer",
] as const;
export type TeamWatchCause = (typeof TEAM_WATCH_CAUSES)[number];

/**
 * A sign-in, an app or a mailbox is told once it stayed wrong this long: a blip tells nobody. Counted from the plan's
 * last turn, and from the last change of an app's or a mailbox's row.
 */
export const TELL_GRACE_MS = 20 * 60_000;
/** A brought computer is told once it has been gone this long with work waiting for it. */
export const OFFLINE_GRACE_MS = 30 * 60_000;
/** The share of a month's budget from which it is "about to end", when the month's pace would end it early. */
export const BUDGET_LOW_RATIO = 0.8;
/** New rows a person gets from it in a day, whatever is wrong. */
export const TEAM_WATCH_DAILY_ROWS = 3;
/** How many things a row names. The rest are counted. */
const MAX_NAMES = 3;
const DAY_MS = 24 * 3600_000;
/** A paused routine is looked at from this long after its pause (an outage needs time to pass) and for a day. */
export const ROUTINE_RESUME_AFTER_MS = 30 * 60_000;
const RESUME_WITHIN_MS = DAY_MS;
/** What began or moved within this long is looked at every 10 minutes. What only stands as it was, every hour. */
const NEW_FOR_MS = DAY_MS;
const WINDOW_MS = 10 * 60_000;
const WINDOWS_AN_HOUR = 6;
/** What waits on a person unread this long is reminded once, in their daytime. */
export const UNANSWERED_MS = 4 * 3600_000;
const DAY_STARTS = 9;
const DAY_ENDS = 18;
/** The asks it reminds of: what blocks an agent until this person answers. */
const REMINDED_KINDS: NotificationKind[] = ["approval", "agent_question", "secret_request"];
/**
 * Something wrong, or an ask left unread, for longer than this before it was ever told or reminded of is left alone.
 * A budget is not read by it: it is told for the month it is in.
 */
export const OLD_NEWS_MS = 7 * DAY_MS;

const { agents, notifications } = schema;

/** A budget's month, as `agent_budget_periods.period_start` holds it. */
const periodOf = (now: Date) => monthStartUtc(now).toISOString().slice(0, 10);

// ── The sweep ─────────────────────────────────────────────────────────────────

/** An ask left unread for hours and not reminded yet, over `notifications`. */
const unreadAsk = (
  at: SQL,
) => sql`notifications.waiting and notifications.done_at is null and notifications.read_at is null
  and (notifications.snoozed_until is null or notifications.snoozed_until <= ${at})
  and notifications.kind in (${sql.join(
    REMINDED_KINDS.map((k) => sql`${k}`),
    sql`, `,
  )})
  and notifications.created_at < (${at} - make_interval(secs => ${UNANSWERED_MS / 1000}))
  and notifications.created_at > (${at} - make_interval(secs => ${OLD_NEWS_MS / 1000}))
  and notifications.latest->>'reminder' is null`;

/** The person's own clock (their zone, else the workspace's, else UTC), over `organization_members m` and settings `s`. */
const localClock = (at: SQL) =>
  sql`(${at} at time zone ${zoneSql(sql`m.timezone`, zoneSql(sql`s.timezone`, sql`'UTC'`))})`;
const daytime = (at: SQL) => sql`extract(hour from ${localClock(at)})::int between ${DAY_STARTS} and ${DAY_ENDS - 1}`;
const localDay = (at: SQL) => sql`to_char(${localClock(at)}, 'YYYY-MM-DD')`;
const reminderInbox = sql`notifications join organization_members m
  on m.org_id = notifications.org_id and m.user_id = notifications.user_id
  join users on users.id = m.user_id and ${accountInUse}`;
const remindedToday = (at: SQL) => sql`exists (select 1 from outbox ob
  where ob.dedupe_key = 'right_hand.said:' || notifications.org_id::text ||
    ':team_watch.remind:' || notifications.user_id || ':' || ${localDay(at)})`;

/** The share of the month gone, never zero: a budget's pace is what was spent over it. */
const monthShare = (now: Date) => {
  const start = monthStartUtc(now).getTime();
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  return Math.max((now.getTime() - start) / (end - start), 0.001);
};

const pausedSchedule = (
  org: SQL,
  now: Date,
) => sql`rt.org_id = ${org} and not rt.active and rt.paused_reason = 'failing'
        and rt.trigger_type = 'schedule' and rt.deleted_at is null
        and rt.updated_at < ${new Date(+now - ROUTINE_RESUME_AFTER_MS).toISOString()}::timestamptz
        and rt.updated_at > ${new Date(+now - RESUME_WITHIN_MS).toISOString()}::timestamptz`;

/** The sweep and the job look at the same rows. Only the sweep skips blips outright. An open
 * notice still lists them, without bringing it back unread until the grace period passes. */
function problemSources(org: SQL, now: Date) {
  const budget = sql`coalesce(a.monthly_budget_nano_usd, s.default_agent_budget_nano_usd,
    ${DEFAULT_AGENT_BUDGET_NANO_USD}::bigint)`;
  const lastSeen = sql`coalesce(mc.last_seen_at, mc.updated_at)`;
  const period = periodOf(now);
  return [
    {
      // Usage reports rewrite updated_at even while the plan stays signed out.
      fields: sql`'sign_in', ma.id, ma.label, ma.created_by, 'personal'`,
      created: sql`ma.created_at`,
      since: sql`greatest(ma.created_at, ma.last_used_at, ma.last_success_at)`,
      grace: true,
      from: sql`machine_accounts ma where ma.org_id = ${org} and ma.status = 'signed_out'
        and ma.created_by is not null and (ma.shared or exists (select 1 from agents a where a.org_id = ma.org_id
          and a.brain_account_id = ma.id and a.archived_at is null))`,
    },
    {
      fields: sql`'connector', c.id, c.label, coalesce(c.owner_user_id, c.created_by_user_id),
        case when c.owner_user_id is null then 'connectors' else 'personal' end`,
      created: sql`c.created_at`,
      since: sql`c.updated_at`,
      grace: true,
      from: sql`connector_connections c where c.org_id = ${org} and c.status = 'needs_reconnect'
        and c.revoked_at is null`,
    },
    {
      fields: sql`'mailbox', ml.id, coalesce(nullif(ml.address, ''), ml.label), ml.created_by_user_id, 'personal'`,
      created: sql`ml.created_at`,
      since: sql`ml.updated_at`,
      grace: true,
      from: sql`mail_accounts ml where ml.org_id = ${org} and ml.status = 'needs_reconnect'
        and ml.revoked_at is null and ml.created_by_user_id is not null`,
    },
    {
      fields: sql`'database', d.id, d.label, d.created_by_user_id, 'connectors'`,
      created: sql`d.created_at`,
      since: sql`d.updated_at`,
      from: sql`db_connections d where d.org_id = ${org} and d.status = 'needs_reconnect' and d.revoked_at is null`,
    },
    {
      // Raised and used up again in the same month is another episode.
      fields: sql`case when b.spent_nano_usd >= ${budget} then 'budget_out' else 'budget_low' end,
        a.id, a.name, a.owner_user_id, 'manager'`,
      episode: sql`${period}::text || ':' || ${budget}::text`,
      created: sql`a.created_at`,
      since: sql`${monthStartUtc(now).toISOString()}::timestamptz`,
      from: sql`agent_budget_periods b join agents a on a.id = b.agent_id and a.org_id = b.org_id
        where b.org_id = ${org} and b.period_start = ${period}::date and a.archived_at is null
          and ${budget} > 0 and (b.spent_nano_usd >= ${budget}
            or (b.spent_nano_usd >= ${BUDGET_LOW_RATIO}::numeric * ${budget}
              and b.spent_nano_usd > ${monthShare(now)}::float8 * ${budget}))`,
    },
    {
      fields: sql`'computer', mc.id, mc.name, mc.paired_by_user_id, 'configure'`,
      created: sql`mc.created_at`,
      since: lastSeen,
      from: sql`machines mc where mc.org_id = ${org} and mc.kind = 'connected' and mc.deleted_at is null
        and ${lastSeen} < ${new Date(+now - OFFLINE_GRACE_MS).toISOString()}::timestamptz
        and exists (select 1 from agent_runs r where r.waiting_machine_id = mc.id)`,
    },
  ];
}

/**
 * Queues one check for each open workspace that has the right hand, "Cuidar da equipe" on and something the check
 * would act on: an open row of its own (to close once fixed), a problem as `problemsOf` reads it, a routine it may
 * resume, an ask to remind of today. A workspace with something new (`NEW_FOR_MS`) gets one check per 10-minute
 * window. One where everything only stands as it was, one an hour. With the switch off or the right hand gone, one
 * last check while a row of its own is open, to close it. Returns how many it queued.
 */
export async function enqueueTeamWatches(db: Database, now: Date = new Date()): Promise<number> {
  const at = sql`${now.toISOString()}::timestamptz`;
  const ago = (ms: number) => sql`(${at} - make_interval(secs => ${ms / 1000}))`;
  const isNew = (since: SQL) => sql`${since} > ${ago(NEW_FOR_MS)}`;
  const ownRows = sql`notifications n where n.org_id = organizations.id and n.kind = 'team_watch'
    and n.done_at is null`;
  // What there is to look at, each as rows under the workspace, and which of them are new. The conditions are the
  // check's own (`problemsOf`, `resumeCleared`, `remindUnread`): a row here that the check would pass over costs a
  // job each time.
  const reasons: { from: SQL; fresh?: SQL }[] = [
    { from: ownRows, fresh: isNew(sql`n.updated_at`) },
    ...problemSources(sql`organizations.id`, now).map(({ from, since, grace, episode }) => ({
      from: grace ? sql`${from} and ${since} < ${ago(TELL_GRACE_MS)}` : from,
      fresh: episode ? sql`false` : isNew(since),
    })),
    { from: sql`routines rt where ${pausedSchedule(sql`organizations.id`, now)}` },
    {
      from: sql`${reminderInbox} where notifications.org_id = organizations.id
        and ${unreadAsk(at)} and ${daytime(at)} and not ${remindedToday(at)}`,
      fresh: sql`true`,
    },
  ];
  // 2: something new. 1: only what stands. 0: nothing.
  const level = sql`greatest(${sql.join(
    reasons.map(
      (r) => sql`coalesce((select max(case when ${r.fresh ?? sql`false`} then 2 else 1 end) from ${r.from}), 0)`,
    ),
    sql`, `,
  )})`;
  const window = Math.floor(now.getTime() / WINDOW_MS);
  const result = await db.execute(sql`with ${await knownZones(db)}, eligible as materialized (
        select organizations.id, case
          when coalesce(s.team_watch, true) and exists (select 1 from agents a where a.org_id = organizations.id
            and a.builtin = 'right_hand' and a.archived_at is null) then ${level}
          when exists (select 1 from ${ownRows}) then 2
          else 0 end as level
        from organizations
        left join organization_settings s on s.org_id = organizations.id
        where ${openOrg}
      ), queued as (
        insert into outbox (id,org_id,kind,payload,dedupe_key,max_attempts)
        select gen_random_uuid(), id, ${TEAM_WATCH_JOB}, '{}'::jsonb,
          ${TEAM_WATCH_JOB}::text || ':' || id || ':' ||
            case when level > 1 then ${window}::bigint else ${window - (window % WINDOWS_AN_HOUR)}::bigint end, 3
        from eligible where level > 0 order by id on conflict (dedupe_key) do nothing returning 1
      ) select count(*)::int as n from queued`);
  return rowsOf<{ n: number }>(result)[0]?.n ?? 0;
}

// ── The job ───────────────────────────────────────────────────────────────────

/**
 * One look at a workspace: what it may fix, what it tells, what it reminds of. With the switch off or the right hand
 * gone it only closes the rows it had open: nobody is left with a notice that nothing will ever close.
 */
export async function runTeamWatch(deps: JobDeps, orgId: string, now: Date = new Date()): Promise<void> {
  const { db } = deps;
  const inbox: NotificationDeps = { db, pubsub: deps.pubsub, now: () => now };
  const lodi = await lodiFor(db, orgId, undefined, "teamWatch");
  if (!lodi) {
    const open = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(eq(notifications.orgId, orgId), eq(notifications.kind, "team_watch"), isNull(notifications.doneAt)));
    if (open.length) await resolveNotifications(inbox, orgId, { ids: open.map((r) => r.id) });
    return;
  }
  await resumeCleared(deps, orgId, lodi, now);
  // Serialize the rolling allowance with the delivery and its receipts. Subscribers read committed rows.
  const events = holdEvents(deps.pubsub);
  const zones = await knownZones(db);
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`team-watch:${orgId.toLowerCase()}`},0))`);
    const held = { ...inbox, db: tx, pubsub: events.pubsub };
    await tellProblems(held, orgId, lodi, now);
    await remindUnread(held, orgId, now, zones);
  });
  await events.flush();
}

// ── Fixes ─────────────────────────────────────────────────────────────────────

/**
 * Scheduled routines that paused themselves as `failing`: one whose last failures were all for causes outside it
 * (`outsideRoutineFailure`) and whose agent can think now is resumed, once between two good runs. A routine that
 * fails for its own reasons, or pauses again after this, stays paused: its pause notice already told its people.
 */
async function resumeCleared(deps: JobDeps, orgId: string, lodi: Agent, now: Date) {
  const { db } = deps;
  type Candidate = {
    id: string;
    agentId: string;
    version: string;
    brain: unknown;
    target: unknown;
    receipt: string;
    failures: { code: string | null; error: string | null }[];
  };
  // Compare timestamps in Postgres. Only the durable receipt uses the millisecond clock.
  const paused = rowsOf<Candidate>(
    await db.execute(sql`
    select rt.id,rt.agent_id as "agentId",rt.xmin::text as version,rt.brain,rt.target,
      episode.receipt, recent.failures
    from routines rt
    cross join lateral (
      select coalesce(max(finished_at),'epoch'::timestamptz) as at from routine_runs
      where routine_id=rt.id and org_id=rt.org_id and status in ('reported','silent')
    ) good
    cross join lateral (select ${ROUTINE_RESUME_PREFIX}::text || rt.id::text || ':' ||
      floor(extract(epoch from good.at)*1000)::bigint as receipt) episode
    cross join lateral (
      select jsonb_agg(jsonb_build_object('code',f.code,'error',a.error)) as failures
      from (
        select code,agent_run_id from routine_runs where org_id=rt.org_id and routine_id=rt.id
          and status='failed' and finished_at > good.at
        order by finished_at desc,at desc,id desc limit ${ROUTINE_FATIGUE_LIMIT}
      ) f left join agent_runs a on a.id=f.agent_run_id and a.org_id=rt.org_id
      having count(*)=${ROUTINE_FATIGUE_LIMIT}
    ) recent
    where ${pausedSchedule(sql`${orgId}`, now)}
      and not exists (select 1 from outbox where dedupe_key=${saidKey(orgId, "")}::text || episode.receipt)`),
  );
  const groups = groupBy(paused, (r) =>
    r.failures.every((f) => outsideRoutineFailure(f.code, f.error)) ? r.agentId : undefined,
  );
  if (!groups.size) return;
  const workers = await db
    .select()
    .from(agents)
    .where(
      and(
        eq(agents.orgId, orgId),
        isNull(agents.archivedAt),
        sql`${agents.id} in (select value::uuid from jsonb_array_elements_text(${JSON.stringify([...groups.keys()])}::jsonb))`,
      ),
    );
  const ready = [];
  for (const agent of workers) {
    const checked = new Map<string, boolean>();
    for (const r of groups.get(agent.id) ?? []) {
      const { model } = rondaModelOf(r.target);
      const brain =
        routineBrainOf(r.brain) ??
        (model ? routineBrainOf({ brain: "model", model }) : routineBrainOf(agent.routineBrain));
      const key = JSON.stringify(brain);
      if (!checked.has(key)) {
        const ai = await backgroundAiState(
          { db, gateway: deps.gateway, machines: deps.machines ?? null },
          agent,
          brain,
        );
        checked.set(key, ai.state === "ready");
      }
      if (checked.get(key)) ready.push({ id: r.id, version: r.version, receipt: r.receipt });
    }
  }
  await resumeRoutinesBySystem(deps, orgId, ready, { type: "agent", id: lodi.id });
}

// ── Tells ─────────────────────────────────────────────────────────────────────

interface Problem {
  cause: TeamWatchCause;
  id: string;
  name: string;
  episode: string;
  since: number;
  ripe: boolean;
  userId: string;
  locale: string | null;
}

async function problemsOf(db: Database, orgId: string, now: Date): Promise<Problem[]> {
  const sources = problemSources(sql`${orgId}::uuid`, now).map(
    ({ fields, created, since, from, grace, episode }, priority) =>
      sql`select ${fields}, ${created}, ${priority}::int, floor(extract(epoch from ${since})*1000)::bigint,
      ${grace ?? false}::boolean, ${episode ?? sql`null::text`} from ${from}`,
  );
  const members = sql`organization_members m join users on users.id = m.user_id and ${accountInUse}`;
  const may = (key: RolePermission) => maySql(sql`m.org_id`, sql`m.user_id`, key);
  const first = (allowed: SQL) => sql`(select m.user_id from ${members}
    where m.org_id = ${orgId} and ${allowed} order by (m.role = 'owner') desc, m.created_at limit 1)`;
  // A person's own connections never fall back. An agent's fallback must manage that specific agent.
  return rowsOf<Problem>(
    await prepareSql(
      db,
      "team_watch_problems",
      sql`
    with problems(cause,id,name,owner,access,created,priority,ms,grace,period) as (
      select p.* from (select ${orgId}::uuid as id) org left join organization_settings s on s.org_id = org.id
      cross join lateral (${sql.join(sources, sql` union all `)}) p
    ), addressed as materialized (
      select p.*, coalesce(m.user_id, case p.access
        when 'connectors' then ${first(may("manage_connectors"))}
        when 'configure' then ${first(may("configure"))}
        when 'manager' then ${first(sql`exists (select 1 from agents a where a.id = p.id and a.org_id = m.org_id
          and ${managesAgentSql("a", sql`m.user_id`)})`)}
      end) as recipient
      from problems p left join (${members}) on m.org_id = ${orgId} and m.user_id = p.owner
        and (p.access <> 'connectors' or ${may("manage_connectors")})
        and (p.access <> 'manager' or ${may("manage_agents")})
    )
    select cause, a.id, a.name, recipient as "userId", users.locale, ms::float8 as since,
      coalesce(period, ms::text) as episode, period is not null or
      (ms > ${+now - OLD_NEWS_MS} and (not grace or ms < ${+now - TELL_GRACE_MS})) as ripe
    from addressed a join users on users.id = recipient order by priority, ms, created, a.id`,
    ).execute(),
  );
}

async function existingReceipts(db: Database, orgId: string, keys: string[]) {
  if (!keys.length) return new Set<string>();
  const rows = rowsOf<{ key: string }>(
    await db.execute(sql`
    select dedupe_key as key from outbox where dedupe_key in (
      select ${saidKey(orgId, "")}::text || k from jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb) as k)`),
  );
  return new Set(rows.map((r) => r.key));
}

const toldKey = (p: Problem) => `team_watch.told:${p.userId}:${p.cause}:${p.id}:${p.episode}`;

/** Latest matching notice per recipient and object, including resolved notices. Map failed agents to their
 * own plan or computer before grouping. A notice one microsecond after the episode still counts. */
async function saidElsewhere(db: Database, orgId: string, problems: Problem[]) {
  let earliest = Infinity;
  const users = new Set<string>();
  for (const p of problems) {
    if (p.cause !== "sign_in" && p.cause !== "computer" && p.cause !== "budget_out") continue;
    earliest = Math.min(earliest, p.since);
    users.add(p.userId);
  }
  if (!users.size) return new Map<string, number>();
  const rows = rowsOf<{ key: string; at: number }>(
    await prepareSql(
      db,
      "team_watch_other",
      sql`
    with notices as (
      select user_id, created_at, kind, source, actors, latest, latest->>'reason' as reason
      from notifications where org_id = ${orgId} and created_at > ${new Date(earliest).toISOString()}::timestamptz
        and user_id in (select jsonb_array_elements_text(${JSON.stringify([...users])}::jsonb))
        and (kind in ('device.waiting','routine_stalled')
          or (kind in ('run_failed','routine_failed','widget_failed') and latest->>'reason' in ('budget_exceeded','not_logged_in'))
          or (kind = 'run_failed' and latest->>'reason' = 'machine_offline'))
    ), targets as (
      select user_id, created_at, 'computer' as cause, source->>'machineId' as target
        from notices where kind in ('device.waiting','routine_stalled')
      union all
      select n.user_id, n.created_at,
        case reason when 'budget_exceeded' then 'budget_out' when 'not_logged_in' then 'sign_in' else 'computer' end,
        case reason when 'budget_exceeded' then a.id when 'not_logged_in' then a.brain_account_id else a.machine_id end::text
      from notices n cross join lateral (
        select actor->>'id' as id
        from jsonb_array_elements(case when jsonb_typeof(n.actors) = 'array' then n.actors end) actor
        where actor->>'type' = 'agent'
        union all
        select failure->>'agentId' from jsonb_array_elements(
          case when jsonb_typeof(n.latest->'failures') = 'array' then n.latest->'failures' end) failure
      ) actor join agents a on a.org_id = ${orgId} and a.id::text = actor.id
      where n.kind in ('run_failed','routine_failed','widget_failed')
    )
    select user_id || ':' || cause || ':' || target as key, ceil(extract(epoch from max(created_at))*1000)::float8 as at
    from targets where target is not null group by user_id,cause,target`,
    ).execute(),
  );
  return new Map(rows.map((r) => [r.key, r.at]));
}

/** The names a row's sentence says, as a list in the person's language: the first ones, then how many more. */
export const teamWatchNames = (names: readonly string[], locale: AppLocale) =>
  formatList(locale, [
    ...names.slice(0, MAX_NAMES),
    ...(names.length > MAX_NAMES
      ? [serverText(locale, "notifications.namesMore", { count: String(names.length - MAX_NAMES) })]
      : []),
  ]);

/**
 * Tells each problem to the one person who can fix it: one open row per person and cause, listing all of that cause
 * that is theirs, rewritten in place as the list changes and done only once nothing of it is wrong any more (a
 * problem stays listed for as long as its own status says so, whatever else moved on its row). A new row comes only
 * for a problem wrong for long enough that this person was never told (`toldKey`), so one put away with "Feito" does
 * not return, and at most `TEAM_WATCH_DAILY_ROWS` new rows a person a day. What another notice of theirs says of the
 * same thing (`saidElsewhere`) is left to that notice, whichever came first.
 */
async function tellProblems(deps: NotificationDeps, orgId: string, lodi: Agent, now: Date): Promise<void> {
  const { db } = deps;
  const problems = await problemsOf(db, orgId, now);
  const other = await saidElsewhere(db, orgId, problems);
  const told = await existingReceipts(db, orgId, problems.map(toldKey));
  const mark: string[] = [];
  const groups = groupBy(problems, (p) => {
    const key = `${p.userId}:${p.cause}`;
    if ((other.get(`${key}:${p.id}`) ?? -Infinity) <= p.since) return key;
    if (!told.has(saidKey(orgId, toldKey(p)))) mark.push(toldKey(p));
    return undefined;
  });
  const cutoff = new Date(+now - DAY_MS);
  const rows = await db
    .select({
      id: notifications.id,
      userId: notifications.userId,
      source: notifications.source,
      latest: notifications.latest,
      count: notifications.count,
      doneAt: notifications.doneAt,
      recent: gt(notifications.createdAt, cutoff),
    })
    .from(notifications)
    .where(
      and(
        eq(notifications.orgId, orgId),
        eq(notifications.kind, "team_watch"),
        or(isNull(notifications.doneAt), gt(notifications.createdAt, cutoff)),
      ),
    );
  const today = new Map<string, number>();
  const open = new Map<string, (typeof rows)[number]>();
  const fixed: string[] = [];
  for (const row of rows) {
    if (row.recent) today.set(row.userId, (today.get(row.userId) ?? 0) + 1);
    if (row.doneAt) continue;
    const key = `${row.userId}:${row.latest.reason}`;
    if (groups.has(key)) open.set(key, row);
    else fixed.push(row.id);
  }
  if (fixed.length) await resolveNotifications(deps, orgId, { ids: fixed });

  for (const [key, list] of groups) {
    const head = list[0];
    if (!head) continue;
    const { userId, cause } = head;
    const fresh = list.filter((p) => p.ripe && !told.has(saidKey(orgId, toldKey(p))));
    const row = open.get(key);
    const count = today.get(userId) ?? 0;
    const first = fresh[0];
    if (!row && (!first || count >= TEAM_WATCH_DAILY_ROWS)) continue;
    const names = list.map((p) => p.name);
    const only = list.length === 1 ? head : undefined;
    const source: NotificationSource = {
      ...(only && cause.startsWith("budget_") ? { agentId: only.id } : {}),
      ...(only && cause === "computer" ? { machineId: only.id } : {}),
      ...(only && cause === "sign_in" ? { accountId: only.id } : {}),
    };
    const locale = appLocale([head.locale], true) ?? "en";
    const latest = {
      reason: cause,
      names: names.slice(0, MAX_NAMES),
      text: serverText(locale, `notifications.teamWatch.${cause}`, {
        names: teamWatchNames(names, locale),
        count: String(names.length),
      }),
    };
    if (row) {
      // It lists everything of that cause at once, and comes back unread only for what is wrong for long enough.
      if (
        fresh.length > 0 ||
        row.count !== names.length ||
        row.latest.text !== latest.text ||
        !isDeepStrictEqual(row.source, source) ||
        !isDeepStrictEqual(row.latest.names, latest.names)
      )
        await rewriteNotification(deps, row.id, { count: names.length, source, latest, unread: fresh.length > 0 });
      for (const p of fresh) mark.push(toldKey(p));
      continue;
    }
    if (!first) continue;
    const groupKey = `team_watch:${cause}:${first.id}:${first.episode}`;
    const [made] = await notify(deps, {
      orgId,
      userIds: [userId],
      kind: "team_watch",
      groupKey,
      // A budget about to end stops nothing yet: a plain row, which reaches no device.
      waiting: cause !== "budget_low",
      actor: { type: "agent", id: lodi.id },
      source,
      latest,
    });
    if (!made) {
      // A crash after delivery can leave a dismissed row without a receipt. Its key proves
      // only the first episode was delivered. Leave later episodes for the next check.
      const [prior] = await db
        .select({ id: notifications.id })
        .from(notifications)
        .where(
          and(
            eq(notifications.orgId, orgId),
            eq(notifications.userId, userId),
            eq(notifications.groupKey, groupKey),
            eq(notifications.kind, "team_watch"),
          ),
        )
        .limit(1);
      if (prior) mark.push(toldKey(first));
      continue;
    }
    today.set(userId, count + 1);
    if (names.length > 1) await rewriteNotification(deps, made.id, { count: names.length, source, latest });
    for (const p of fresh) mark.push(toldKey(p));
  }
  await saidMany(db, orgId, mark);
}

// ── Reminders ─────────────────────────────────────────────────────────────────

/**
 * One reminder a day for what a person left unread in "Esperando você" for hours (an approval, an agent's question, a
 * secret to give), in their own daytime: the oldest comes back on top and goes to their devices once, saying how many
 * still wait, and every one of them is marked reminded, so none is ever reminded twice. Approvals are left to the
 * digest of approvals only when one of its cards holds them: it is asked to post or grow its card here, so a person
 * it never summed up for (their approvals are older than it, or they turned it on since) gets one, and a person it
 * cannot write to, or whose approvals it does not count, is reminded like anyone else.
 */
async function remindUnread(deps: NotificationDeps, orgId: string, now: Date, zones: SQL) {
  const { db } = deps;
  const at = sql`${now.toISOString()}::timestamptz`;
  type Ask = {
    id: string;
    userId: string;
    kind: string;
    day: string;
    approval: string | null;
    digestOff: boolean;
    spent: boolean;
  };
  // Lock before counting. A concurrent read, dismissal or snooze rechecks unreadAsk after the wait.
  const asks = rowsOf<Ask>(
    await prepareSql(
      db,
      "team_watch_asks",
      sql`with ${zones}
    select notifications.id, notifications.user_id as "userId", notifications.kind,
      notifications.source->>'approvalId' as approval, ${localDay(at)} as day,
      ${lodiPrefsSql.digestOff} as "digestOff", ${remindedToday(at)} as spent
    from ${reminderInbox} left join organization_settings s on s.org_id = notifications.org_id
    where notifications.org_id = ${orgId} and ${unreadAsk(at)} and ${daytime(at)}
    order by notifications.created_at, notifications.id for update of notifications`,
    ).execute(),
  );
  if (!asks.length) return;
  // Only approvals need the authority check. Keep its joins out of empty and ordinary inboxes.
  const approvals = asks.filter((r) => r.kind === "approval").map((r) => r.id);
  const hidden = new Set<string>();
  if (approvals.length) {
    const excluded = await db.execute(sql`select id from notifications where org_id=${orgId}
      and id=any(${`{${approvals.join(",")}}`}::uuid[]) and not (${stillDecides(sql`notifications.user_id`)})`);
    for (const row of rowsOf<{ id: string }>(excluded)) hidden.add(row.id);
  }
  const mark: { id: string; still?: number }[] = [];
  const keys = new Map<string, string>();
  const receipts: string[] = [];
  const firsts: Ask[] = [];
  const digest = liveLodiSwitches().includes("digest");
  for (const [userId, group] of groupBy(asks, (r) => r.userId)) {
    const card =
      digest && !group[0]?.digestOff && group.some((r) => r.kind === "approval" && !hidden.has(r.id))
        ? new Set(await digestCardIds(deps, orgId, userId, now))
        : null;
    const pending = group.filter((r) => {
      if (!hidden.has(r.id) && !(r.kind === "approval" && r.approval && card?.has(r.approval))) return true;
      mark.push({ id: r.id });
      return false;
    });
    const first = pending[0];
    if (!first || first.spent) continue;
    firsts.push(first);
    receipts.push(`team_watch.remind:${userId}:${first.day}`);
    keys.set(first.id, `team_watch:${first.day}`);
    for (const r of pending) mark.push({ id: r.id, still: r === first ? pending.length : undefined });
  }
  if (!mark.length) return;
  await db.execute(sql`update notifications n set
    latest=n.latest || jsonb_strip_nulls(jsonb_build_object('reminder',true,'still',v.still)),
    updated_at=case when v.still is null then n.updated_at else ${at} end
    from jsonb_to_recordset(${JSON.stringify(mark)}::jsonb) v(id uuid,still int)
    where n.org_id=${orgId} and n.id=v.id`);
  await saidMany(db, orgId, receipts);
  await deliverReminders(deps, firsts, now, keys);
}

export const teamWatchLane = defineLodiLane({
  switch: "teamWatch",
  live: true,
  jobs: { [TEAM_WATCH_JOB]: (deps, orgId) => runTeamWatch(deps, orgId) },
  sweep: enqueueTeamWatches,
});
