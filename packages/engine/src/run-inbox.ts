import type { PubSub } from "@dougbot/adapters";
import {
  and,
  asc,
  type Database,
  type Executor,
  eq,
  gte,
  inArray,
  isNull,
  prepareSql,
  rowsOf,
  type SQL,
  schema,
  sql,
} from "@dougbot/db";
import { scalarParams } from "./approvals";
import { runAuthorityById, transcriptKeys } from "./authority";
import { preparedFor } from "./cache";
import { mayJoin, type RunTrigger, startOrJoinRun } from "./dispatch";
import { isAgentOnlyDm } from "./dms";
import { publishChannelEvent } from "./events";
import { cutText } from "./format";
import type { Message } from "./messages";
import { type NoticeKind, SELF_REPORT_NOTICES } from "./notices";
import { stripSentinel } from "./reply-policy";
import { holdsMessages, holdsSibling } from "./run-hold";
import { inChannelRun, inCurrentSession, inSessionOf, mainTimelineSql, runInstant, sameSessionAt } from "./run-scope";
import { type AgentRun, addRunStep, replyThreadOf, runStateColumns } from "./runs";
import { taskText } from "./steer-framing";

const { agentConsultations, agentRunSteps, agentRuns, agentWorks, agents, approvals, channels, messages, users } =
  schema;

/**
 * A run's inbox (`agent_runs.pending_message_ids`): messages sent to the agent's conversation while
 * the run is active (the newest active run of the agent in that conversation: a run held by a decision, or a separate
 * request started beside a long task, docs/adr/doug-0038-parallel-work.md, may make several), read at its next step. The rule
 * that makes delivery safe: a message is only ever queued on a run that is still active, and when
 * a run ends (done, failed, canceled, interrupted) whatever it hasn't read goes to a run of its own.
 * Nothing sent to an agent is dropped (unless it was archived), nor left on a dead run; the sweeper is the
 * safety net.
 */
export const ACTIVE_RUN_STATUSES = ["queued", "running", "waiting_approval", "waiting_input"] as const;

/**
 * Why a run's unread messages were handed on (kept on the run's trail). `held`: the run waits on
 * something a message can't move (an approval, a secret, a mission's decision: `holdsMessages`).
 */
export const RELEASE_REASONS = ["done", "failed", "canceled", "interrupted", "swept", "held"] as const;
export type ReleaseReason = (typeof RELEASE_REASONS)[number];

/** Whether one of these messages (a run's unread ones) is a person's, not deleted: someone wrote, not an event. */
export async function personAmong(db: Executor, orgId: string, ids: string[]): Promise<boolean> {
  if (ids.length === 0) return false;
  const [row] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.orgId, orgId),
        inArray(messages.id, ids),
        eq(messages.authorType, "person"),
        isNull(messages.deletedAt),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * The message a person stopped this run to send ("Parar e mandar" to a computer brain, whose turn can't be cut
 * halfway), or null when the run was stopped for itself (the stop button, a plain "stop"). Such a stop is no stop
 * to the person: they sent a message and the agent goes on with it, so nothing in the conversation says "stopped".
 * One message may stop several runs (every agent at work it was sent into): it lists them all.
 */
export async function stoppedToSend(
  db: Executor,
  run: Pick<AgentRun, "id" | "orgId" | "channelId" | "createdAt">,
): Promise<{ id: string; createdAt: Date } | null> {
  const [sent] = await db
    .select({ id: messages.id, createdAt: messages.createdAt })
    .from(messages)
    .where(
      and(
        eq(messages.orgId, run.orgId),
        eq(messages.channelId, run.channelId),
        gte(messages.createdAt, run.createdAt),
        sql`${messages.meta}->'stoppedRunIds' @> to_jsonb(${run.id}::text)`,
      ),
    )
    .limit(1);
  return sent ?? null;
}

/**
 * Queues a message on a run, only while the run is still active (status-guarded: a run that ended
 * meanwhile is never appended to) and of its conversation's current session (`inCurrentSession`). Idempotent.
 * `options.after`: appends to `after_message_ids` instead of `pending_message_ids` (used for `busyMessageMode: "queue"`
 * on a running turn, docs/adr/doug-0091-steer-like-lab.md). False: the run ended or is the session before's; the caller
 * starts a run instead.
 */
export async function queueOnRun(
  tx: Executor,
  runId: string,
  messageId: string,
  options: { after?: boolean } = {},
): Promise<boolean> {
  // Redelivery may see a different busy mode, or arrive after queueAfterRun moved this item.
  // Keep the first placement across both queues. The row update serializes competing deliveries.
  const key = options.after ? "afterMessageIds" : "pendingMessageIds";
  const dest = agentRuns[key];
  const queued = await tx
    .update(agentRuns)
    .set({
      [key]: sql`case when ${messageId}::uuid = any(${agentRuns.pendingMessageIds})
        or ${messageId}::uuid = any(${agentRuns.afterMessageIds})
        then ${dest} else array_append(${dest}, ${messageId}::uuid) end`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(agentRuns.id, runId),
        inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]),
        inCurrentSession(sql`${agentRuns}`),
      ),
    )
    .returning({ id: agentRuns.id });
  return queued.length > 0;
}

/**
 * A separate request sent while the run works (ADR 0112 addendum, `steerHandling` `queue`): out of what its steps read
 * and kept for after its task (`afterMessageIds`), only while it is still unread and the run running. Every ending
 * hands it on with the unread messages (`takeToHandOn`): a run of its own, its own answer. False: read already, or
 * the run no longer works.
 */
export async function queueAfterRun(db: Executor, runId: string, messageId: string): Promise<boolean> {
  const moved = await db
    .update(agentRuns)
    .set({
      pendingMessageIds: sql`array_remove(${agentRuns.pendingMessageIds}, ${messageId}::uuid)`,
      afterMessageIds: sql`case when ${messageId}::uuid = any(${agentRuns.afterMessageIds}) then ${agentRuns.afterMessageIds}
        else array_append(${agentRuns.afterMessageIds}, ${messageId}::uuid) end`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(agentRuns.id, runId),
        eq(agentRuns.status, "running"),
        sql`${messageId}::uuid = any(${agentRuns.pendingMessageIds})`,
      ),
    )
    .returning({ id: agentRuns.id });
  return moved.length > 0;
}

/** Withdraw the unread message wherever the run put it, even if its queue changed meanwhile. */
export const withoutInboxMessage = (id: string) => ({
  pendingMessageIds: sql`array_remove(${agentRuns.pendingMessageIds}, ${id}::uuid)`,
  afterMessageIds: sql`array_remove(${agentRuns.afterMessageIds}, ${id}::uuid)`,
});

/** Claim one unread message before releasing it or moving it to a sibling. */
export async function removeUnread(tx: Executor, run: Pick<AgentRun, "id" | "orgId">, messageId: string) {
  const released = await tx
    .update(agentRuns)
    .set({
      ...withoutInboxMessage(messageId),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(agentRuns.id, run.id),
        eq(agentRuns.orgId, run.orgId),
        inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]),
        sql`(${messageId}::uuid = any(${agentRuns.pendingMessageIds}) or ${messageId}::uuid = any(${agentRuns.afterMessageIds}))`,
      ),
    )
    .returning({ id: agentRuns.id });
  return released.length > 0;
}

/**
 * A message that went into the run's task (either `pending_message_ids` or `after_message_ids`) but isn't for its
 * agent (`isMessageForSomeoneElse`, docs/adr/doug-0091-steer-like-lab.md): out of its inbox while still unread, and
 * out of the message's `steeredRunIds`, so nothing reads it as sent to that run (a reload's receipts, who wrote into
 * the run, the router's history). False: read already, or the run no longer takes messages.
 */
export async function releaseFromRun(
  db: Database,
  run: Pick<AgentRun, "id" | "orgId">,
  message: { id: string; createdAt: Date },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (!(await removeUnread(tx, run, message.id))) return false;
    const runs = sql`coalesce(${messages.meta}->'steeredRunIds', '[]'::jsonb) - ${run.id}::text`;
    await tx
      .update(messages)
      .set({
        meta: sql`case when jsonb_array_length(${runs}) = 0 then ${messages.meta} - 'steeredRunIds'
          else jsonb_set(${messages.meta}, '{steeredRunIds}', ${runs}) end`,
      })
      .where(and(eq(messages.orgId, run.orgId), eq(messages.id, message.id), sentSince(message)));
    return true;
  });
}

/** Bounds a statement on one message to its month's partition (its date in the app is the database's, cut to ms). */
export const sentSince = (message: { createdAt: Date }) =>
  gte(messages.createdAt, new Date(message.createdAt.getTime() - 1000));

/**
 * Marks a message whose triage is under way (`meta.triage`, ADR 0112 addendum of 2026-11-19): a run's step waits for
 * it a moment (`takeInbox`, `unreadNow` with `awaitTriage`) instead of reading first what may be for someone else. Cleared
 * when the judge answers.
 */
export async function markTriage(db: Executor, message: Pick<Message, "id" | "orgId" | "createdAt">, on: boolean) {
  await db
    .update(messages)
    .set({ meta: on ? sql`${messages.meta} || '{"triage":true}'::jsonb` : sql`${messages.meta} - 'triage'` })
    .where(and(eq(messages.orgId, message.orgId), eq(messages.id, message.id), sentSince(message)));
}

/**
 * How long a run waits at most for the triage of a message in its inbox (`markTriage`, ADR 0112 addendum of
 * 2026-11-19), counted from the message's send: it may be for someone else (`releaseFromRun`), and a step that took it
 * first would answer it. The judge answers in about a second; past this, the run reads it as before.
 */
export const TRIAGE_GRACE_MS = 2_000;
const TRIAGE_POLL_MS = 150;

/**
 * SQL, read beside a run's inbox: one of its messages is under triage (`meta.triage`), sent less than
 * `TRIAGE_GRACE_MS` ago on the database's clock (a triage that never ended holds nothing longer).
 */
const underTriage = sql<boolean>`exists (select 1 from ${messages} tm where tm.org_id = ${agentRuns.orgId}
  and tm.id = any(${agentRuns.pendingMessageIds}) and tm.meta ? 'triage'
  and tm.created_at > clock_timestamp() - ${`${TRIAGE_GRACE_MS} milliseconds`}::interval)`;

/**
 * Takes the run's unread messages (the inbox is emptied): the executor reads them, or hands them on. What waits for
 * after the task (`afterMessageIds`) stays: only an ending hands it on. `awaitTriage`: while one of them is under
 * triage, it waits for it (at most `TRIAGE_GRACE_MS`), in the same read, so nothing under triage costs no statement.
 */
export async function takeInbox(
  db: Executor,
  runId: string,
  options: { awaitTriage?: boolean } = { awaitTriage: true },
): Promise<string[]> {
  return (await claimInbox(db, runId, options, false)) ?? [];
}

/** A turn checks cancellation under the same lock as its inbox. A canceled run
 * leaves its messages for redispatch even if it stopped while waiting for triage. */
export function takeTurnInbox(db: Executor, runId: string, options: { awaitTriage?: boolean } = {}) {
  return claimInbox(db, runId, options, true);
}

async function claimInbox(
  db: Executor,
  runId: string,
  options: { awaitTriage?: boolean },
  checkCanceled: boolean,
): Promise<string[] | null> {
  const deadline = Date.now() + TRIAGE_GRACE_MS;
  const canceled = checkCanceled ? sql`status = 'canceled'` : sql`false`;
  for (;;) {
    // A second reader sees the cleared row or a later append. Never rewrite an empty inbox.
    const triaging = options.awaitTriage && Date.now() < deadline ? underTriage : sql`false`;
    const [batch] = rowsOf<{ ids: string[] | null; canceled: boolean }>(
      await db.execute(sql`
      with inbox as (
        select id, pending_message_ids as pending, ${triaging} as waiting, ${canceled} as canceled
        from ${agentRuns} where id = ${runId}::uuid for update
      ), taken as (
        update ${agentRuns} set pending_message_ids = '{}'::uuid[]
        from inbox where ${agentRuns.id} = inbox.id and not inbox.waiting and not inbox.canceled and cardinality(inbox.pending) > 0
        returning to_jsonb(inbox.pending) as ids
      )
      select ids, false as canceled from taken union all select null::jsonb, canceled from inbox where waiting or canceled
    `),
    );
    if (batch?.canceled) return null;
    if (batch?.ids !== null) return batch?.ids ?? [];
    await Bun.sleep(TRIAGE_POLL_MS);
  }
}

/**
 * The run's unread messages as they are now, without taking them. `awaitTriage`: once none is under triage (at most
 * `TRIAGE_GRACE_MS`), in the same read.
 */
export async function unreadNow(db: Executor, runId: string, options: { awaitTriage?: boolean } = {}) {
  return (await inboxNow(db, runId, options)).pending;
}

/** Read the current report destination and remaining messages in one snapshot. */
export async function inboxNow(db: Executor, runId: string, options: { awaitTriage?: boolean } = {}) {
  const deadline = Date.now() + TRIAGE_GRACE_MS;
  for (;;) {
    const [row] = await db
      .select({
        pending: agentRuns.pendingMessageIds,
        workId: agentRuns.workId,
        triaging: options.awaitTriage ? underTriage : sql`false`,
      })
      .from(agentRuns)
      .where(eq(agentRuns.id, runId));
    if (!row?.triaging || Date.now() >= deadline) return { pending: row?.pending ?? [], workId: row?.workId ?? null };
    await Bun.sleep(TRIAGE_POLL_MS);
  }
}

export type InboxRun = Pick<
  AgentRun,
  "id" | "orgId" | "agentId" | "channelId" | "threadRootId" | "triggerMessageId" | "replyInThread" | "trigger"
>;

/**
 * A run ended without reading some messages: they get a run of their own (the last person's
 * message is its trigger; it reads the conversation, so the earlier ones too), or join the agent's run already
 * active there. `exclude`: messages that need no answer (the one that asked it to stop). The app
 * hears `agent.run.redispatched`.
 * Returns the run that took them, or null when there was nothing to hand on.
 */
export async function releaseInbox(
  db: Database,
  pubsub: PubSub | undefined,
  run: InboxRun,
  options: { reason: ReleaseReason; exclude?: string[] },
): Promise<{ runId: string; messageIds: string[] } | null> {
  const taken = await takeToHandOn(db, run).catch(() => [] as string[]);
  return handOn(db, pubsub, run, taken, options);
}

/**
 * Some messages queued on a run that holds them (`holdsMessages`: it waits on an approval, a secret, a
 * mission's decision) leave its inbox and get a run of their own, like an ending's (`releaseInbox`): the
 * agent answers now, the held run still waits for its decision. Those no longer queued there (read, or
 * already handed on) are left alone.
 */
export async function handOnMessages(
  db: Database,
  pubsub: PubSub | undefined,
  run: InboxRun,
  messageIds: string[],
): Promise<{ runId: string; messageIds: string[] } | null> {
  if (messageIds.length === 0) return null;
  const taken = await takeToHandOn(db, run, messageIds);
  return handOn(db, pubsub, run, taken, { reason: "held" });
}

/**
 * Takes unread messages out of a run's inbox (all of them, or those of `only` still there) to hand them on. All of
 * them takes what waits for after its task too (`afterMessageIds`): an ending's hand-off. A question or note from
 * another agent among them is no longer this run's to answer: its row waits on no run until the run that takes it
 * adopts it (`handOn`), and past its deadline it expires (ADR 0095).
 */
async function takeToHandOn(db: Database, run: Pick<AgentRun, "id" | "orgId">, only?: string[], guard?: SQL) {
  return db.transaction(async (tx) => {
    const match = and(eq(agentRuns.id, run.id), eq(agentRuns.orgId, run.orgId), guard);
    const [row] = await tx
      .select({ pending: agentRuns.pendingMessageIds, after: agentRuns.afterMessageIds })
      .from(agentRuns)
      .where(match)
      .for("update");
    if (!row) return [];
    const wanted = only && new Set(only);
    const all = [...new Set([...row.pending, ...row.after])];
    const ids = wanted ? all.filter((id) => wanted.has(id)) : all;
    if (ids.length === 0) return [];
    const remaining = (queue: string[]) => (wanted ? queue.filter((id) => !wanted.has(id)) : []);
    await tx
      .update(agentRuns)
      .set({ pendingMessageIds: remaining(row.pending), afterMessageIds: remaining(row.after) })
      .where(match);
    await tx
      .update(agentConsultations)
      .set({ targetRunId: null })
      .where(
        and(
          eq(agentConsultations.orgId, run.orgId),
          inArray(agentConsultations.messageId, ids),
          eq(agentConsultations.targetRunId, run.id),
          eq(agentConsultations.status, "open"),
        ),
      );
    return ids;
  });
}

const heldInbox = preparedFor((db) =>
  db
    .select({
      ...runStateColumns,
      transcript: sql<AgentRun["transcript"]>`case when ${agentRuns.status} = 'waiting_input'
      then ${transcriptKeys("pending", "waitingForBrain")} end`,
    })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.id, sql.placeholder("id")),
        inArray(agentRuns.status, ["waiting_input", "waiting_approval"]),
        sql`cardinality(${agentRuns.pendingMessageIds}) + cardinality(${agentRuns.afterMessageIds}) > 0`,
      ),
    )
    .prepare("held_inbox"),
);

/**
 * The run just paused on something a message can't move (`holdsMessages`): what it hadn't read yet gets
 * a run of its own instead of waiting behind the decision. A no-op for any other pause. What was passed on to its
 * background work stays: the work reads it once the decision comes, or its end takes it (`endWork`).
 */
export async function releaseHeldInbox(db: Database, pubsub: PubSub | undefined, runId: string) {
  const [row] = await heldInbox(db).execute({ id: runId });
  if (!row || !(await holdsMessages(db, row))) return null;
  const ids = [...row.pendingMessageIds, ...row.afterMessageIds];
  const kept = new Set(row.workId ? await passedOnTo(db, row.orgId, row.workId, ids) : []);
  // Only release the ids just classified. A new steer for the work can arrive during the lookup.
  return handOnMessages(
    db,
    pubsub,
    row,
    ids.filter((id) => !kept.has(id)),
  );
}

/** Of these messages, the ones passed on to that background work with `steer_work` (`meta.steeredWorkIds`). */
export async function passedOnTo(db: Executor, orgId: string, workId: string, ids: string[]) {
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.orgId, orgId),
        inArray(messages.id, ids),
        sql`${messages.meta}->'steeredWorkIds' ? ${workId}::text`,
      ),
    );
  return rows.map((m) => m.id);
}

export type SiblingRef = Pick<
  AgentRun,
  "id" | "orgId" | "agentId" | "channelId" | "threadRootId" | "triggerMessageId"
> &
  Partial<Pick<AgentRun, "replyInThread" | "createdAt">>;

/**
 * What this agent's other runs in the same conversation still wait on (a person's approval). A run waiting
 * on a decision takes no new message (`holdsMessages`: the decision may take hours), so a message sent
 * meanwhile gets a run of its own: it must know what is already asked, so it neither asks for it again nor
 * restates it; and the held run, once it resumes, must know what its sibling asked meanwhile. The
 * conversation is the one `startOrJoinRun` finds a run by: its thread (a run asked in the main timeline
 * also answers the replies under its trigger), plus the main timeline for a run asked there.
 */
export async function heldHere(db: Executor, run: SiblingRef): Promise<string | null> {
  return (await siblingContext(db, run, "approvals")).held;
}

export const MAX_PARALLEL_RUNS = 3;

export type SiblingHeader = Pick<
  AgentRun,
  "id" | "orgId" | "channelId" | "agentId" | "triggerMessageId" | "createdAt" | "background" | "status" | "transcript"
> & { task?: string | null };

export const siblingColumns = (tasksOnly = sql`false`) => ({
  id: agentRuns.id,
  orgId: agentRuns.orgId,
  channelId: agentRuns.channelId,
  agentId: agentRuns.agentId,
  triggerMessageId: agentRuns.triggerMessageId,
  createdAt: agentRuns.createdAt,
  background: agentRuns.background,
  status: agentRuns.status,
  // The prompt only needs requests. Full headers keep unresolved calls without their completed siblings.
  transcript: sql<Record<string, unknown> | null>`case
          when ${agentRuns.background} or ${agentRuns.status} = 'waiting_approval' then null
          when ${agentRuns.status} = 'waiting_input' and not ${tasksOnly} then (
            select jsonb_build_object('request', t.request, 'waitingForBrain', t."waitingForBrain",
              'pending',jsonb_build_object('calls',jsonb_path_query_array(t.pending,
                '$.calls[*] ? (!exists(@.result) || @.result == null)')))
            from jsonb_to_record(${agentRuns.transcript}) t(request jsonb, "waitingForBrain" jsonb, pending jsonb))
          else ${transcriptKeys("request")} end`,
});

/**
 * The agent's other active runs in this run's conversation, read in one statement: `held`, what they wait on a
 * person's decision for (`heldHere`'s block), and `runs`, their headers in this channel, oldest first, which
 * parallel work reads (`alongsideHere`, docs/adr/doug-0038-parallel-work.md). One statement for both: the context
 * pays for the conversation's other runs once. Only the first three reachable tasks carry a `task` field.
 * The prompt asks for those alone. The header view fills up to twenty slots with the remaining runs.
 */
export function othersHere(db: Executor, run: SiblingRef, selection: "headers" | "tasks" = "headers") {
  return siblingContext(db, run, selection);
}

type Card = Pick<typeof approvals.$inferSelect, "title" | "params" | "status">;

function siblingQueries(db: Database, includeRuns: boolean) {
  const org = sql.placeholder("orgId");
  const agent = sql.placeholder("agentId");
  const channel = sql.placeholder("channelId");
  const root = sql.placeholder("threadRootId");
  const main = sql`${sql.placeholder("main")}::boolean`;
  const id = sql`${sql.placeholder("id")}::uuid`;
  const at = sql`${sql.placeholder("at")}::timestamptz`;
  const instant = runInstant(at, id, sql`${org}`, sql`${channel}`);
  const local = sql`(thread_root_id = ${root} or (${main} and ${inChannelRun(sql`${agentRuns}`)}))
    and (${at} is null or ${inSessionOf(sql`${agentRuns}`, instant, id)})`;
  // A consultation may ask in a different channel. The posted card, not the agents' private DM,
  // determines the visible thread and session. Before posting, use the request's root and instant.
  const postedHere = sql`(${approvals.threadRootId} = ${root} or
    case when ${main} then ${messages.threadId} is null else ${messages.threadId} = ${root} end)
    and (${at} is null or ${messages.threadId} is not null or ${sameSessionAt(
      sql`${approvals}`,
      sql`coalesce(${messages.createdAt}, ${approvals.createdAt})`,
      sql`coalesce(${messages.agentRunId}, ${approvals.runId})`,
      instant,
      id,
    )})`;
  const active = sql`with active as (
    select id, created_at, status, background, channel_id from ${agentRuns}
    where org_id = ${org} and agent_id = ${agent} and id <> ${id}
      and ${includeRuns ? inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]) : inArray(agentRuns.status, ["waiting_input", "waiting_approval"])}
      and (channel_id <> ${channel} or (${local})))`;
  const cards = sql`select ${approvals.title}, ${approvals.params}, ${approvals.status}, ${approvals.createdAt}, ${approvals.id}
    from active join ${approvals} on ${approvals.runId} = active.id
    left join ${messages} on active.channel_id <> ${channel} and ${messages.id} = ${approvals.messageId}
      and ${messages.orgId} = ${approvals.orgId} and ${messages.channelId} = ${approvals.channelId}
    where active.status in ('waiting_approval','waiting_input')
      and ${approvals.orgId} = ${org} and ${approvals.agentId} = ${agent} and ${approvals.channelId} = ${channel}
      and (active.channel_id = ${channel} or (${postedHere}))
      and (${approvals.status} = 'pending' or (${approvals.status} = 'approved'
        and ${approvals.result} is null and ${approvals.runAt} is null))
    order by ${approvals.createdAt}, ${approvals.id} limit 10`;
  if (!includeRuns) return prepareSql(db, "sibling_approvals", sql`${active} ${cards}`);
  // Decide which tasks can take messages before either limit. Never let a long
  // sequence of blocked waits crowd out the first three reachable tasks. Materialize those IDs once per read.
  // OFFSET 0 keeps the wait check above the sort so a full prefix stops further transcript reads.
  const tasksOnly = sql`${sql.placeholder("tasksOnly")}::boolean`;
  const tasks = sql`select a.id from (
    select id,status,created_at from active where channel_id=${channel} and not background
      and status <> 'waiting_approval' order by created_at,id offset 0
    ) a where case when a.status='waiting_input' then not exists (
      select 1 from ${agentRuns} r where r.id=a.id and ${holdsSibling(sql`r.org_id`, sql`r.id`, sql`r.transcript`)})
    else true end order by a.created_at,a.id limit ${MAX_PARALLEL_RUNS}`;
  const { transcript, ...header } = siblingColumns(tasksOnly);
  // A letter or digit before the first '<' survives both trimming and note removal.
  // Leave ambiguous requests to taskText. Project once to avoid decompressing a large history again.
  const hasText = sql`jsonb_typeof(p.data->'request')='string'
    and (p.data->>'request') collate "C" ~ '^[^<]*[[:alnum:]]'`;
  return db
    .select({
      run: { ...header, transcript: sql<Record<string, unknown> | null>`p.data` },
      task: sql<boolean>`picked.task`,
      body: sql<string | null>`case when picked.task and (${hasText}) is not true then (select m.body from ${messages} m
        where m.org_id=${org} and m.id=${agentRuns.triggerMessageId} limit 1) end`,
      title: sql<string | null>`picked.title`,
      params: sql<Card["params"]>`picked.params`,
      status: sql<Card["status"]>`picked.status`,
    })
    .from(sql`(${active}, tasks as materialized (${tasks})
      select c.*, null::uuid as run_id,false as task from (${cards}) c
      union all
      (select null,null,null,a.created_at,a.id,a.id,t.id is not null
       from active a left join tasks t on t.id=a.id
       where a.channel_id=${channel} and (not ${tasksOnly} or t.id is not null)
       order by (t.id is null), (a.background or a.status='waiting_approval'),a.created_at,a.id limit 20)) picked`)
    .leftJoin(agentRuns, eq(agentRuns.id, sql`picked.run_id`))
    .leftJoin(sql`lateral (select ${transcript} as data offset 0) p`, sql`true`)
    .orderBy(sql`picked.created_at, picked.id`)
    .prepare("sibling_context");
}

const siblingRead = preparedFor((db) => siblingQueries(db, true));
const approvalRead = preparedFor((db) => siblingQueries(db, false));

async function siblingContext(db: Executor, run: SiblingRef, selection: "approvals" | "headers" | "tasks") {
  const args = {
    ...run,
    tasksOnly: selection === "tasks",
    main: !replyThreadOf(run),
    at: run.createdAt?.toISOString() ?? null,
  };
  const runs: SiblingHeader[] = [];
  const held: Card[] = [];
  const result = await (selection === "approvals" ? approvalRead : siblingRead)(db).execute(args);
  for (const { run: header, task, body, title, params, status } of rowsOf<
    Card & { run?: SiblingHeader | null; task?: boolean; body: string | null }
  >(result)) {
    if (header?.id) {
      if (task) header.task = taskText(header.transcript?.request, body);
      runs.push(header);
    } else if (title !== null) held.push({ title, params, status });
  }
  if (held.length === 0) return { held: null, runs };
  const lines = held.map((r) => {
    const params = Object.entries(scalarParams(r.params ?? {}))
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    const turn = r.status === "approved" ? " [approved, runs once what was asked before it is done]" : "";
    return `- ${r.title}${params ? ` (${params})` : ""}${turn}`;
  });
  return {
    held: [
      "# Already waiting for approval here",
      "Another run of yours in this conversation asked for these and waits for a person's decision; it carries on by itself once decided and says how it went:",
      ...lines,
      "Don't ask for them again, don't do them yourself and don't repeat their status: answer only what is new.",
    ].join("\n"),
    runs,
  };
}

// Check the largest instants first. ORDER BY seq would be wrong for concurrent
// writers. OFFSET 0 keeps the JSON test above the sort, off old tool results.
const pauseRead = preparedFor((db) =>
  prepareSql(
    db,
    "inbox_pause",
    sql`
    select p.created_at::text as at, w.id as work, w.requested_by_user_id as asker
    from (select created_at, data from ${agentRunSteps}
      where run_id=${sql.placeholder("id")} and org_id=${sql.placeholder("orgId")}
      order by created_at desc offset 0) p
    left join ${agentWorks} w on w.org_id=${sql.placeholder("orgId")} and w.id=${sql.placeholder("workId")}
    where not (p.data ? 'redispatchedMessageIds') order by p.created_at desc limit 1`,
  ),
);

// Keep the two index ranges separate. A message handed on after the pause
// may have been written before it. A reply can itself be another run's trigger.
const catchUpPage = preparedFor((db) => {
  const org = sql`${sql.placeholder("orgId")}::uuid`;
  const agent = sql`${sql.placeholder("agentId")}::uuid`;
  const channel = sql`${sql.placeholder("channelId")}::uuid`;
  const id = sql`${sql.placeholder("id")}::uuid`;
  const since = sql`${sql.placeholder("since")}::timestamptz`;
  const at = runInstant(sql`${sql.placeholder("at")}::timestamptz`, id, org, channel);
  const local = sql`select id, created_at from ${messages} where org_id=${org} and channel_id=${channel} and deleted_at is null
    and (thread_id=${sql.placeholder("threadRootId")} or (${sql.placeholder("main")}::boolean and ${mainTimelineSql()}))
    and (created_at,id) > (${sql.placeholder("cursor")}::timestamptz,${sql.placeholder("last")}::uuid)`;
  const bound = sql`order by created_at,id limit ${sql.placeholder("size")}`;
  return prepareSql(
    db,
    "inbox_catch_up",
    sql`
    with page as (
      (${local} and author_agent_id=${agent} and agent_run_id<>${id} and created_at>${since}
        and (select ${inSessionOf(sql`r`, at, id)} from ${agentRuns} r
          where r.id=${messages.agentRunId} and r.org_id=${org}) ${bound})
      union
      (${local} and id in (select r.trigger_message_id from ${agentRuns} r
        where r.org_id=${org} and r.channel_id=${channel} and r.agent_id=${agent} and r.id<>${id}
          and r.created_at>${since} and ${inSessionOf(sql`r`, at, id)}) ${bound})
      ${bound})
    select p.id,p.created_at::text as at,
      case when ${sql.placeholder("work")}::uuid is null then m.body end as body,
      m.agent_run_id as "runId",m.author_user_id as "userId",
      a.name as agent,u.name as person from page p
    join ${messages} m on m.id=p.id and m.created_at=p.created_at and m.org_id=${org}
    left join ${agents} a on a.id=m.author_agent_id left join ${users} u on u.id=m.author_user_id
    order by p.created_at,p.id`,
  );
});

// Match the exact partition key and source again. A deletion between the
// two reads can only remove a line. Never load a whole page of long bodies.
const workReplies = preparedFor((db) =>
  prepareSql(
    db,
    "inbox_work_replies",
    sql`
  select m.body,p.agent,p.person from jsonb_to_recordset(${sql.placeholder("rows")}::jsonb)
    p(id uuid, at timestamptz, agent text, person text, "runId" uuid, "userId" text)
  cross join lateral (select body from ${messages} where id=p.id and created_at=p.at
    and org_id=${sql.placeholder("orgId")} and channel_id=${sql.placeholder("channelId")} and deleted_at is null
    and agent_run_id is not distinct from p."runId" and author_user_id is not distinct from p."userId" limit 1) m
  order by p.at,p.id`,
  ),
);

type CatchUp = {
  id: string;
  body: string | null;
  at: string;
  person: string | null;
  agent: string | null;
  userId: string | null;
  runId: string | null;
};

/** What sibling runs said or still wait on since the pause, so a resumed task doesn't answer twice. */
export async function whileHeld(
  db: Executor,
  run: SiblingRef & Pick<AgentRun, "workId" | "createdAt" | "replyInThread">,
): Promise<string | null> {
  const [pause] = rowsOf<{ at: string; work: string | null; asker: string | null }>(
    await pauseRead(db).execute({ ...run }),
  );
  if (!pause) return null;
  // Count visible lines, not raw candidates. Work reads only its asker's words
  // and replies. Resolve delegated messages through the same authority walk.
  const allowed = new Map<string, boolean>();
  const lines: string[] = [];
  const args = {
    ...run,
    main: !replyThreadOf(run),
    at: run.createdAt.toISOString(),
    since: pause.at,
    cursor: "-infinity",
    last: run.id,
    work: pause.work,
    size: pause.work ? 32 : 10,
  };
  function append(rows: Pick<CatchUp, "agent" | "person" | "body">[]) {
    for (const m of rows) {
      const text = m.body && cutText(stripSentinel(m.body), 1500);
      if (text) lines.push(m.agent ? `[You, in another run]: ${text}` : `[${m.person ?? "Someone"}]: ${text}`);
      if (lines.length === 10) break;
    }
  }
  while (lines.length < 10) {
    const page = rowsOf<CatchUp>(await catchUpPage(db).execute(args));
    const last = page.at(-1);
    if (!last) break;
    const more = page.length === args.size;
    if (pause.work) {
      const ids = new Set(page.flatMap((m) => (m.agent && m.runId && !allowed.has(m.runId) ? [m.runId] : [])));
      await Promise.all(
        [...ids].map(async (id) => {
          allowed.set(id, (await runAuthorityById(db, run.orgId, id)).personId === pause.asker);
        }),
      );
      const keep = page.filter((m) => (m.agent ? m.runId && allowed.get(m.runId) : m.userId === pause.asker));
      for (let i = 0; i < keep.length && lines.length < 10; i += 10) {
        append(rowsOf(await workReplies(db).execute({ ...run, rows: JSON.stringify(keep.slice(i, i + 10)) })));
      }
      // Widen only the metadata read when a whole page belonged to other people.
      args.size = keep.length ? 32 : 192;
    } else append(page);
    if (!more) break;
    args.cursor = last.at;
    args.last = last.id;
  }
  const pending = await heldHere(db, run);
  if (lines.length === 0 && !pending) return null;
  return [
    ...(lines.length > 0
      ? [
          "While you waited, the conversation went on (another run of yours answered these; don't answer them again):",
          ...lines,
        ]
      : []),
    ...(pending ? [pending] : []),
    "Don't redo or restate what another run of yours did or still waits on. Carry on with what is left of your own task, and say what your waiting call changed.",
  ].join("\n\n");
}

/** Messages taken from a run's inbox go on: to a run of their own, or the agent's run already active there. */
async function handOn(
  db: Database,
  pubsub: PubSub | undefined,
  run: InboxRun,
  taken: string[],
  options: { reason: ReleaseReason; exclude?: string[] },
): Promise<{ runId: string; messageIds: string[] } | null> {
  const ids = taken.filter((id) => !options.exclude?.includes(id));
  if (ids.length === 0) return null;
  // An archived (or deleted) agent answers nobody: a run of its own would only fail, so what it was sent is dropped,
  // and any open consultation waiting on those messages closes immediately with a structured failure note (ADR doug-0090).
  const [agent] = await db.select({ archivedAt: agents.archivedAt }).from(agents).where(eq(agents.id, run.agentId));
  if (!agent || agent.archivedAt) {
    const { failDroppedConsultations } = await import("./consultations");
    await failDroppedConsultations({ db, pubsub }, run.orgId, ids, "agent_archived").catch(() => {});
    return null;
  }
  const [channel] = await db
    .select({ kind: channels.kind, dmKey: channels.dmKey })
    .from(channels)
    .where(eq(channels.id, run.channelId));
  const betweenAgents = Boolean(channel && isAgentOnlyDm(channel));
  const droppedIds: string[] = [];
  const delivery = await db.transaction(async (tx) => {
    // Between agents, a colleague's result the run didn't read is already in the answer it owes (`handBack`): no run
    // starts to read it.
    const rows = (
      await tx
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.orgId, run.orgId),
            inArray(messages.id, ids),
            isNull(messages.deletedAt),
            // Lock before testing the state. A worker can take an ask, or a sweep can close it,
            // between taking this inbox and starting the next run. Ordinary messages have no such row.
            sql`not exists (select 1 from (
            select c.status, c.target_run_id from ${agentConsultations} c
            where c.org_id = ${run.orgId} and c.message_id = ${messages.id} and c.target_agent_id = ${run.agentId}
            for update
          ) locked where locked.status <> 'open' or locked.target_run_id is not null)`,
          ),
        )
        .orderBy(asc(messages.createdAt))
    ).filter((m) => !(betweenAgents && (m.meta.notice as { kind?: unknown } | undefined)?.kind === "consult_reply"));
    // The trigger: the last person's message, else the last notice (a routine's report, another agent's
    // answer: events the agent must act on), else another agent's call. The agent's own fast reply
    // (talker) and what reports on its own run (`SELF_REPORT_NOTICES`) are context only: neither starts a run by
    // itself, and alone they wait in the conversation for its next turn.
    const aboutItself = (m: Message) =>
      Boolean(m.meta.talker) ||
      SELF_REPORT_NOTICES.includes((m.meta.notice as { kind?: unknown } | undefined)?.kind as NoticeKind);
    const callers = rows.filter((m) => !aboutItself(m));
    const last =
      callers.filter((m) => m.authorType === "person").at(-1) ??
      callers.filter((m) => m.meta.notice).at(-1) ??
      callers.at(-1);
    if (!last) return null;
    const trigger = await triggerFor(tx, run, last);
    // A question or note from another agent is answered by the run that has it now (ADR 0095).
    const adopt = (runId: string, messageIds: string[]) =>
      tx
        .update(agentConsultations)
        .set({ targetRunId: runId })
        .where(
          and(
            eq(agentConsultations.orgId, run.orgId),
            eq(agentConsultations.targetAgentId, run.agentId),
            inArray(agentConsultations.messageId, messageIds),
            isNull(agentConsultations.targetRunId),
            eq(agentConsultations.status, "open"),
          ),
        );
    // Where the run answered (ADR 0214 / 0261): what it took goes on there.
    const out = await startOrJoinRun(tx, last, run.agentId, trigger, { after: run });
    if (!out) return { started: null, rows };
    const taker = "created" in out ? out.created.id : out.joined;
    // A new run that answers under the message that asked (ADR 0214 / 0261) reads that thread, not the main timeline.
    const thread = "created" in out && out.created.replyInThread ? out.created.threadRootId : null;
    const taken = [last.id];
    for (const m of rows) {
      if (m.id === last.id) continue;
      // One that may not reach the run that took them (a routine's report next to a person's message,
      // ADR 0053 §4) goes its own way.
      if (!(await mayJoin(tx, m, taker))) {
        if (aboutItself(m)) continue;
        const own = await startOrJoinRun(tx, m, run.agentId, await triggerFor(tx, run, m), { after: run });
        if (own) await adopt("created" in own ? own.created.id : own.joined, [m.id]);
        else droppedIds.push(m.id);
        continue;
      }
      // Joined a run that already read its context: the rest go to it too. A new run reads them in its conversation,
      // but for what it took from outside the thread it answers in: that comes to its inbox.
      if ("joined" in out || (thread && m.id !== thread && m.threadId !== thread)) await queueOnRun(tx, taker, m.id);
      taken.push(m.id);
    }
    await adopt(taker, taken);
    return { started: out, rows };
  });
  if (!delivery) return null;
  const { started, rows } = delivery;
  if (!started) {
    const { failDroppedConsultations } = await import("./consultations");
    await failDroppedConsultations(
      { db, pubsub },
      run.orgId,
      rows.map((m) => m.id),
      "could_not_start",
    ).catch(() => {});
    return null;
  }
  if (droppedIds.length > 0) {
    const { failDroppedConsultations } = await import("./consultations");
    await failDroppedConsultations({ db, pubsub }, run.orgId, droppedIds, "could_not_start").catch(() => {});
  }
  const newRunId = "created" in started ? started.created.id : started.joined;
  const messageIds = rows.map((m) => m.id);
  await addRunStep(db, run, "context", {
    redispatchedMessageIds: messageIds,
    reason: options.reason,
    toRunId: newRunId,
  }).catch(() => undefined);
  const threadId = replyThreadOf(run);
  await publishChannelEvent(pubsub, {
    type: "agent.run.redispatched",
    channelId: run.channelId,
    threadId,
    agentId: run.agentId,
    runId: run.id,
    newRunId,
    messageIds,
  });
  if ("created" in started) {
    await publishChannelEvent(pubsub, {
      type: "agent.thinking",
      channelId: run.channelId,
      threadId: replyThreadOf(started.created),
      agentId: run.agentId,
      runId: newRunId,
    });
  }
  return { runId: newRunId, messageIds };
}

/**
 * The trigger of the run a handed-on message starts (ADR 0053 §10): it matches the message, never the run
 * that ended. A person's message in a DM is `dm`; a person's message or a notice elsewhere is `mention`
 * (it was sent to this agent: it must answer, never pass as a router pick would). Another agent's message
 * keeps how the ended run was called.
 */
export async function triggerFor(
  db: Executor,
  run: Pick<AgentRun, "channelId" | "trigger">,
  message: Pick<Message, "authorType" | "meta" | "channelId">,
): Promise<RunTrigger> {
  if (message.authorType === "person") {
    const [channel] = await db.select({ kind: channels.kind }).from(channels).where(eq(channels.id, message.channelId));
    return channel?.kind === "dm" ? "dm" : "mention";
  }
  if (message.meta.notice) return "mention";
  return run.trigger;
}

/** How long an ended run's unread messages are left to the path that ended it before the sweeper takes them. */
export const INBOX_SWEEP_GRACE_MS = 30_000;
/**
 * A run that ended longer ago than this is stale: its unread messages are only emptied, never answered
 * now (inboxes left from before delivery existed woke agents on requests days old).
 */
export const INBOX_SWEEP_MAX_AGE_MS = 60 * 60_000;

// The selection and the later claim must enforce the same time boundaries.
function sweepWindow(cutoff: string | SQL, before: string | SQL) {
  // Match the partial index. Never transfer transcripts just to clear stale queues.
  // Lock the bounded batch before clearing, so concurrent sweeps cannot count the same stale row.
  const ended = sql`status in ('done','failed','canceled')
    and cardinality(pending_message_ids) + cardinality(after_message_ids) > 0
    and coalesce(finished_at,updated_at) < ${cutoff}::timestamptz`;
  const stale = sql`coalesce(finished_at,updated_at) < ${before}::timestamptz`;
  return { ended, stale };
}

const sweepRead = preparedFor((db) => {
  const { ended, stale } = sweepWindow(sql`${sql.placeholder("cutoff")}`, sql`${sql.placeholder("before")}`);
  return prepareSql(
    db,
    "inbox_sweep",
    sql`
    with candidates as materialized (
      select id, org_id as "orgId", agent_id as "agentId", channel_id as "channelId",
        thread_root_id as "threadRootId", trigger_message_id as "triggerMessageId",
        reply_in_thread as "replyInThread", trigger, updated_at, ${stale} as stale
      from ${agentRuns} where ${ended}
      order by updated_at,id limit ${sql.placeholder("limit")} for update skip locked
    ), cleared as (
      update ${agentRuns} r set pending_message_ids='{}', after_message_ids='{}'
      from candidates c where c.stale and r.id=c.id and r.org_id=c."orgId"
    )
    select * from candidates order by updated_at,id`,
  );
});

/**
 * Safety net: ended runs (done, failed, canceled) still holding unread messages, finished more
 * than `graceMs` ago (whatever ended them didn't hand them on: a crash between the end and the
 * release, or a path that ends runs without it), are released; ones that ended more than
 * `maxAgeMs` ago are only emptied. Idempotent: a released inbox is empty. Returns how many runs were swept.
 */
export async function sweepEndedInboxes(
  deps: { db: Database; pubsub?: PubSub },
  options: { now?: Date; graceMs?: number; maxAgeMs?: number; limit?: number } = {},
): Promise<number> {
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - (options.graceMs ?? INBOX_SWEEP_GRACE_MS)).toISOString();
  const before = new Date(now.getTime() - (options.maxAgeMs ?? INBOX_SWEEP_MAX_AGE_MS)).toISOString();
  const batch = rowsOf<InboxRun & { stale: boolean }>(
    await sweepRead(deps.db).execute({ cutoff, before, limit: options.limit ?? 100 }),
  );
  let swept = 0;
  for (const run of batch) {
    if (!run.stale) {
      // The selection lock ended with the statement. Check the state again when claiming the inbox.
      const { ended, stale } = sweepWindow(cutoff, before);
      const ids = await takeToHandOn(deps.db, run, undefined, sql`${ended} and not (${stale})`);
      if (!ids.length) continue;
      await handOn(deps.db, deps.pubsub, run, ids, { reason: "swept" });
    }
    swept++;
  }
  return swept;
}
