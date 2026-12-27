import type { PubSub } from "@dougbot/adapters";
import { type Database, type Executor, rowsOf, schema, sql } from "@dougbot/db";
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
import { publishUserEvent } from "./events";
import { isValidTimeZone } from "./management";
import { noticeOn, noticePrefsOf } from "./notice-prefs";
import { notificationCounts, notificationSnippet, notificationView } from "./notifications";
import { requirePermission } from "./organizations";
import { currentSources, type SourceRef } from "./proactive-source";
import { accountInUse, openOrg } from "./standing";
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
  interface ClaimedRow {
    id: string;
    org_id: string;
    user_id: string;
    channel_id: string;
    message_id: string | null;
    agent_id: string;
    source_ref: SourceRef | null;
    body: string;
    valid: boolean;
    topic: ProactiveTopic;
    source: ProactiveSource | null;
  }
  const delivered = await deps.db.transaction(async (tx) => {
    const claimed = rowsOf<ClaimedRow>(
      await tx.execute(sql`
        update proactive_initiatives p set status='open',until_at=null
        from (
          select id from proactive_initiatives
          where status='snoozed' and until_at<=${now}
          order by until_at limit 100
          for update skip locked
        ) due
        where p.id=due.id
        returning p.id,p.org_id,p.user_id,p.channel_id,p.message_id,p.agent_id,p.source_ref,p.body,p.topic,p.source,
          (${visible} and (p.expires_at is null or p.expires_at>${now})) as valid`),
    );
    const valid = claimed.filter((r) => r.valid);
    if (valid.length === 0) return [];

    const groups = new Map<string, { orgId: string; userId: string; rows: ClaimedRow[] }>();
    for (const row of valid) {
      const key = `${row.org_id}:${row.user_id}`;
      const group = groups.get(key);
      if (group) group.rows.push(row);
      else groups.set(key, { orgId: row.org_id, userId: row.user_id, rows: [row] });
    }

    const pairTuples = sql.join(
      [...groups.values()].map((g) => sql`(${g.orgId}::uuid, ${g.userId}::text)`),
      sql`,`,
    );
    const memberRows = rowsOf<{
      org_id: string;
      user_id: string;
      prefs: ProactivityPrefs | null;
      notice_prefs: unknown;
      has_device: boolean;
    }>(
      await tx.execute(sql`
        select m.org_id, m.user_id, m.team_week->'proactivity' as prefs, m.notice_prefs,
          exists(select 1 from push_devices d where d.user_id=m.user_id) as has_device
        from organization_members m
        join organizations on organizations.id=m.org_id
        join users on users.id=m.user_id
        where (m.org_id, m.user_id) in (${pairTuples})
          and ${openOrg} and ${accountInUse}`),
    );
    const memberByKey = new Map(memberRows.map((m) => [`${m.org_id}:${m.user_id}`, m]));

    const toNotify: {
      row: ClaimedRow;
      groupKey: string;
      noticePrefs: ReturnType<typeof noticePrefsOf>;
      hasDevice: boolean;
    }[] = [];
    for (const [key, group] of groups) {
      const m = memberByKey.get(key);
      if (!m) continue;
      const prefs: ProactivityPrefs = {
        ...DEFAULT_PROACTIVITY,
        ...m.prefs,
        topics: { ...DEFAULT_PROACTIVITY.topics, ...m.prefs?.topics },
      };
      if (!prefs.enabled) continue;
      const eligible = group.rows.filter(
        (row) => prefs.topics[row.topic] !== "off" && (!row.source || prefs.sources.includes(row.source)),
      );
      if (eligible.length === 0) continue;
      const withRef = eligible.filter((r) => r.source_ref !== null);
      const liveIds = withRef.length
        ? await currentSources(
            tx,
            group.orgId,
            group.userId,
            withRef.map((r) => ({ id: r.id, agentId: r.agent_id, sourceRef: r.source_ref })),
          )
        : null;
      const noticePrefs = noticePrefsOf(m.notice_prefs);
      for (const row of eligible) {
        if (row.source_ref && !liveIds?.has(row.id)) continue;
        toNotify.push({
          row,
          groupKey: `initiative:${row.id}:${now.getTime()}`,
          noticePrefs,
          hasDevice: m.has_device,
        });
      }
    }
    if (toNotify.length === 0) return [];

    const stamped = new Date();
    const values = toNotify.map((item) => {
      const text = notificationSnippet(item.row.body);
      const source = {
        channelId: item.row.channel_id,
        ...(item.row.message_id ? { messageId: item.row.message_id } : {}),
      };
      const latest = text ? { text } : {};
      const actors = [{ type: "agent" as const, id: item.row.agent_id }];
      return sql`(${Bun.randomUUIDv7()}::uuid, ${item.row.org_id}::uuid, ${item.row.user_id}::text, 'dm'::text, false::boolean, ${item.groupKey}::text, ${JSON.stringify(actors)}::jsonb, 1::int, ${JSON.stringify(source)}::jsonb, ${JSON.stringify(latest)}::jsonb, ${stamped}::timestamptz, ${stamped}::timestamptz)`;
    });
    const inserted = rowsOf<typeof schema.notifications.$inferSelect>(
      await tx.execute(sql`
        with wanted(id, org_id, user_id, kind, waiting, group_key, actors, count, source, latest, created_at, updated_at) as (
          values ${sql.join(values, sql`,`)}
        )
        insert into notifications (id, org_id, user_id, kind, waiting, group_key, actors, count, source, latest, created_at, updated_at)
        select w.* from wanted w
        where not exists (
          select 1 from notifications e
          where e.org_id=w.org_id and e.user_id=w.user_id and e.group_key=w.group_key
        )
        on conflict do nothing
        returning id, org_id as "orgId", user_id as "userId", kind, waiting, group_key as "groupKey",
          actors, count, source, latest, read_at as "readAt", done_at as "doneAt",
          done_by_user as "doneByUser", snoozed_until as "snoozedUntil",
          created_at as "createdAt", updated_at as "updatedAt"`),
    );
    if (inserted.length === 0) return [];

    const metaByGroup = new Map(
      toNotify.map((item) => [`${item.row.org_id}:${item.row.user_id}:${item.groupKey}`, item]),
    );
    const pushRows: {
      orgId: string;
      kind: string;
      payload: { notificationId: string };
      dedupeKey: string;
      nextAttemptAt: Date;
      maxAttempts: number;
    }[] = [];
    const results: { row: typeof schema.notifications.$inferSelect; prefs: ReturnType<typeof noticePrefsOf> }[] = [];
    const hasAnyDevice = toNotify.some((item) => item.hasDevice);
    const pushWorthy = hasAnyDevice ? (await import("./push")).pushWorthy : null;
    for (const raw of inserted) {
      const row = {
        ...raw,
        createdAt: new Date(raw.createdAt),
        updatedAt: new Date(raw.updatedAt),
        readAt: raw.readAt ? new Date(raw.readAt) : null,
        doneAt: raw.doneAt ? new Date(raw.doneAt) : null,
        snoozedUntil: raw.snoozedUntil ? new Date(raw.snoozedUntil) : null,
      };
      const meta = metaByGroup.get(`${row.orgId}:${row.userId}:${row.groupKey}`);
      const noticePrefs = meta?.noticePrefs ?? {};
      results.push({ row, prefs: noticePrefs });
      if (meta?.hasDevice && pushWorthy?.(row, stamped, noticePrefs)) {
        pushRows.push({
          orgId: row.orgId,
          kind: "push.send",
          payload: { notificationId: row.id },
          dedupeKey: `push.send:${row.id}`,
          nextAttemptAt: stamped,
          maxAttempts: 4,
        });
      }
    }
    if (pushRows.length > 0) {
      await tx.insert(schema.outbox).values(pushRows).onConflictDoNothing();
    }
    return results;
  });

  if (deps.pubsub && delivered.length > 0) {
    const countTargets = new Map<string, { orgId: string; userId: string }>();
    for (const { row, prefs } of delivered) {
      countTargets.set(`${row.orgId}:${row.userId}`, { orgId: row.orgId, userId: row.userId });
      const snoozed = row.snoozedUntil && row.snoozedUntil.getTime() > Date.now();
      if (!snoozed) {
        await publishUserEvent(deps.pubsub, row.orgId, row.userId, {
          type: "notification.upserted",
          notification: notificationView(row),
          alert: noticeOn(prefs, row.kind as "dm", row.waiting),
        });
      }
    }
    for (const { orgId, userId } of countTargets.values()) {
      const c = await notificationCounts(deps, userId, orgId).catch(() => null);
      if (c) {
        await publishUserEvent(deps.pubsub, orgId, userId, {
          type: "notification.counts",
          unread: c.unread,
          waiting: c.waiting,
        });
      }
    }
  }
  return delivered.length;
}
