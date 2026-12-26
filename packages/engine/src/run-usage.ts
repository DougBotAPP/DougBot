import { and, type Database, eq, inArray, rowsOf, schema, sql } from "@dougbot/db";
import { csvCell } from "./agent-audit";
import { managesAgentSql } from "./audience";
import { seesRunSql } from "./computer-queue";
import { NotFoundError, ValidationError } from "./errors";
import { can, getMembership } from "./organizations";
import { channelReaderSql, taskSeenSql } from "./task-access";
import { canViewCost } from "./usage";
import { EMPTY_USAGE, type UsageSummary, usageForRuns } from "./usage-summary";
import { WEB_USAGE_PROVIDER } from "./web-tools";

const { agentConsultations, agentRuns, agentRunSteps, agents, channels, issues, usageRecords } = schema;

/**
 * Usage run by run (docs/adr/0063-usage-views.md, addendum 2026-12-11): every agent run of a period with what its model
 * calls used, the four kinds of token apart (fresh input, output, prompt cache read, prompt cache written), the task it
 * worked on and how many tools it called; and one run's steps, each model call's tokens and the tools it called. The
 * month's views answer "how much"; these answer "what cost it", one piece of work at a time.
 *
 * Who sees what: a run whose place the reader reads (`channelReaderSql`), or work no person is in that they own or
 * manage (`seesRunSql`), shows whole. A reader who may see the workspace's usage (`view_usage`) also gets every other
 * run, so the totals add up, with no conversation, task or title: only the agent, the time and the numbers. Money as
 * everywhere else: only `view_usage`, a plan's tokens at list price.
 */

/** The most runs one read returns; the export's limit too. */
export const RUN_USAGE_MAX = 5000;
/** The default page of the app's list. */
export const RUN_USAGE_DEFAULT = 500;
/** One run's model calls and tools listed at most. */
export const RUN_STEPS_MAX = 2000;

/** Maximum consultation/handoff hops traversed when resolving a run's originating task. */
export const CONSULTATION_CHAIN_MAX = 10;

export interface RunHandoffInfo {
  fromRunId: string;
  fromAgentId: string;
  fromAgentName: string;
  kind: "question" | "note";
}

export interface RunUsageRow {
  runId: string;
  agentId: string;
  agentName: string;
  agentHandle: string;
  status: string;
  background: boolean;
  createdAt: string;
  finishedAt: string | null;
  /** Null: the reader may not see where it ran (only its numbers). */
  place: { channelId: string; kind: string; name: string | null } | null;
  /** The task it worked on, directly or via an agent-to-agent handoff chain, when the reader sees it. */
  task: { id: string; number: number; title: string } | null;
  /** Present when this run was spawned by an agent-to-agent consultation/handoff and the reader sees it or its task. */
  handoff: RunHandoffInfo | null;
  /** The reader may see only its numbers. */
  hidden: boolean;
  toolCalls: number;
  usage: UsageSummary;
}

export interface RunUsageList {
  from: string;
  to: string;
  /** More runs than `limit` matched: the newest are listed. */
  truncated: boolean;
  /** Amounts are shown (the reader holds `view_usage`). */
  money: boolean;
  runs: RunUsageRow[];
}

export interface RunUsageFilter {
  from: Date;
  to: Date;
  agentId?: string | null;
  /** One run alone (the dates are then ignored). */
  runId?: string;
  limit?: number;
}

const iso = (v: string | Date | null) => (v === null ? null : new Date(v).toISOString());
const truthy = (v: unknown) => v === true || v === "t";

/** The columns of a run `r` on channel `c` and agent `a`, as `seesRunSql` reads them. */
const RUN_COLUMNS = {
  channelId: sql`c.id`,
  kind: sql`c.kind`,
  dmKey: sql`c.dm_key`,
  background: sql`r.background`,
  ownerUserId: sql`a.owner_user_id`,
};

/** Whether the reader sees run `r` whole: where it ran, or work nobody is in that they own or manage. */
const seesWholeSql = (userId: string, orgId: string) =>
  sql`(${channelReaderSql(sql`c.id`, sql`${userId}::text`)} or ${seesRunSql(
    RUN_COLUMNS,
    userId,
    orgId,
    managesAgentSql("a", sql`${userId}::text`),
  )})`;

/**
 * Whether `userId` may read usage run by run at all: any member; `all` when they may see the workspace's usage.
 */
async function readerOf(db: Database, userId: string, orgId: string) {
  const membership = await getMembership(db, userId, orgId);
  if (!membership) throw new NotFoundError("Organization not found");
  return { all: can(membership, "view_usage"), money: await canViewCost(db, userId, orgId) };
}

/** The runs of a period, newest first, each with its usage; only runs with at least one model call. */
export async function runsUsage(
  db: Database,
  userId: string,
  orgId: string,
  filter: RunUsageFilter,
): Promise<RunUsageList> {
  // One run is found by its id whatever the period; a list's period must run forward.
  if (!filter.runId && !(filter.from < filter.to)) {
    throw new ValidationError("The period must start before it ends", "usage.period_backwards");
  }
  const reader = await readerOf(db, userId, orgId);
  const limit = Math.max(1, Math.min(RUN_USAGE_MAX, filter.limit ?? RUN_USAGE_DEFAULT));
  type Row = {
    id: string;
    agent_id: string;
    agent_name: string;
    agent_handle: string;
    status: string;
    background: boolean | string;
    created_at: string | Date;
    finished_at: string | Date | null;
    channel_id: string;
    channel_kind: string;
    channel_name: string | null;
    sees: boolean | string;
    task_id: string | null;
    task_number: number | null;
    task_title: string | null;
    task_seen: boolean | string | null;
    handoff_from_run_id: string | null;
    handoff_from_agent_id: string | null;
    handoff_from_agent_name: string | null;
    handoff_kind: "question" | "note" | null;
  };
  const seen = seesWholeSql(userId, orgId);
  const rows = rowsOf<Row>(
    await db.execute(sql`with recursive
      direct_runs as (
        select r.id, r.org_id, r.issue_id, r.channel_id, r.thread_root_id, r.trigger_message_id
        from ${agentRuns} r
        where r.org_id = ${orgId}::uuid
          ${
            filter.runId
              ? sql`and r.id = ${filter.runId}::uuid`
              : sql`and r.created_at >= ${filter.from.toISOString()}::timestamptz and r.created_at < ${filter.to.toISOString()}::timestamptz`
          }
          ${filter.agentId ? sql`and r.agent_id = ${filter.agentId}::uuid` : sql``}
          and exists (select 1 from ${usageRecords} u where u.run_id = r.id and u.org_id = r.org_id and u.kind = 'agent'
            and u.provider <> ${WEB_USAGE_PROVIDER})
          ${
            reader.all
              ? sql`and exists (select 1 from ${channels} c where c.id = r.channel_id)
                order by r.created_at desc, r.id desc
                limit ${limit + 1}`
              : sql``
          }
      ),
      run_chain as (
        select
          d.id as leaf_run_id,
          d.id as cur_run_id,
          d.issue_id,
          d.channel_id,
          d.thread_root_id,
          d.trigger_message_id,
          0 as depth,
          array[d.id] as visited
        from direct_runs d
        union all
        select
          rc.leaf_run_id,
          parent.id as cur_run_id,
          parent.issue_id,
          parent.channel_id,
          parent.thread_root_id,
          parent.trigger_message_id,
          rc.depth + 1 as depth,
          rc.visited || parent.id
        from run_chain rc
        join ${agentConsultations} ac
          on ac.org_id = ${orgId}::uuid
          and (ac.target_run_id = rc.cur_run_id or (ac.target_run_id is null and ac.message_id = rc.trigger_message_id))
        join ${agentRuns} parent
          on parent.id = ac.asker_run_id
          and parent.org_id = ${orgId}::uuid
        where rc.depth < ${CONSULTATION_CHAIN_MAX}
          and not (parent.id = any(rc.visited))
      ),
      run_task as (
        select distinct on (rc.leaf_run_id)
          rc.leaf_run_id as run_id,
          ti.id as task_id
        from run_chain rc
        join ${issues} ti
          on ti.org_id = ${orgId}::uuid
          and (
            ti.id = rc.issue_id
            or (ti.conversation_channel_id = rc.channel_id and ti.conversation_root_id = rc.thread_root_id)
            or (ti.thread_channel_id = rc.channel_id and ti.thread_root_id = rc.thread_root_id)
          )
        order by rc.leaf_run_id, rc.depth asc, (ti.id = rc.issue_id) desc nulls last
      ),
      run_handoff as (
        select distinct on (d.id)
          d.id as run_id,
          ac.asker_run_id as from_run_id,
          ac.asker_agent_id as from_agent_id,
          asker.name as from_agent_name,
          ac.kind::text as kind
        from direct_runs d
        join ${agentConsultations} ac
          on ac.org_id = ${orgId}::uuid
          and (ac.target_run_id = d.id or (ac.target_run_id is null and ac.message_id = d.trigger_message_id))
        join ${agents} asker
          on asker.id = ac.asker_agent_id and asker.org_id = ${orgId}::uuid
        order by d.id, ac.created_at asc
      )
      select r.id, r.agent_id, a.name as agent_name, a.handle as agent_handle, r.status::text as status,
        r.background, r.created_at, r.finished_at, c.id as channel_id, c.kind::text as channel_kind, c.name as channel_name,
        ${seen} as sees, t.id as task_id, t.number as task_number, t.title as task_title,
        (t.id is not null and ${taskSeenSql("t", sql`${userId}::text`)}) as task_seen,
        rh.from_run_id as handoff_from_run_id,
        rh.from_agent_id as handoff_from_agent_id,
        rh.from_agent_name as handoff_from_agent_name,
        rh.kind as handoff_kind
      from direct_runs d
      join ${agentRuns} r on r.id = d.id
      join ${agents} a on a.id = r.agent_id and a.org_id = r.org_id
      join ${channels} c on c.id = r.channel_id
      left join run_task rt on rt.run_id = r.id
      left join ${issues} t on t.id = rt.task_id
      left join run_handoff rh on rh.run_id = r.id
      where true
        ${reader.all ? sql`` : sql`and (${seen} or (t.id is not null and ${taskSeenSql("t", sql`${userId}::text`)}))`}
      order by r.created_at desc, r.id desc
      limit ${limit + 1}`),
  );
  const truncated = rows.length > limit;
  const kept = rows.slice(0, limit);
  const keptIds = kept.map((r) => r.id);
  const [usage, toolCallRows] = await Promise.all([
    usageForRuns(db, orgId, keptIds, reader.money),
    keptIds.length > 0
      ? db
          .select({ runId: agentRunSteps.runId, count: sql<number>`count(*)::int` })
          .from(agentRunSteps)
          .where(
            and(
              eq(agentRunSteps.orgId, orgId),
              eq(agentRunSteps.kind, "tool_call"),
              inArray(agentRunSteps.runId, keptIds),
            ),
          )
          .groupBy(agentRunSteps.runId)
      : [],
  ]);
  const toolCallsByRun = new Map(toolCallRows.map((r) => [r.runId, Number(r.count) || 0]));
  const runs = kept.map((r): RunUsageRow => {
    const sees = truthy(r.sees);
    const taskSeen = truthy(r.task_seen);
    const hidden = !sees && !taskSeen;
    return {
      runId: r.id,
      agentId: r.agent_id,
      agentName: r.agent_name,
      agentHandle: r.agent_handle,
      status: r.status,
      background: truthy(r.background),
      createdAt: iso(r.created_at) as string,
      finishedAt: iso(r.finished_at),
      place: sees
        ? { channelId: r.channel_id, kind: r.channel_kind, name: r.channel_kind === "dm" ? null : r.channel_name }
        : null,
      task:
        taskSeen && r.task_id && r.task_number !== null
          ? { id: r.task_id, number: Number(r.task_number), title: r.task_title ?? "" }
          : null,
      handoff:
        !hidden && r.handoff_from_run_id && r.handoff_from_agent_id && r.handoff_from_agent_name && r.handoff_kind
          ? {
              fromRunId: r.handoff_from_run_id,
              fromAgentId: r.handoff_from_agent_id,
              fromAgentName: r.handoff_from_agent_name,
              kind: r.handoff_kind,
            }
          : null,
      hidden,
      toolCalls: toolCallsByRun.get(r.id) ?? 0,
      usage: usage.get(r.id) ?? EMPTY_USAGE,
    };
  });
  return { from: filter.from.toISOString(), to: filter.to.toISOString(), truncated, money: reader.money, runs };
}

const CALL_ROUTES = ["limit", "ceiling", "near", "extra", "provider", "reserve", "restart", "afterWait"] as const;

/** One model call of a run: a turn, its model and its tokens. */
export interface RunModelCall {
  at: string;
  turn: number | null;
  model: string | null;
  provider?: string;
  account?: { label: string; plan: string | null; workspace: string | null };
  resumed?: boolean;
  route?: (typeof CALL_ROUTES)[number];
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** One tool of a run, all its calls together. */
export interface RunToolUse {
  name: string;
  calls: number;
  errors: number;
  /** Pictures its results put before the model. */
  images: number;
  /** Characters its results put before the model, together. */
  resultChars: number;
}

export interface RunUsageDetail {
  run: RunUsageRow;
  calls: RunModelCall[];
  tools: RunToolUse[];
}

const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0);

/** One run's model calls, each with its tokens, and the tools it called (how often, with what came back). */
export async function runUsageDetail(
  db: Database,
  userId: string,
  orgId: string,
  runId: string,
): Promise<RunUsageDetail> {
  const now = new Date();
  const list = await runsUsage(db, userId, orgId, { from: now, to: now, runId, limit: 1 });
  const run = list.runs[0];
  if (!run) throw new NotFoundError("Run not found");
  type ModelCallRow = {
    created_at: string | Date;
    turn: number | string | null;
    model: string | null;
    data_provider: string | null;
    route: string | null;
    resumed: boolean | string | null;
    input_tokens: string | null;
    output_tokens: string | null;
    cache_read_tokens: string | null;
    cache_write_tokens: string | null;
    account_label: string | null;
    plan: string | null;
    workspace: string | null;
    provider: string | null;
  };
  type ToolRow = {
    name: string;
    calls: number | string;
    errors: number | string;
    images: number | string;
    result_chars: number | string;
  };
  const stepCap = RUN_STEPS_MAX * 3;
  const [modelRows, toolRows] = await Promise.all([
    // Resolve only the reader's own sign-in. Account names and workspaces stay out of shared step data.
    db
      .execute(sql`select s.created_at,
        case when jsonb_typeof(s.data->'turn') = 'number' then (s.data->>'turn')::double precision end as turn,
        case when jsonb_typeof(s.data->'model') = 'string' then s.data->>'model' end as model,
        case when jsonb_typeof(s.data->'provider') = 'string' then s.data->>'provider' end as data_provider,
        case when jsonb_typeof(s.data->'route') = 'string' then s.data->>'route' end as route,
        case when jsonb_typeof(s.data->'resumed') = 'boolean' then (s.data->>'resumed')::boolean end as resumed,
        s.data->>'inputTokens' as input_tokens,
        s.data->>'outputTokens' as output_tokens,
        s.data->>'cacheReadTokens' as cache_read_tokens,
        s.data->>'cacheWriteTokens' as cache_write_tokens,
        a.label as account_label, a.plan, a.org_name as workspace, u.provider
        from (
          select s.seq, s.kind, s.org_id, s.run_id, s.data, s.created_at
          from ${agentRunSteps} s
          where s.run_id = ${runId}::uuid and s.org_id = ${orgId}::uuid
            and s.kind in ('model_call', 'tool_call', 'tool_result')
          order by s.seq limit ${stepCap}
        ) s
        left join ${schema.machineAccounts} a on a.org_id = s.org_id
          and a.created_by = ${userId} and ${!run.hidden} and a.id::text = s.data->>'accountId'
        left join ${usageRecords} u on u.run_id = s.run_id and u.org_id = s.org_id
          and u.id::text = s.data->>'usageRecordId'
        where s.kind = 'model_call'
          and (s.data ? 'inputTokens' or s.data ? 'outputTokens')
        order by s.seq limit ${RUN_STEPS_MAX}`)
      .then(rowsOf<ModelCallRow>),
    db
      .execute(sql`select
        s.data->>'name' as name,
        count(*) filter (where s.kind = 'tool_call')::int as calls,
        count(*) filter (where s.kind = 'tool_result' and s.data->'isError' = 'true'::jsonb)::int as errors,
        coalesce(sum(case
          when s.kind <> 'tool_result' then 0
          when jsonb_typeof(s.data->'images') = 'number' then (s.data->>'images')::double precision
          when jsonb_typeof(s.data->'images') = 'string' and (s.data->>'images') ~ '^-?[0-9]+(\.[0-9]+)?$'
            then (s.data->>'images')::double precision
          else 0 end), 0) as images,
        coalesce(sum(case
          when s.kind <> 'tool_result' then 0
          when jsonb_typeof(s.data->'contentChars') = 'number' then (s.data->>'contentChars')::double precision
          when jsonb_typeof(s.data->'contentChars') = 'string' and (s.data->>'contentChars') ~ '^-?[0-9]+(\.[0-9]+)?$'
            then (s.data->>'contentChars')::double precision
          else 0 end), 0) as result_chars
        from (
          select s.kind, s.data
          from ${agentRunSteps} s
          where s.run_id = ${runId}::uuid and s.org_id = ${orgId}::uuid
            and s.kind in ('model_call', 'tool_call', 'tool_result')
          order by s.seq limit ${stepCap}
        ) s
        where s.kind in ('tool_call', 'tool_result')
          and jsonb_typeof(s.data->'name') = 'string'
          and s.data->>'name' <> ''
        group by s.data->>'name'
        order by result_chars desc, calls desc`)
      .then(rowsOf<ToolRow>),
  ]);
  const calls: RunModelCall[] = modelRows.map((s) => {
    const provider = s.provider ?? s.data_provider;
    const route = !run.hidden && CALL_ROUTES.find((r) => r === s.route);
    return {
      ...(!run.hidden && provider ? { provider } : {}),
      ...(s.account_label ? { account: { label: s.account_label, plan: s.plan, workspace: s.workspace } } : {}),
      ...(!run.hidden && s.resumed !== null && s.resumed !== undefined ? { resumed: truthy(s.resumed) } : {}),
      ...(route ? { route } : {}),
      at: iso(s.created_at) as string,
      turn: s.turn !== null && s.turn !== undefined ? Number(s.turn) : null,
      model: s.model,
      inputTokens: n(s.input_tokens),
      outputTokens: n(s.output_tokens),
      cacheReadTokens: n(s.cache_read_tokens),
      cacheWriteTokens: n(s.cache_write_tokens),
    };
  });
  const tools: RunToolUse[] = toolRows.map((t) => ({
    name: t.name,
    calls: n(t.calls),
    errors: n(t.errors),
    images: n(t.images),
    resultChars: n(t.result_chars),
  }));
  return { run, calls, tools };
}

/** The list as a CSV file: one line per run, the four kinds of token apart. */
export function runsUsageCsv(list: RunUsageList): string {
  const head = [
    "run_id",
    "started_at",
    "finished_at",
    "seconds",
    "agent",
    "handle",
    "status",
    "conversation",
    "task_number",
    "task",
    "models",
    "model_calls",
    "tool_calls",
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_write_tokens",
    "total_tokens",
    ...(list.money ? ["cost_usd", "cost_estimated"] : []),
  ];
  const lines = list.runs.map((r) => {
    const seconds = r.finishedAt
      ? Math.max(0, Math.round((Date.parse(r.finishedAt) - Date.parse(r.createdAt)) / 1000))
      : "";
    return [
      r.runId,
      r.createdAt,
      r.finishedAt ?? "",
      seconds,
      r.agentName,
      r.agentHandle,
      r.status,
      r.place ? (r.place.kind === "dm" ? "dm" : (r.place.name ?? r.place.kind)) : r.hidden ? "hidden" : "",
      r.task?.number ?? "",
      r.task?.title ?? "",
      r.usage.models.map((m) => m.model).join(" "),
      r.usage.calls,
      r.toolCalls,
      r.usage.inputTokens,
      r.usage.outputTokens,
      r.usage.cacheReadTokens,
      r.usage.cacheWriteTokens,
      r.usage.tokens,
      ...(list.money ? [r.usage.costUsd ?? "", r.usage.estimated ? "yes" : "no"] : []),
    ]
      .map(csvCell)
      .join(",");
  });
  return `${[head.join(","), ...lines].join("\r\n")}\r\n`;
}
