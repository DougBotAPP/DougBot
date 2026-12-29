import { and, type Database, eq, inArray, rowsOf, schema, sql } from "@dougbot/db";
import { planOf as codingPlan, PLAN_IDS, planModel } from "@dougbot/providers/plans";
import { CONSULT_SUBJECT_CHARS, consultSubject } from "@dougbot/ui/agent-talk";
import type * as AppApi from "@dougbot/ui/app-api";
import {
  agentsOnlyIn,
  anchorsSql,
  outageIn,
  outageQuotaIn,
  quotaWaitOf,
  waitSinceIn,
  waitsOnViewerIn,
  workStateOf,
} from "./agent-work";
import { ACCESS_COLUMNS, managesAgentSql } from "./audience";
import { runAuthorityById } from "./authority";
import { AUTOMATIC_PICK } from "./automatic-pick";
import { batchRows } from "./batch-by-id";
import type { ModelScope } from "./brains/select";
import { TtlCache } from "./cache";
import { computerLines, seesRunSql } from "./computer-queue";
import { isAgentOnlyDm } from "./dms";
import { NotFoundError } from "./errors";
import { canceledReturns, pendingReturns } from "./follow-through";
import { replyExcerpt } from "./messages";
import { requireActiveMembership, requirePermission } from "./organizations";
import { pendingIds } from "./recovery";
import { canceledBySql, personStopOf, replyThreadOf, shownStatusSql } from "./runs";
import { secretHoldsRunIn } from "./secret-hold";
import { channelReaderSql } from "./task-access";
import { canViewCost } from "./usage";
import { mayContinuePause } from "./usage-pause";
import { usageForRuns } from "./usage-summary";

/**
 * The task manager (ADR 0128): every task the caller may see, what each one uses right now, each agent's activity
 * over the last hour and what ended since `since`. Who sees what is `seesRunSql`: the conversations the caller is in
 * (`listWorkingRuns`), plus what no person is a member of (routines' background runs, agents' private conversations)
 * for who manages that agent (`managesAgent`, ADR 0085 addendum of 2026-11-17) and for its owner. The rest only
 * counts (`hidden`). Tokens and, for who may see money, the run's cost: one quiet line, not an audit (addendum of
 * 2026-12-10).
 */

const {
  agentConsultations,
  agentRuns,
  agentRunSteps,
  agents,
  channels,
  machines,
  messages,
  routineRuns,
  routines,
  threads,
  users,
} = schema;

/** Tasks listed at most, and ended ones. */
export const TASK_MANAGER_MAX = 100;
export const TASK_MANAGER_ENDED_MAX = 50;
/** Minutes in an agent's activity line (one point per minute, oldest first). */
export const ACTIVITY_MINUTES = 60;

/** What a task uses right now: its latest tool call (the same fields as the chat's live chip, `agent.tool`). */
export type TaskNow = AppApi.TaskNow;

export type TaskStatus = AppApi.TaskStatus;

/** What a `waiting_input` run waits on, as its transcript has it (`waitingForBrain`), for the apps to say why. */
export type TaskWait = AppApi.TaskWait;

/** Work one agent asked of another, in their private conversation (`ask_agent`, `tell_agent`, ADR 0034, ADR 0095). */
export type TaskDelegation = AppApi.TaskDelegation;

export type ManagedTask = AppApi.ManagedTask;

/** A computer with work on it or a line for its room: the task manager's computers row and "Ver fila". */
export type ComputerSummary = AppApi.ComputerSummary;

export type EndedTask = AppApi.EndedTask;

/** The workspace's work the caller may not see: how much, never what. */
export type HiddenTasks = AppApi.HiddenTasks;

export type TaskManagerView = AppApi.TaskManagerView;

/** Where a run of a raw row answers (`replyThreadOf`). */
const threadOfRow = (r: { thread_root_id: string; trigger_message_id: string; reply_in_thread: boolean | string }) =>
  replyThreadOf({
    threadRootId: r.thread_root_id,
    triggerMessageId: r.trigger_message_id,
    replyInThread: r.reply_in_thread === true || r.reply_in_thread === "t",
  });

type TaskListRow = {
  id: string;
  agent_id: string;
  channel_id: string;
  status: string;
  thread_root_id: string;
  trigger_message_id: string;
  reply_in_thread: boolean | string;
  started_at: string | Date | null;
  created_at: string | Date;
  finished_at: string | Date | null;
  kind: "channel" | "dm";
  dm_key: string | null;
  title: string | null;
  background: boolean | string;
  routine_id: string | null;
  routine_name: string | null;
  work_title: string | null;
  last_data: Record<string, unknown> | string | null;
  last_at: string | Date | null;
};

type Row = TaskListRow & {
  name: string;
  error: string | null;
  pending: string[] | string | null;
  brain: string | null;
  owner_user_id: string | null;
  machine_id: string | null;
  machine_name: string | null;
  requester_id: string | null;
  requester_name: string | null;
  asker_agent_id: string | null;
  estimate_at: string | Date | null;
  work_plan: { state: string }[] | string | null;
  steps: number | string | null;
  stopper_name: string | null;
  wait: StoredWait | string | null;
  wait_pause: { used?: number; window?: string } | string | null;
  routine_creator: string | null;
  /** The caller manages its agent (`managesAgentSql`): they stop it as an admin. */
  manages: boolean | string;
  waiting_machine_id: string | null;
  /** Still on only: it waits on the caller, on its AI provider's outage, and since when it waits. */
  you: boolean | string;
  outage: boolean | string;
  outage_quota: unknown;
  wait_since: string | Date | null;
  card_id: string | null;
  /** Still on only: when another agent handed it this work (`HANDED_AT`). */
  handed_at: string | Date | null;
};

/** The fields of `waitingForBrain` (the executor's `Transcript`) the task manager says. */
interface StoredWait {
  code?: string;
  source?: string;
  plan?: string;
  model?: string | null;
  scope?: ModelScope;
  /** With `scope`: the model is one "Automático" picked. */
  auto?: boolean;
  resetsAt?: string;
  waitKey?: string;
  /** Ms. */
  since?: number;
}

const iso = (v: string | Date | null) => (v === null ? null : new Date(v).toISOString());
const truthy = (v: boolean | string) => v === true || v === "t";
const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const parsed = <T>(v: T | string | null): T | null => (typeof v === "string" ? (JSON.parse(v) as T) : v);

/** The columns of a run named `r`, on channel `c` and agent `a`, as `seesRunSql` reads them. */
const RUN_COLUMNS = {
  channelId: sql`c.id`,
  kind: sql`c.kind`,
  dmKey: sql`c.dm_key`,
  background: sql`r.background`,
  ownerUserId: sql`a.owner_user_id`,
};

/** Whether the caller manages the run's agent `a` (`managesAgentSql`, ADR 0085 addendum of 2026-11-17). */
const managesSql = (userId: string) => managesAgentSql("a", sql`${userId}::text`);

/**
 * `seesRunSql` for a run `r` of agent `a`, with who manages that agent (`managesSql`) in place of the workspace's key:
 * work no person is a member of (a routine's background run, two agents' private conversation) shows to its owner and
 * to who manages that very agent, so a private agent's work stays out of sight of who merely holds "Edit agents".
 * Never NULL, as `seesRunSql`: `not` of it counts the hidden ones.
 */
const seesSql = (userId: string, orgId: string) => seesRunSql(RUN_COLUMNS, userId, orgId, managesSql(userId));

/** The oldest card a run waiting on a person waits on (an approval, a question, a secret): its message. */
const CARD_OF_RUN = sql`(case when r.status in ('waiting_approval', 'waiting_input') then (
    select x.message_id from (
      select pa.message_id, pa.created_at from approvals pa
        where pa.org_id = r.org_id and pa.run_id = r.id and pa.status = 'pending'
      union all select q.message_id, q.created_at from agent_questions q
        where q.org_id = r.org_id and q.run_id = r.id and q.status = 'open'
      union all select s.message_id, s.created_at from secret_requests s
        where s.org_id = r.org_id and s.run_id = r.id and ${sql.raw(secretHoldsRunIn("s"))}
    ) x where x.message_id is not null order by x.created_at limit 1) end)`;

/**
 * When another agent handed a run its work: the latest ask it answers, for a run of two agents' DM (not a routine's
 * room, not a background run), as `anchorsSql`'s `handed_at`. An agent's line counts that work from there.
 */
const HANDED_AT = sql`(case when not r.background and ${agentsOnlyIn("c")} and c.dm_key not like 'routine|%' then (
    select max(ac.created_at) from ${agentConsultations} ac where ac.org_id = r.org_id and ac.target_run_id = r.id) end)`;

type TaskList = { active: true } | { active: false; since: Date };

/** Both lists use exactly the same membership, task visibility, stop, order and time rules.
 * Doug Central shows only a few rows. Leave the transcript, usage and controls out of that read. */
function visibleRunsSql(userId: string, orgId: string, which: TaskList, central = false) {
  const status = which.active
    ? sql`r.status in ('queued', 'running', 'waiting_approval', 'waiting_input')`
    : // Stopped to read a message a person sent it (`stoppedToSend`): the task goes on in the run that message
      // started, so this half of it is no task that ended.
      sql`r.status in ('done', 'failed', 'canceled') and r.finished_at >= ${which.since.toISOString()}::timestamptz
        and not (r.status = 'canceled' and exists (
          select 1 from ${messages} sm
          where sm.org_id = r.org_id and sm.channel_id = r.channel_id and sm.created_at >= r.created_at
            and sm.meta->'stoppedRunIds' @> to_jsonb(r.id::text)))`;
  const limit = which.active ? TASK_MANAGER_MAX : TASK_MANAGER_ENDED_MAX;
  const fields = central
    ? sql`a.name as agent_name`
    : sql`r.error, c.name,
        array_to_json(r.pending_message_ids || r.after_message_ids) as pending, r.brain,
        a.owner_user_id, a.machine_id, mc.name as machine_name,
        trig.author_user_id as requester_id, ru.name as requester_name, trig.author_agent_id as asker_agent_id,
        w.plan as work_plan, w.estimate_at,
        ${which.active ? sql`(select count(*) from ${agentRunSteps} s where s.run_id = r.id and s.kind = 'tool_call')` : sql`0`} as steps,
        su.name as stopper_name,
        ${
          // An ended run's wait is never read, and reading it would detoast every candidate's transcript (a large
          // jsonb) before the sort keeps the last few.
          which.active
            ? sql`coalesce(r.transcript->'waitingForBrain', case when r.status = 'running' and r.waiting_machine_id is not null
          then '{"code":"busy"}'::jsonb end)`
            : sql`null`
        } as wait, pause.data as wait_pause, r.waiting_machine_id,
        rt.created_by_user_id as routine_creator, ${managesSql(userId)} as manages,
        ${which.active ? waitsOnViewerIn("r", userId) : sql`false`} as you,
        ${which.active ? outageIn("r") : sql`false`} as outage,
        ${which.active ? outageQuotaIn("r") : sql`null`} as outage_quota,
        ${which.active ? waitSinceIn("r") : sql`null`} as wait_since,
        ${which.active ? CARD_OF_RUN : sql`null`} as card_id,
        ${which.active ? HANDED_AT : sql`null`} as handed_at`;
  const extra = central
    ? sql``
    : sql`
      left join ${machines} mc on mc.org_id = ${orgId}::uuid and mc.id = a.machine_id
      left join lateral (
        select m.author_user_id, m.author_agent_id from ${messages} m
        where m.org_id = ${orgId}::uuid and m.id = r.trigger_message_id
        limit 1
      ) trig on true
      left join ${users} ru on ru.id = trig.author_user_id
      left join ${users} su on su.id = ${canceledBySql(sql`r.error`)}
      left join lateral (
        select s.data->'pause' as data from ${agentRunSteps} s
        where s.run_id = r.id and s.kind = 'error' and s.data->>'reason' = 'usage_wait'
        order by s.seq desc limit 1
      ) pause on ${which.active ? sql`r.transcript->'waitingForBrain'->>'code' = 'usage_pause'` : sql`false`}`;
  return sql`select r.id, r.agent_id, r.channel_id, ${shownStatusSql} as status, r.thread_root_id, r.trigger_message_id,
        r.reply_in_thread, r.started_at, r.created_at, r.finished_at, c.kind, c.dm_key, t.title, r.background,
        rt.id as routine_id, rt.name as routine_name, w.title as work_title,
        last.data as last_data, last.created_at as last_at, ${fields}
      from ${agentRuns} r
      join ${channels} c on c.id = r.channel_id and c.org_id = ${orgId}::uuid
        and c.archived_at is null and c.kind in ('channel', 'dm')
      join ${agents} a on a.id = r.agent_id and a.org_id = ${orgId}::uuid
      left join ${schema.agentWorks} w on w.id = r.work_id
      left join ${threads} t on t.org_id = ${orgId}::uuid and t.root_message_id = r.thread_root_id
      left join ${routineRuns} rr on rr.org_id = ${orgId}::uuid and rr.agent_run_id = r.id
      left join ${routines} rt on rt.id = rr.routine_id
      left join lateral (
        select s.data, s.created_at from ${agentRunSteps} s
        where s.run_id = r.id and s.kind = 'tool_call'
        order by s.seq desc limit 1
      ) last on ${which.active ? sql`true` : sql`false`}
      ${extra}
      where r.org_id = ${orgId}::uuid and ${status} and ${seesSql(userId, orgId)}
      order by ${which.active ? sql`r.created_at desc` : sql`r.finished_at desc`}, r.id desc
      limit ${central ? ACTIVITY_PER_WORKSPACE : limit}`;
}

async function visibleRuns(db: Database, userId: string, orgId: string, which: TaskList) {
  return rowsOf<Row>(await db.execute(visibleRunsSql(userId, orgId, which)));
}

/** How many of the runs the caller sees ended done since `since`. */
async function doneSince(db: Database, userId: string, orgId: string, since: Date) {
  const [row] = rowsOf<{ n: number | string }>(
    await db.execute(sql`select count(*) as n
      from ${agentRuns} r
      join ${channels} c on c.id = r.channel_id and c.org_id = ${orgId}::uuid
        and c.archived_at is null and c.kind in ('channel', 'dm')
      join ${agents} a on a.id = r.agent_id and a.org_id = ${orgId}::uuid
      where r.org_id = ${orgId}::uuid and r.status = 'done' and r.finished_at >= ${since.toISOString()}::timestamptz
        and ${seesSql(userId, orgId)}`),
  );
  return Number(row?.n ?? 0);
}

/** The tasks still on that `visibleRuns` leaves out, as counts: the computers' rows count them all. */
async function hiddenTasks(db: Database, userId: string, orgId: string): Promise<HiddenTasks> {
  const rows = rowsOf<{ agent_id: string; n: number | string; working: number | string }>(
    await db.execute(sql`select r.agent_id, count(*) as n, count(*) filter (where ${shownStatusSql} = 'running') as working
      from ${agentRuns} r
      join ${channels} c on c.id = r.channel_id and c.org_id = ${orgId}::uuid
      join ${agents} a on a.id = r.agent_id and a.org_id = ${orgId}::uuid
      where r.org_id = ${orgId}::uuid and r.status in ('queued', 'running', 'waiting_approval', 'waiting_input')
        and (c.archived_at is not null or c.kind not in ('channel', 'dm')
          or not ${seesSql(userId, orgId)})
      group by r.agent_id`),
  );
  return {
    total: rows.reduce((sum, r) => sum + Number(r.n), 0),
    working: rows.reduce((sum, r) => sum + Number(r.working), 0),
    byAgent: Object.fromEntries(rows.map((r) => [r.agent_id, Number(r.n)])),
  };
}

// ponytail: per-process, a minute stale at most: the list asks again every few seconds for every viewer.
const originCache = new TtlCache<TaskDelegation["origin"]>(60_000);

const originPeople = batchRows((db, _orgId, ids) =>
  db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids)),
);

/** What started a run's chain. */
const originOf = (db: Database, orgId: string, runId: string) =>
  originCache.getOrLoad(`${orgId}:${runId}`, async (): Promise<TaskDelegation["origin"]> => {
    const a = await runAuthorityById(db, orgId, runId);
    if (a.kind === "person") {
      const person = await originPeople(db, orgId, a.personId);
      return { kind: "person", userId: a.personId, name: person?.name ?? "" };
    }
    return a.brief ? { kind: "routine", name: a.brief.name } : { kind: "agent" };
  });

/** Who asked each run of agents' private conversations, what started its chain and where, by run id. */
async function delegationsOf(db: Database, userId: string, orgId: string, rows: Row[]) {
  const asked = rows.filter((r) => betweenAgents(r) && r.asker_agent_id);
  const [origins, places] = await Promise.all([
    Promise.all(asked.map((r) => originOf(db, orgId, r.id))),
    handedFrom(
      db,
      userId,
      orgId,
      asked.map((r) => r.id),
    ),
  ]);
  return new Map(
    asked.map((r, i) => {
      const place = places.get(r.id);
      const delegation: TaskDelegation = {
        agentId: r.asker_agent_id as string,
        origin: origins[i] as TaskDelegation["origin"],
        from: place?.from ?? null,
      };
      return [r.id, { delegation, subject: place?.subject ?? null }] as const;
    }),
  );
}

/** Where each of these runs was handed off, for runs whose place `userId` reads (`channelReaderSql`), by run id. */
async function handedFrom(db: Database, userId: string, orgId: string, runIds: string[]) {
  type Place = { from: NonNullable<TaskDelegation["from"]>; subject: string | null };
  if (runIds.length === 0) return new Map<string, Place>();
  // Read the authorized anchor and its question in one snapshot. A newer hand-off can join during a page read.
  const rows = rowsOf<{
    run_id: string;
    channel_id: string;
    kind: "channel" | "dm" | "task" | "file";
    name: string;
    thread_root_id: string;
    trigger_message_id: string;
    reply_in_thread: boolean | string;
    reply_message_id: string | null;
    title: string | null;
    question: string;
  }>(
    await db.execute(sql`with ${anchorsSql(orgId, runIds)}
      select an.run_id, c.id as channel_id, c.kind, c.name, a.thread_root_id, a.trigger_message_id, a.reply_in_thread,
        a.reply_message_id,
        t.title, left(ac.question, ${CONSULT_SUBJECT_CHARS * 8}::int) as question
      from anchors an
      join ${agentConsultations} ac on ac.org_id = ${orgId}::uuid and ac.id = an.consultation_id
      join ${agentRuns} a on a.id = an.anchor_id and a.org_id = ac.org_id
      join ${channels} c on c.id = a.channel_id and c.org_id = ac.org_id
      left join ${threads} t on t.org_id = ${orgId}::uuid and t.root_message_id = a.thread_root_id
      where a.id <> an.run_id and not a.background and c.archived_at is null and not ${agentsOnlyIn("c")}
        and ${channelReaderSql(sql`c.id`, sql`${userId}::text`)}`),
  );
  return new Map<string, Place>(
    rows.map((r) => [
      r.run_id,
      {
        subject: consultSubject(r.question) || null,
        from: {
          channelId: r.channel_id,
          channelKind: r.kind,
          channelName: r.kind === "channel" ? r.name : null,
          threadId: threadOfRow(r),
          messageId: r.reply_message_id,
          label: replyExcerpt(r.title?.trim() ?? "", 80) || null,
        },
      },
    ]),
  );
}

/**
 * The workspace's open asks as edges, by the run that asked: the run each waits on, or the ask itself while no run took
 * it yet (its wake waits for room, or a stretch holds it). A stop takes those too.
 */
async function openAsks(db: Database, orgId: string) {
  const rows = await db
    .select({
      id: agentConsultations.id,
      asker: agentConsultations.askerRunId,
      target: agentConsultations.targetRunId,
      active: agentRuns.id,
    })
    .from(agentConsultations)
    .leftJoin(
      agentRuns,
      and(
        eq(agentRuns.orgId, agentConsultations.orgId),
        eq(agentRuns.id, agentConsultations.targetRunId),
        inArray(agentRuns.status, ["queued", "running", "waiting_approval", "waiting_input"]),
      ),
    )
    .where(and(eq(agentConsultations.orgId, orgId), eq(agentConsultations.status, "open")));
  const edges = new Map<string, string[]>();
  const on = new Set<string>();
  for (const { id, asker, target, active } of rows) {
    const child = target ?? `ask:${id}`;
    const children = edges.get(asker);
    if (children) children.push(child);
    else edges.set(asker, [child]);
    if (active || !target) on.add(child);
  }
  // An ended run still leads to what it handed on. Count active descendants once, even in a cycle.
  return (runId: string) => {
    const children = edges.get(runId);
    if (!children) return 0;
    const seen = new Set([runId]);
    let count = 0;
    for (const id of seen) {
      for (const child of edges.get(id) ?? []) {
        if (seen.has(child)) continue;
        seen.add(child);
        if (on.has(child)) count++;
      }
    }
    return count;
  };
}

/** What a run waiting on no person waits on (`waitingForBrain`: the executor's wait for its computer or plan). */
function heldOf(r: Row): ManagedTask["held"] {
  const wait = parsed(r.wait);
  if (r.status !== "waiting_input" || !wait?.code) return null;
  if (wait.code === "busy") return "computer_busy";
  if (wait.code === "plan_limit") return "plan";
  if (wait.code === "budget") return "budget";
  if (wait.code === "usage_pause") return wait.source === "budget" ? "budget" : "plan";
  return "computer_offline";
}

/** How a run still on stands for the caller, by an agent's line's rule and clock (`workStateOf`, `waitSinceIn`). */
function workOf(r: Row): ManagedTask["work"] {
  const state = workStateOf({
    status: r.status,
    onMachine: r.waiting_machine_id !== null,
    outage: truthy(r.outage),
    waitCode: parsed(r.wait)?.code ?? null,
    you: truthy(r.you),
  });
  if (!state) return null;
  const since = state === "working" ? (r.handed_at ?? r.started_at ?? r.created_at) : (r.wait_since ?? r.created_at);
  const quota = state === "outage" ? quotaWaitOf(r.outage_quota) : null;
  return { state, since: iso(since) as string, card: r.card_id, ...(quota ? { quota } : {}) };
}

/** The model of a wait on a model's own limit, by the name its plan gives it; `AUTOMATIC_PICK` where it picked it. */
export function waitModel(wait: Pick<StoredWait, "scope" | "plan" | "model" | "auto">) {
  if (!wait.scope) return null;
  if (wait.auto) return AUTOMATIC_PICK;
  const plan = PLAN_IDS.map(codingPlan).find((p) => p?.name === wait.plan);
  return plan ? planModel(plan, wait.model).label : (wait.model ?? null);
}

/** Why a run waits. How far a pause got is on its step, written even for a parked run with no card (a routine's). */
function waitOf(r: Row): TaskWait | null {
  const wait = parsed(r.wait);
  if (r.status !== "waiting_input" || !wait?.code) return null;
  const pause = parsed(r.wait_pause);
  return {
    code: wait.code,
    key: str(wait.waitKey),
    plan: str(wait.plan),
    model: waitModel(wait),
    scope: wait.scope ?? null,
    ...(wait.scope && wait.auto ? { auto: true as const } : {}),
    percent: pause?.used ?? null,
    window: str(pause?.window),
    resetsAt: str(wait.resetsAt),
    since: typeof wait.since === "number" ? new Date(wait.since).toISOString() : null,
    canContinue: false,
  };
}

const planOf = (raw: { state: string }[] | string | null) => {
  const plan = typeof raw === "string" ? (JSON.parse(raw) as { state: string }[]) : (raw ?? []);
  return plan.length ? { done: plan.filter((p) => p.state === "done").length, total: plan.length } : null;
};

const betweenAgents = (r: Pick<Row, "kind" | "dm_key">) => isAgentOnlyDm({ kind: r.kind, dmKey: r.dm_key });

/**
 * What a task is called: its work's title or its thread's, never the words of the message that started it (a raw
 * ask, a link, a GIF). With neither, the apps say where it is ("#produto", "Conversa direta").
 */
const labelOf = (r: TaskListRow) => replyExcerpt(r.work_title?.trim() || r.title?.trim() || "", 80) || null;

function nowOf(r: TaskListRow): TaskNow | null {
  const data = typeof r.last_data === "string" ? (JSON.parse(r.last_data) as Record<string, unknown>) : r.last_data;
  const tool = str(data?.name);
  if (!data || !tool || !r.last_at) return null;
  return {
    tool,
    detail: str(data.detail),
    connector: str(data.connector),
    service: str(data.service),
    serviceIcon: str(data.serviceIcon),
    at: iso(r.last_at) as string,
  };
}

/** Tasks shown per workspace and list in Doug Central. */
export const ACTIVITY_PER_WORKSPACE = 20;

export async function centralTasks(db: Database, userId: string, orgId: string, since: Date) {
  await requirePermission(db, userId, orgId, "read");
  const list = async (which: TaskList) => {
    const rows = rowsOf<TaskListRow & { agent_name: string }>(
      await db.execute(visibleRunsSql(userId, orgId, which, true)),
    );
    return rows.map((r) => ({
      runId: r.id,
      orgId,
      agent: { id: r.agent_id, name: r.agent_name },
      label: labelOf(r),
      status: r.status as TaskStatus | EndedTask["status"],
      routine: r.routine_id ? (r.routine_name ?? "") : null,
      background: truthy(r.background),
      betweenAgents: betweenAgents(r),
      channelId: r.channel_id,
      threadId: threadOfRow(r),
      at: iso(which.active ? (r.started_at ?? r.created_at) : r.finished_at) as string,
      tool: which.active ? (nowOf(r)?.tool ?? null) : null,
    }));
  };
  const [inProgress, done, hidden] = await Promise.all([
    list({ active: true }),
    list({ active: false, since }),
    hiddenTasks(db, userId, orgId),
  ]);
  return { inProgress, done, hidden: hidden.total };
}

/** The caller's task manager. */
export async function taskManager(
  db: Database,
  userId: string,
  orgId: string,
  options: { since?: Date; now?: Date; doneToday?: boolean } = {},
): Promise<TaskManagerView> {
  const membership = await requireActiveMembership(db, userId, orgId);
  const now = options.now ?? new Date();
  const since = options.since ?? new Date(now.getTime() - 24 * 3600_000);
  const [active, ended, hidden, helperCount, followUps, canceledFollowUps, doneToday] = await Promise.all([
    visibleRuns(db, userId, orgId, { active: true }),
    visibleRuns(db, userId, orgId, { active: false, since }),
    hiddenTasks(db, userId, orgId),
    openAsks(db, orgId),
    pendingReturns(db, userId, orgId),
    canceledReturns(db, userId, orgId, since),
    options.doneToday ? doneSince(db, userId, orgId, since) : undefined,
  ]);
  const delegations = await delegationsOf(db, userId, orgId, active);
  const taskOf = (r: Row) => ({
    runId: r.id,
    agentId: r.agent_id,
    channelId: r.channel_id,
    channelKind: r.kind,
    channelName: r.kind === "dm" ? null : r.name,
    betweenAgents: betweenAgents(r),
    threadId: threadOfRow(r),
    startedAt: iso(r.started_at),
    label: labelOf(r),
    background: truthy(r.background),
    routine: r.routine_id ? { id: r.routine_id, name: r.routine_name ?? "" } : null,
  });
  const tasks: ManagedTask[] = active.map((r) => ({
    ...taskOf(r),
    status: r.status as TaskStatus,
    createdAt: iso(r.created_at) as string,
    plan: planOf(r.work_plan),
    ...(r.estimate_at ? { estimateAt: iso(r.estimate_at) } : {}),
    requester: r.requester_id ? { userId: r.requester_id, name: r.requester_name ?? "" } : null,
    ...(delegations.get(r.id) ?? { delegation: null, subject: null }),
    helpers: helperCount(r.id),
    brain: r.brain,
    machine: r.machine_id ? { id: r.machine_id, name: r.machine_name ?? "" } : null,
    now: nowOf(r),
    steps: Number(r.steps ?? 0),
    // Unread, a separate request left for after the task (`after_message_ids`) too.
    pendingMessageIds: pendingIds(r.pending),
    canStop: truthy(r.manages) || r.requester_id === userId || r.owner_user_id === userId,
    held: heldOf(r),
    line: null,
    wait: waitOf(r),
    work: workOf(r),
  }));
  // Who may press "Continue now" on each paused task: their agents are read once for them all, not once a task.
  const paused = active.flatMap((r, i) => {
    const wait = tasks[i]?.wait;
    return wait?.code === "usage_pause" ? [{ r, wait }] : [];
  });
  const pausedIds = [...new Set(paused.map(({ r }) => r.agent_id))];
  const pausedAgents = pausedIds.length
    ? await db
        .select({ id: agents.id, ...ACCESS_COLUMNS })
        .from(agents)
        .where(and(eq(agents.orgId, orgId), inArray(agents.id, pausedIds)))
    : [];
  const byId = new Map(pausedAgents.map((a) => [a.id, a]));
  await Promise.all(
    paused.map(async ({ r, wait }) => {
      wait.canContinue = await mayContinuePause(db, userId, membership, {
        run: { orgId, agentId: r.agent_id, triggerMessageId: r.trigger_message_id },
        requester: r.requester_id,
        ownerUserId: r.owner_user_id,
        routineId: r.routine_id,
        routineCreatorId: r.routine_creator,
        agent: byId.get(r.agent_id),
      });
    }),
  );
  const waitingOn = [
    ...new Set(
      active.flatMap((r, i) =>
        tasks[i]?.held === "computer_busy" && r.waiting_machine_id ? [r.waiting_machine_id] : [],
      ),
    ),
  ];
  const [lines, computers] = await Promise.all([
    computerLines(db, userId, orgId, waitingOn),
    computerSummaries(db, orgId),
  ]);
  for (const task of tasks) {
    const place = task.held === "computer_busy" ? lines.get(task.runId) : undefined;
    if (place) task.line = place;
  }
  const endedTasks: EndedTask[] = ended.map((r) => {
    const stop = personStopOf(r.error);
    return {
      ...taskOf(r),
      status: r.status as EndedTask["status"],
      finishedAt: iso(r.finished_at) as string,
      stoppedBy: stop
        ? { userId: stop.userId, name: r.stopper_name ?? "", ...(stop.agentId ? { agentId: stop.agentId } : {}) }
        : null,
    };
  });
  // Tokens and money per task: one read for the whole page, and only amounts the reader may see. A task with no call
  // yet gets none, and the row shows no line.
  const money = await canViewCost(db, userId, orgId);
  const all = [...tasks, ...endedTasks];
  const usage = await usageForRuns(
    db,
    orgId,
    all.map((t) => t.runId),
    money,
  );
  for (const task of all) {
    const used = usage.get(task.runId);
    if (used) task.usage = used;
  }
  return {
    tasks,
    ended: endedTasks,
    hidden,
    computers,
    activity: await agentActivity(db, orgId, now),
    followUps,
    canceledFollowUps,
    ...(doneToday === undefined ? {} : { doneToday }),
  };
}

/** The workspace's computers with a turn running or waiting for room. */
async function computerSummaries(db: Database, orgId: string): Promise<ComputerSummary[]> {
  // Group active turns once. A running ask still in line belongs to its waiting machine alone.
  const rows = rowsOf<{ id: string; name: string; working: number | null; in_line: number | null }>(
    await db.execute(sql`select m.id, m.name, totals.working, totals.in_line
      from ${machines} m left join (
        select coalesce(r.waiting_machine_id::text, r.transcript->'roomAsk'->>'machineId') as machine,
          count(*) filter (where r.waiting_machine_id is null and a.id is not null)::int as working,
          count(r.waiting_machine_id)::int as in_line
        from ${agentRuns} r left join ${agents} a on a.id = r.agent_id
        where r.org_id = ${orgId}::uuid and (r.status = 'running' or (r.status = 'waiting_input'
          and r.waiting_machine_id is not null and r.transcript->'waitingForBrain'->>'code' = 'busy'))
        group by 1
      ) totals on totals.machine = m.id::text
      where m.org_id = ${orgId}::uuid`),
  );
  return rows.flatMap((r) =>
    r.working || r.in_line ? [{ id: r.id, name: r.name, working: r.working ?? 0, inLine: r.in_line ?? 0 }] : [],
  );
}

/**
 * Tool calls per minute, per agent, over the last `ACTIVITY_MINUTES`: the line on each agent's card. Counts only (no
 * content), from runs that were on in the last hour.
 */
export const agentActivity = (db: Database, orgId: string, now = new Date()) =>
  activityCache.getOrLoad(orgId, () => loadAgentActivity(db, orgId, now));

// ponytail: per-process, 5 s stale at most: every viewer of a workspace polls this every few seconds, the line is per minute.
const activityCache = new TtlCache<Record<string, number[]>>(5_000);

async function loadAgentActivity(db: Database, orgId: string, now: Date): Promise<Record<string, number[]>> {
  const from = new Date(now.getTime() - ACTIVITY_MINUTES * 60_000);
  const rows = rowsOf<{ agent_id: string; ago: number | string; n: number | string }>(
    await db.execute(sql`select r.agent_id,
        floor(extract(epoch from (${now.toISOString()}::timestamptz - s.created_at)) / 60)::int as ago, count(*) as n
      from ${agentRuns} r
      join ${agentRunSteps} s on s.run_id = r.id and s.org_id = ${orgId}::uuid and s.kind = 'tool_call'
        and s.created_at > ${from.toISOString()}::timestamptz
      where r.org_id = ${orgId}::uuid
        and r.created_at > ${new Date(now.getTime() - 24 * 3600_000).toISOString()}::timestamptz
        and (r.finished_at is null or r.finished_at > ${from.toISOString()}::timestamptz)
      group by 1, 2`),
  );
  const out: Record<string, number[]> = {};
  for (const r of rows) {
    const ago = Number(r.ago);
    if (ago < 0 || ago >= ACTIVITY_MINUTES) continue;
    const line = out[r.agent_id] ?? Array.from({ length: ACTIVITY_MINUTES }, () => 0);
    out[r.agent_id] = line;
    line[ACTIVITY_MINUTES - 1 - ago] = Number(r.n);
  }
  return out;
}

/** A task's steps at most (its calls and their ends). */
export const TASK_STEPS_MAX = 400;

export interface TaskStep {
  seq: number;
  kind: "tool_call" | "tool_result" | "model_call";
  data: Record<string, unknown>;
  createdAt: string;
}

/** The computer's own permission check before a command (`PERMISSION_TOOL` in `@dougbot/adapters`). */
const PERMISSION_TOOL = "permission_prompt";

/**
 * A task's steps for the task manager's "Ver passos" (ADR 0128), to whoever sees the task there: what each call was
 * (the chat chip's fields) and how it ended, never a connector's input or a tool's output (only a permission check's
 * answer, which says whether it ran). The full trail (`getRun`) stays with usage access.
 */
export async function taskSteps(
  db: Database,
  userId: string,
  orgId: string,
  runId: string,
): Promise<{ run: { createdAt: string; finishedAt: string | null }; steps: TaskStep[] }> {
  await requireActiveMembership(db, userId, orgId);
  const [run] = rowsOf<{ created_at: string | Date; finished_at: string | Date | null }>(
    await db.execute(sql`select r.created_at, r.finished_at
      from ${agentRuns} r
      join ${channels} c on c.id = r.channel_id and c.org_id = ${orgId}::uuid and c.kind in ('channel', 'dm')
      join ${agents} a on a.id = r.agent_id and a.org_id = ${orgId}::uuid
      where r.org_id = ${orgId}::uuid and r.id = ${runId}::uuid and ${seesSql(userId, orgId)}`),
  );
  if (!run) throw new NotFoundError("Task not found");
  type StepRow = {
    seq: number;
    kind: TaskStep["kind"];
    data: Record<string, unknown> | string;
    created_at: string | Date;
  };
  const rows = rowsOf<StepRow>(
    await db.execute(sql`select s.seq, s.kind, s.data, s.created_at from ${agentRunSteps} s
      where s.run_id = ${runId}::uuid and s.kind in ('tool_call', 'tool_result', 'model_call')
      order by s.seq limit ${TASK_STEPS_MAX}`),
  );
  const steps = rows.map((r): TaskStep => {
    const data = typeof r.data === "string" ? (JSON.parse(r.data) as Record<string, unknown>) : r.data;
    const pick = (keys: string[]) =>
      Object.fromEntries(keys.filter((k) => data[k] !== undefined).map((k) => [k, data[k]]));
    const input = data.input as Record<string, unknown> | undefined;
    const shown =
      r.kind === "tool_call"
        ? {
            ...pick(["toolUseId", "name", "detail", "command", "connector", "service", "serviceIcon"]),
            ...(data.name === PERMISSION_TOOL && typeof input?.request_id === "string"
              ? { input: { request_id: input.request_id } }
              : {}),
          }
        : r.kind === "tool_result"
          ? { ...pick(["toolUseId", "name", "isError"]), ...(data.name === PERMISSION_TOOL ? pick(["content"]) : {}) }
          : pick(["narration", "turn"]);
    return { seq: Number(r.seq), kind: r.kind, data: shown, createdAt: iso(r.created_at) as string };
  });
  return { run: { createdAt: iso(run.created_at) as string, finishedAt: iso(run.finished_at) }, steps };
}
