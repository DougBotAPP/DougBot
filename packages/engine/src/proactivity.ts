import type { PubSub } from "@dougbot/adapters";
import { type Database, type Executor, rowsOf, sql } from "@dougbot/db";
import {
  DEFAULT_PROACTIVITY,
  type Initiative,
  type InitiativeAction,
  PROACTIVE_SOURCES,
  PROACTIVE_TOPICS,
  type ProactiveSource,
  type ProactiveTopic,
  type ProactivityPatch,
  type ProactivityPrefs,
  type ProactivityView,
} from "@dougbot/ui/proactivity";
import { audienceSql } from "./audience";
import { NotFoundError, ValidationError } from "./errors";
import { isValidTimeZone } from "./management";
import { notificationSnippet, notify } from "./notifications";
import { getMembership, requirePermission } from "./organizations";
import { currentSources, type SourceRef } from "./proactive-source";
import { workRefusal } from "./standing";
import { taskSeenSql } from "./task-access";

const DAY = 86_400_000;
const ACTIVE = sql`p.status in ('open','snoozed','paused','digest')`;

// Store the person's switches beside their day and week preferences. Both writers merge under the same row lock.
export async function proactiveSettings(db: Executor, orgId: string, userId: string, lock = false) {
  const [row] = rowsOf<{
    prefs: ProactivityPrefs | null;
    zone: string;
    reset_at: string | null;
    declined: string[] | null;
  }>(
    await db.execute(sql`select m.team_week->'proactivity' as prefs,m.team_week->'declinedReviews' as declined, m.team_week->>'learningSince' as reset_at,
      coalesce(m.timezone,s.timezone,'UTC') as zone from organization_members m
      left join organization_settings s on s.org_id=m.org_id
      where m.org_id=${orgId} and m.user_id=${userId} ${lock ? sql`for update of m` : sql``}`),
  );
  if (!row) throw new NotFoundError("Not a workspace member");
  const prefs: ProactivityPrefs = {
    ...DEFAULT_PROACTIVITY,
    ...row.prefs,
    topics: { ...DEFAULT_PROACTIVITY.topics, ...row.prefs?.topics },
  };
  return {
    prefs,
    declined: row.declined ?? [],
    zone: isValidTimeZone(row.zone) ? row.zone : "UTC",
    resetAt: row.reset_at,
    configured: !!row.prefs,
  };
}

export async function updateProactivity(db: Database, userId: string, orgId: string, patch: ProactivityPatch) {
  await requirePermission(db, userId, orgId, "read");
  await db.transaction(async (tx) => {
    const { prefs, declined } = await proactiveSettings(tx, orgId, userId, true);
    const { resetLearning, declineReview, ...changes } = patch;
    if (declineReview) {
      const ids = [...new Set([...declined, declineReview])];
      await tx.execute(sql`update organization_members set team_week=team_week || ${JSON.stringify({ declinedReviews: ids })}::jsonb
          where org_id=${orgId} and user_id=${userId}`);
      await tx.execute(sql`update routines set active=false,next_run_at=null,updated_at=now() where org_id=${orgId}
         and created_by_user_id=${userId} and proactivity->>'reviewId'=${declineReview}`);
      if (!resetLearning && !Object.keys(changes).length) return;
    }
    const next = { ...prefs, ...changes, topics: { ...prefs.topics, ...changes.topics } };
    if (
      !Number.isInteger(next.dailyLimit) ||
      next.dailyLimit < 1 ||
      next.dailyLimit > 20 ||
      [next.startHour, next.endHour].some((h) => !Number.isInteger(h) || h < 0 || h > 23) ||
      !next.sources.every((s) => PROACTIVE_SOURCES.includes(s)) ||
      !PROACTIVE_TOPICS.every((t) => ["instant", "digest", "off"].includes(next.topics[t]))
    )
      throw new ValidationError("Invalid preferences");
    const value = { proactivity: next, ...(resetLearning ? { learningSince: new Date().toISOString() } : {}) };
    await tx.execute(sql`update organization_members set team_week=team_week || ${JSON.stringify(value)}::jsonb
       where org_id=${orgId} and user_id=${userId}`);
  });
  return getProactivity(db, userId, orgId);
}

// Recheck what still belongs to the reader. A past alert must never restore access to a conversation or a task.
const visible = sql`(p.source_ref->>'kind' is distinct from 'review' or exists(
    select 1 from routines r where r.org_id=p.org_id and r.id=p.routine_id and r.agent_id=p.agent_id
      and r.active and r.deleted_at is null and r.created_by_user_id=p.user_id and r.proactivity->>'reviewId'=p.source_ref->>'id'))
  and exists(select 1 from channel_members cm where cm.org_id=p.org_id and cm.channel_id=p.channel_id and cm.user_id=p.user_id)
  and (p.message_id is null or exists(select 1 from messages m where m.org_id=p.org_id and m.channel_id=p.channel_id
    and m.id=p.message_id and m.deleted_at is null))
  and (p.source_channel_id is null or exists(select 1 from channel_members cm where cm.org_id=p.org_id
    and cm.channel_id=p.source_channel_id and cm.user_id=p.user_id))
  and (p.plan_at is null or exists(select 1 from issue_assignees ia where ia.org_id=p.org_id and ia.issue_id=p.task_id
    and ia.assignee_type='person' and ia.assignee_id=p.user_id and ia.plan_at=p.plan_at))
  and (p.task_id is null or exists(select 1 from issues t where t.org_id=p.org_id and t.id=p.task_id
    and t.status not in ('done','canceled') and ${taskSeenSql("t", sql`p.user_id`)}))
  and exists(select 1 from agents a where a.org_id=p.org_id and a.id=p.agent_id and a.deleted_at is null
    and a.archived_at is null and ${audienceSql("a", sql`p.user_id`)})`;

export async function activeInitiatives(
  db: Executor,
  orgId: string,
  userId: string,
  now: Date,
  options: { digestFor?: string; checks?: { ids: string[]; routineId: string } } = {},
) {
  const { digestFor: readerAgentId, checks } = options;
  const rows = rowsOf<
    Omit<Initiative, "createdAt" | "until"> & {
      createdAt: Date | string;
      until: Date | string | null;
      source: ProactiveSource | null;
      sourceRef: (SourceRef & { localNotice?: boolean }) | null;
    }
  >(
    await db.execute(sql`select p.id,p.agent_id as "agentId",a.name as "agentName",p.topic,p.source,p.source_ref as "sourceRef",p.body as text,
      p.channel_id as "channelId",p.message_id as "messageId",p.status,p.until_at as until,p.created_at as "createdAt"
      from proactive_initiatives p join agents a on a.org_id=p.org_id and a.id=p.agent_id
      where p.org_id=${orgId} and p.user_id=${userId} and ${ACTIVE}
      and (p.expires_at is null or p.expires_at>${now}) and ${visible}
      ${
        checks
          ? sql`and p.routine_id=${checks.routineId} and p.id in (${sql.join(
              checks.ids.map((id) => sql`${id}::uuid`),
              sql`,`,
            )})`
          : sql``
      }
      ${readerAgentId ? sql`and p.status='digest' and p.digest_at is null` : sql``}
      order by p.created_at desc limit 100`),
  );
  const current = await currentSources(db, orgId, userId, rows);
  // Doug may summarize only evidence that the coordinating agent can read as well.
  const shareable = readerAgentId
    ? await currentSources(
        db,
        orgId,
        userId,
        rows.map((row) => ({ ...row, agentId: readerAgentId })),
      )
    : current;
  return rows
    .filter((x) => current.has(x.id) && shareable.has(x.id))
    .map(({ createdAt, until, sourceRef, ...item }) => ({
      ...item,
      ...(readerAgentId && sourceRef?.localNotice ? { localNotice: true } : {}),
      createdAt: new Date(createdAt).toISOString(),
      until: until ? new Date(until).toISOString() : null,
    }));
}

/** `activeInitiatives` across several workspaces in one query, capped at 100 per workspace and grouped by org id. */
export async function activeInitiativesByOrgs(
  db: Executor,
  orgIds: string[],
  userId: string,
  now: Date,
): Promise<Map<string, Awaited<ReturnType<typeof activeInitiatives>>>> {
  const unique = [...new Set(orgIds)];
  const out = new Map<string, Awaited<ReturnType<typeof activeInitiatives>>>();
  if (unique.length === 0) return out;
  const idArray = `{${unique.join(",")}}`;
  const rows = rowsOf<
    Omit<Initiative, "createdAt" | "until"> & {
      orgId: string;
      createdAt: Date | string;
      until: Date | string | null;
      source: ProactiveSource | null;
      sourceRef: SourceRef | null;
    }
  >(
    await db.execute(sql`select "orgId", id, "agentId", "agentName", topic, source, "sourceRef", text,
        "channelId", "messageId", status, until, "createdAt"
      from (
        select p.org_id as "orgId", p.id, p.agent_id as "agentId", a.name as "agentName", p.topic, p.source,
          p.source_ref as "sourceRef", p.body as text, p.channel_id as "channelId", p.message_id as "messageId",
          p.status, p.until_at as until, p.created_at as "createdAt",
          row_number() over (partition by p.org_id order by p.created_at desc) as rn
        from proactive_initiatives p join agents a on a.org_id = p.org_id and a.id = p.agent_id
        where p.org_id = any(${idArray}::uuid[]) and p.user_id = ${userId} and ${ACTIVE}
          and (p.expires_at is null or p.expires_at > ${now}) and ${visible}
      ) ranked
      where rn <= 100
      order by "createdAt" desc`),
  );
  if (rows.length === 0) return out;
  const byOrg = new Map<string, typeof rows>();
  for (const row of rows) {
    const list = byOrg.get(row.orgId);
    if (list) list.push(row);
    else byOrg.set(row.orgId, [row]);
  }
  await Promise.all(
    [...byOrg.entries()].map(async ([orgId, orgRows]) => {
      const current = await currentSources(db, orgId, userId, orgRows);
      out.set(
        orgId,
        orgRows
          .filter((x) => current.has(x.id))
          .map(({ orgId: _orgId, createdAt, until, sourceRef: _, ...item }) => ({
            ...item,
            createdAt: new Date(createdAt).toISOString(),
            until: until ? new Date(until).toISOString() : null,
          })),
      );
    }),
  );
  return out;
}

export async function getProactivity(db: Database, userId: string, orgId: string): Promise<ProactivityView> {
  await requirePermission(db, userId, orgId, "read");
  const now = new Date();
  const [{ prefs, declined }, items, stats] = await Promise.all([
    proactiveSettings(db, orgId, userId),
    activeInitiatives(db, orgId, userId, now),
    db.execute(sql`select count(sent_at)::int as sent,
       count(*) filter(where status='accepted')::int as accepted,
       count(*) filter(where status='dismissed')::int as dismissed,
       count(*) filter(where sent_at<${new Date(now.getTime() - 2 * DAY)} and status='open' and acted_at is null)::int as ignored,
       count(snoozed_at)::int as snoozed,
       coalesce(sum((select sum(u.cost_nano_usd) from usage_records u where u.org_id=p.org_id and u.run_id=p.run_id)),0)::float8 / 1e9 as "costUsd"
       from proactive_initiatives p where org_id=${orgId} and user_id=${userId} and created_at>=${new Date(now.getTime() - 30 * DAY)}`),
  ]);
  return {
    prefs,
    ...(declined.length ? { declinedReviews: declined } : {}),
    items: items.map(({ source: _, ...item }) => item),
    stats: rowsOf<ProactivityView["stats"]>(stats)[0] ?? {
      sent: 0,
      accepted: 0,
      ignored: 0,
      dismissed: 0,
      snoozed: 0,
      costUsd: 0,
    },
  };
}

export async function actOnInitiative(db: Database, userId: string, orgId: string, input: InitiativeAction) {
  await requirePermission(db, userId, orgId, "read");
  const now = new Date();
  const until = input.action === "snooze" ? new Date(input.until ?? "") : null;
  if (until && !(until > now && until.getTime() <= now.getTime() + 365 * DAY))
    throw new ValidationError("Choose a future date within one year");
  const status = (
    {
      accept: "accepted",
      resolve: "resolved",
      dismiss: "dismissed",
      pause: "paused",
      snooze: "snoozed",
      resume: "open",
    } as const
  )[input.action];
  const [changed] = rowsOf(
    await db.execute(sql`update proactive_initiatives p set status=${status},acted_at=${now},until_at=${until},
     snoozed_at=case when ${status}='snoozed' then ${now} else snoozed_at end
     where p.org_id=${orgId} and p.user_id=${userId} and p.id=${input.id} and ${ACTIVE}
       and (p.expires_at is null or p.expires_at>${now}) and ${visible} returning p.id`),
  );
  if (!changed) throw new NotFoundError("No such follow-up");
  return getProactivity(db, userId, orgId);
}

// Button feedback is recorded only after the actual operation succeeded, never merely because a click arrived.
export async function initiativeFeedback(
  db: Executor,
  orgId: string,
  userId: string,
  artifactId: string,
  accepted: boolean,
) {
  await db.execute(sql`update proactive_initiatives p set status=${accepted ? "accepted" : "dismissed"},acted_at=now(),until_at=null
    where p.org_id=${orgId} and p.user_id=${userId} and ${ACTIVE}
    and exists(select 1 from messages m where m.org_id=p.org_id and m.channel_id=p.channel_id and m.id=p.message_id
      and m.meta->'artifacts' @> ${JSON.stringify([{ id: artifactId }])}::jsonb)`);
}

// A requested reminder points back to the original conversation, so it cannot replay a proposal or start another agent.
export async function remindInitiatives(deps: { db: Database; pubsub?: PubSub }, now = new Date()) {
  const due = rowsOf<{ id: string; org_id: string; user_id: string }>(
    await deps.db.execute(sql`
    select id,org_id,user_id from proactive_initiatives where status='snoozed' and until_at<=${now} order by until_at limit 100`),
  );
  let sent = 0;
  for (const item of due) {
    const { org_id: orgId, user_id: userId } = item;
    const delivered = await deps.db.transaction(async (tx) => {
      const [row] = rowsOf<{
        channel_id: string;
        message_id: string | null;
        agent_id: string;
        source_ref: SourceRef | null;
        body: string;
        valid: boolean;
        topic: ProactiveTopic;
        source: ProactiveSource | null;
      }>(
        await tx.execute(sql`update proactive_initiatives p set status='open',until_at=null
         where p.id=${item.id} and p.org_id=${orgId} and status='snoozed' and until_at<=${now}
         returning p.*,(${visible} and (p.expires_at is null or p.expires_at>${now})) as valid`),
      );
      if (!row?.valid) return false;
      const member = await getMembership(tx, userId, orgId);
      if (!member || workRefusal(member.standing)) return false;
      const { prefs } = await proactiveSettings(tx, orgId, userId);
      if (!prefs.enabled || prefs.topics[row.topic] === "off" || (row.source && !prefs.sources.includes(row.source)))
        return false;
      if (
        row.source_ref &&
        !(
          await currentSources(tx, orgId, userId, [{ id: item.id, agentId: row.agent_id, sourceRef: row.source_ref }])
        ).has(item.id)
      )
        return false;
      const said = await notify(
        { ...deps, db: tx },
        {
          orgId,
          userIds: [userId],
          kind: "dm",
          groupKey: `initiative:${item.id}:${now.getTime()}`,
          actor: { type: "agent", id: row.agent_id },
          source: { channelId: row.channel_id, ...(row.message_id ? { messageId: row.message_id } : {}) },
          latest: { text: notificationSnippet(row.body) },
        },
      );
      return said.length > 0;
    });
    if (delivered) sent++;
  }
  return sent;
}
