import { type Database, type Executor, rowsOf, sql } from "@dougbot/db";
import type * as AppApi from "@dougbot/ui/app-api";

/**
 * An agent put on a card of the portal (docs/adr/doug-0104-portal-agent-queue.md): where its work on the card's task
 * stands. `working`: a run of it is on the task now. `queued`: the task waits its turn, either parked behind the
 * agent's other work (`agents.task_limit`) or with its run in line for the agent's computer; `place` is its turn
 * among the agent's posts waiting so, the earliest production day first (1: next).
 */
export type PortalAgentWork = AppApi.PortalAgentWork;

/** The outbox job of a parked wake, the same as dispatch's `INBOX_JOB` (kept here so neither module imports the other). */
const PARKED_JOB = "agent_inbox.deliver";

/** One assignment and one start per open card. A person's lead assignment never selects an agent. */
const starts = (orgId: string) => sql`
  lead as (
    select distinct on (i.id) i.id as issue_id, i.due_date, ia.assignee_type, ia.assignee_id as agent_id
    from issues i join issue_assignees ia on ia.issue_id = i.id and ia.org_id = i.org_id
    where i.org_id = ${orgId}::uuid and i.source->>'type' = 'portal' and i.status not in ('done', 'canceled')
    order by i.id, ia.position, ia.created_at, ia.id
  ), asked as (
    select distinct on (a.issue_id) a.issue_id, l.agent_id, l.due_date, a.data->>'channelId' as channel_id,
      coalesce(a.data->>'threadId', a.data->>'messageId') as root_id, a.data->>'messageId' as message_id,
      a.created_at as asked_at
    from issue_activity a join lead l on l.issue_id = a.issue_id and l.agent_id = a.data->>'agentId'
    where a.org_id = ${orgId}::uuid and l.assignee_type = 'agent' and a.event = 'agent_asked'
    order by a.issue_id, a.created_at desc, a.id desc
  )`;

/** Rank the queued tasks at database precision. Active runs and parked wakes can each repeat for a task. */
export async function portalAgentWork(
  db: Executor,
  orgId: string,
  issueId?: string,
): Promise<Map<string, PortalAgentWork>> {
  const rows = rowsOf<{ issue_id: string; agent_id: string; working: boolean; place: number | null }>(
    await db.execute(sql`
      with ${starts(orgId)}, active as materialized (
        select agent_id::text as agent_id, channel_id::text as channel_id, thread_root_id::text as root_id,
          coalesce(transcript->'waitingForBrain'->>'code', '') <> 'busy' as working
        from agent_runs where org_id = ${orgId}::uuid and status in ('queued', 'running')
      ), present as (
        select a.*, coalesce((agent_id, channel_id, root_id) in (
          select agent_id, channel_id, root_id from active where working
        ), false) as working
        from asked a
        where (agent_id, channel_id, root_id) in (select agent_id, channel_id, root_id from active)
          or (agent_id, message_id) in (
            select payload->>'agentId', payload->>'messageId' from outbox
            where org_id = ${orgId}::uuid and kind = ${PARKED_JOB} and status in ('pending', 'processing')
          )
      ), ranked as (
        select issue_id, agent_id, working, case when not working then
          row_number() over (partition by agent_id, working order by due_date nulls last, asked_at, issue_id)::int
        end as place from present
      )
      select * from ranked ${issueId === undefined ? sql`` : sql`where issue_id::text = ${issueId}`}`),
  );
  return new Map(
    rows.map((r) => [r.issue_id, { agentId: r.agent_id, state: r.working ? "working" : "queued", place: r.place }]),
  );
}

/** One task's standing (see `portalAgentWork`), or null when no agent is on it or waiting for it. */
export async function portalTaskWork(db: Executor, orgId: string, issueId: string) {
  return (await portalAgentWork(db, orgId, issueId)).get(issueId) ?? null;
}

/**
 * A parked wake for a portal task waits while the same agent has another portal task parked whose production day is
 * earlier (or the same day, asked first): the queue goes by production day, not by whichever wake looks first. False
 * for anything that isn't a portal task's start.
 */
export async function portalTaskWaitsBehind(
  db: Executor | Database,
  orgId: string,
  agentId: string,
  messageId: string,
): Promise<boolean> {
  const [row] = rowsOf<{ ahead: boolean }>(
    await db.execute(sql`
      -- Filter by message before looking up the lead. An unrelated wake never scans its agent's queue.
      with starts as not materialized (
        select a.issue_id, a.created_at, a.data->>'messageId' as message_id,
          (select ia.assignee_type = 'agent' and ia.assignee_id = ${agentId}
            from issue_assignees ia where ia.issue_id = a.issue_id and ia.org_id = a.org_id
            order by ia.position, ia.created_at, ia.id limit 1)
          and a.id = (select b.id from issue_activity b
            where b.issue_id = a.issue_id and b.org_id = a.org_id and b.event = 'agent_asked'
              and b.data->>'agentId' = ${agentId} order by b.created_at desc, b.id desc limit 1) as is_current
        from issue_activity a
        where a.org_id = ${orgId}::uuid and a.event = 'agent_asked' and a.data->>'agentId' = ${agentId}
      ), mine as materialized (
        select i.due_date, a.created_at, a.issue_id
        from (select * from starts where message_id = ${messageId} and is_current
          order by created_at desc, issue_id limit 1) a
        join issues i on i.id = a.issue_id
        where i.org_id = ${orgId}::uuid and i.source->>'type' = 'portal' and i.status not in ('done', 'canceled')
      )
      select exists (
        select 1 from starts p join issues i on i.id = p.issue_id
        where i.org_id = ${orgId}::uuid and i.source->>'type' = 'portal' and i.status not in ('done', 'canceled')
          and p.message_id <> ${messageId}
          and (i.due_date is null, coalesce(i.due_date, 'infinity'::date), p.created_at, p.issue_id)
            < (mine.due_date is null, coalesce(mine.due_date, 'infinity'::date), mine.created_at, mine.issue_id)
          and case when p.message_id in (
            select payload->>'messageId' from outbox
            where org_id = ${orgId}::uuid and kind = ${PARKED_JOB} and status = 'pending'
              and payload->>'agentId' = ${agentId}
          ) then p.is_current else false end
      ) as ahead from mine`),
  );
  return Boolean(row?.ahead);
}

type Locale = "pt-BR" | "en";

const WORDS: Record<
  Locale,
  { working: (task: string) => string; queued: (task: string, place: number | null) => string }
> = {
  "pt-BR": {
    working: (task) => `Oi! Recebi a tarefa ${task} e já estou produzindo. Te aviso aqui quando ficar pronta.`,
    queued: (task, place) =>
      `Oi! Recebi a tarefa ${task}. Ela entrou na minha fila${place ? ` (${place}ª)` : ""}: começo assim que terminar o que estou fazendo, pela ordem das datas de produção.`,
  },
  en: {
    working: (task) => `Hi! I got task ${task} and I'm already on it. I'll tell you here when it's ready.`,
    queued: (task, place) =>
      `Hi! I got task ${task}. It's in my queue${place ? ` (#${place})` : ""}: I'll start as soon as I finish what I'm on, in order of production day.`,
  },
};

/** What the agent says to the person who put it on the card, in their language. */
export function receivedLine(
  locale: string | null | undefined,
  task: { number: number; title: string },
  work: PortalAgentWork | null,
) {
  const words = WORDS[locale?.toLowerCase().startsWith("pt") ? "pt-BR" : "en"];
  const name = `#${task.number} "${task.title.slice(0, 120)}"`;
  return work?.state === "queued" ? words.queued(name, work.place) : words.working(name);
}
