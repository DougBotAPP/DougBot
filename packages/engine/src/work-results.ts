import { type Database, eq, rowsOf, schema, sql } from "@dougbot/db";
import { nanoUsdToUsd } from "@dougbot/providers";
import type { ReturnRates, WorkResults } from "@dougbot/ui/app-api";
import { z } from "zod";
import { recordAudit } from "./audit";
import { actingFor } from "./audit-chain";
import { ForbiddenError, ValidationError } from "./errors";
import { can, requirePermission } from "./organizations";
import { channelReaderSql, taskSeenSql } from "./task-access";
import { monthStartUtc } from "./usage";
import { WEB_USAGE_PROVIDER } from "./web-tools";

const {
  organizationSettings,
  agents,
  agentRuns,
  agentRunSteps,
  approvals,
  agentQuestions,
  secretRequests,
  issues,
  issueActivity,
  usageRecords,
  connectionRequests,
} = schema;

const minutes = z.number().min(0).max(43_200);
export const returnRatesSchema = z.strictObject({
  hourly: z.number().positive().max(1_000_000),
  manual: minutes.positive(),
  review: minutes,
  rework: minutes,
  exchange: z.number().positive().max(10_000),
  fixed: z.number().min(0).max(100_000_000),
  restart: minutes,
});

export async function setReturnRates(db: Database, userId: string, orgId: string, input: ReturnRates) {
  const who = await requirePermission(db, userId, orgId, "view_usage");
  if (!can(who, "configure")) throw new ForbiddenError();
  const result = returnRatesSchema.safeParse(input);
  if (!result.success) throw new ValidationError("Invalid cost assumptions");
  const returnRates = result.data;
  await db.transaction(async (tx) => {
    await tx
      .insert(organizationSettings)
      .values({ orgId, returnRates })
      .onConflictDoUpdate({
        target: organizationSettings.orgId,
        set: { returnRates, updatedAt: new Date() },
      });
    await recordAudit(tx, {
      orgId,
      ...actingFor(userId),
      action: "usage.return_rates",
      target: { type: "organization", id: orgId },
    });
  });
  return returnRates;
}

// One credit per task still done. A human close after agent work is assisted, never autonomous.
// No inference from elapsed time, message counts or agent runs that didn't close a task.
async function productivity(db: Database, orgId: string, from: string, to: string): Promise<WorkResults["agents"]> {
  const rows = rowsOf<{ id: string | null; name: string | null; tasks: number; autonomous: number; cost: string }>(
    await db.execute(sql`
      with closed as materialized (
        select distinct on (h.issue_id) h.issue_id, h.author_type, h.author_id, h.created_at
        from ${issueActivity} h
        join ${issues} i on i.org_id=h.org_id and i.id=h.issue_id and i.status='done'
        where h.org_id=${orgId}::uuid and h.event='status_changed' and h.data->>'to'='done'
          and h.created_at >= ${from}::timestamptz and h.created_at < ${to}::timestamptz
        order by h.issue_id, h.created_at desc, h.id desc
      ), closed_runs as materialized (
        select c.issue_id, c.author_type, c.created_at as closed_at,
          r.id as run_id, r.agent_id, r.status, r.created_at, r.finished_at
        from closed c
        join ${agentRuns} r on r.org_id=${orgId}::uuid and r.issue_id=c.issue_id and r.created_at<=c.created_at
      ), agent_closed_runs as (
        select distinct run_id from closed_runs where author_type='agent'
      ), asked_runs as (
        select p.run_id from ${approvals} p where p.org_id=${orgId}::uuid and p.rule_id is null
          and p.run_id in (select run_id from agent_closed_runs)
        union
        select q.run_id from ${agentQuestions} q where q.org_id=${orgId}::uuid
          and q.run_id in (select run_id from agent_closed_runs)
        union
        select s.run_id from ${secretRequests} s where s.org_id=${orgId}::uuid
          and s.run_id in (select run_id from agent_closed_runs)
        union
        select k.run_id from ${connectionRequests} k where k.org_id=${orgId}::uuid
          and k.run_id in (select run_id from agent_closed_runs)
      ), work as (
        select cr.issue_id,
          (array_agg(cr.agent_id::text order by cr.finished_at desc, cr.run_id desc)
            filter (where cr.status='done' and cr.finished_at <= cr.closed_at))[1] as last_agent,
          min(cr.created_at) as first_run,
          bool_or(ar.run_id is not null) as asked
        from closed_runs cr
        left join asked_runs ar on ar.run_id = cr.run_id
        group by cr.issue_id
      ), credits as (
        select c.issue_id, case when c.author_type='agent' then c.author_id else work.last_agent end as agent,
          c.author_type='agent' and work.first_run is not null and not coalesce(work.asked, false) and not exists (
            select 1 from ${issueActivity} h where h.issue_id=c.issue_id and h.org_id=${orgId}::uuid
              and h.author_type='person' and h.created_at between work.first_run and c.created_at
          ) as autonomous
        from closed c
        left join work on work.issue_id = c.issue_id
      ), totals as (
        select a.id, count(*)::int as tasks, count(*) filter(where c.autonomous)::int as autonomous
        from credits c join ${agents} a on a.org_id=${orgId}::uuid and a.id::text=c.agent group by a.id
      ), spend as (
        select u.agent_id, sum(u.cost_nano_usd) as cost
        from ${usageRecords} u where u.org_id=${orgId}::uuid and u.created_at>=${from}::timestamptz
          and u.created_at<${to}::timestamptz and u.billed_to in ('org','wallet','house')
          and u.provider<>${WEB_USAGE_PROVIDER} group by u.agent_id having sum(u.cost_nano_usd)>0
      )
      select a.id, a.name, coalesce(t.tasks,0) as tasks, coalesce(t.autonomous,0) as autonomous,
        coalesce(sum(s.cost),0)::text as cost
      from totals t full join spend s on t.id=s.agent_id
      left join ${agents} a on a.org_id=${orgId}::uuid and a.id=coalesce(t.id,s.agent_id)
      group by a.id, a.name, t.tasks, t.autonomous order by tasks desc, a.name, a.id`),
  );
  return rows.map(({ cost, ...row }) => ({ ...row, usd: nanoUsdToUsd(Number(cost)) }));
}

type Event = WorkResults["continuity"]["events"][number];

// Only a recorded switch followed by completion is a recovery. Never return the step data,
// account labels, raw provider errors or a private chat's title. Read the actual model from usage.
async function continuity(
  db: Database,
  orgId: string,
  userId: string,
  from: string,
  to: string,
): Promise<WorkResults["continuity"]> {
  const user = sql`${userId}::text`;
  const events = rowsOf<{
    run_id: string;
    agent: string;
    at: Date | string;
    state: Event["state"];
    model: string | null;
    title: string | null;
    number: number | null;
    channel_id: string | null;
    message_id: string;
    seconds: number | null;
    total: number;
  }>(
    await db.execute(sql`
    with visible_runs as materialized (
      select r.id, r.agent_id, r.channel_id, r.issue_id, r.org_id, r.updated_at, r.finished_at,
        r.trigger_message_id, r.reply_message_id, r.status
      from ${agentRuns} r
      where r.org_id=${orgId}::uuid and r.created_at>=${from}::timestamptz and r.created_at<${to}::timestamptz
        and r.status<>'canceled'
        and ${channelReaderSql(sql`r.channel_id`, user)}
    ), switched as (
      select distinct on (s.run_id) s.run_id, s.created_at as at
      from ${agentRunSteps} s
      join visible_runs r on r.id = s.run_id
      where s.org_id=${orgId}::uuid and s.created_at>=${from}::timestamptz
        and s.kind='context'
        and (s.data ?| array['modelFailover','customFallback','accountMove','brainFallback','crossBrainFailover'])
      order by s.run_id, s.seq desc
    ), affected as (
      select r.id, r.agent_id, r.channel_id, r.issue_id, r.org_id, r.updated_at, r.finished_at, sw.at,
        r.trigger_message_id, r.reply_message_id,
        case r.status when 'done' then 'resumed' when 'failed' then 'failed'
          when 'waiting_approval' then 'approval' when 'waiting_input' then 'waiting' else 'running' end as state
      from visible_runs r
      left join switched sw on sw.run_id = r.id
      where sw.at is not null or r.status in ('waiting_input','waiting_approval','failed')
    ), ranked as (
      select *, row_number() over(partition by state order by updated_at desc,id desc) as position,
        count(*) over(partition by state)::int as total from affected
    )
    select e.id as run_id, a.name as agent, e.updated_at as at, e.state, e.total, e.channel_id,
      coalesce(case e.state
        when 'approval' then (select p.message_id from ${approvals} p where p.org_id=e.org_id and p.run_id=e.id
          and p.channel_id=e.channel_id and p.status='pending' and p.message_id is not null
          order by p.created_at desc, p.id desc limit 1)
        when 'waiting' then (select q.message_id from ${agentQuestions} q where q.org_id=e.org_id and q.run_id=e.id
          and q.channel_id=e.channel_id and q.status='open' and q.message_id is not null
          order by q.created_at desc, q.id desc limit 1)
        end, e.reply_message_id, e.trigger_message_id) as message_id,
      i.title, i.number, case when e.state='resumed' then
        greatest(0,extract(epoch from e.finished_at-e.at))::int end as seconds,
      case when e.at is not null then (select left(u.model,120) from ${usageRecords} u where u.org_id=e.org_id
        and u.run_id=e.id and u.kind='agent' and u.provider<>${WEB_USAGE_PROVIDER}
        and u.created_at>=e.at and not u.partial
        order by u.created_at desc, u.id desc limit 1) end as model
    from ranked e join ${agents} a on a.org_id=e.org_id and a.id=e.agent_id
    left join ${issues} i on i.org_id=e.org_id and i.id=e.issue_id and ${taskSeenSql("i", user)}
    where e.position<=20 order by e.updated_at desc,e.id desc`),
  );
  const totals = new Map(events.map((e) => [e.state, e.total]));
  return {
    resumed: totals.get("resumed") ?? 0,
    attention: (totals.get("approval") ?? 0) + (totals.get("failed") ?? 0),
    events: events.map((row) => ({
      runId: row.run_id,
      agent: row.agent,
      at: new Date(row.at).toISOString(),
      state: row.state,
      model: row.model,
      task: row.number !== null && row.title !== null ? { number: row.number, title: row.title } : null,
      channelId: row.channel_id,
      messageId: row.message_id,
      durationSeconds: row.seconds,
    })),
  };
}

export async function workResults(db: Database, userId: string, orgId: string, now = new Date()): Promise<WorkResults> {
  await requirePermission(db, userId, orgId, "view_usage");
  const from = monthStartUtc(now).toISOString();
  const to = now.toISOString();
  const [[settings], perAgent, recovery] = await Promise.all([
    db
      .select({ rates: organizationSettings.returnRates })
      .from(organizationSettings)
      .where(eq(organizationSettings.orgId, orgId)),
    productivity(db, orgId, from, to),
    continuity(db, orgId, userId, from, to),
  ]);
  const rates = returnRatesSchema.safeParse(settings?.rates);
  return { month: from.slice(0, 7), rates: rates.success ? rates.data : null, agents: perAgent, continuity: recovery };
}
