import {
  and,
  type Database,
  desc,
  type Executor,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  rowsOf,
  schema,
  sql,
} from "@dougbot/db";
import { audienceSql } from "./audience";
import { fromMeeting, messageRoot, personOfMessage, routinePostRun, runAuthorityById } from "./authority";
import { effectiveBusyMessageModeInTx } from "./busy-mode";
import { caches, cachesEnabled } from "./cache";
import { agentLineRank, frontOfLine } from "./computer-queue";
import { holdForMessage, sessionRunOfMeta } from "./conversation-sessions";
import { dmAgents, isAgentOnlyDm } from "./dms";
import { messageAt } from "./message-place";
import { getMessage, type Message } from "./messages";
import { enqueue } from "./outbox";
import { quotedRunId } from "./parallel-work";
import { portalTaskWaitsBehind } from "./portal-agent-work";
import { routineCreatorOf } from "./requester";
import { rightHandReaches } from "./right-hand";
import { holdsMessages } from "./run-hold";
import { ACTIVE_RUN_STATUSES, queueOnRun } from "./run-inbox";
import {
  type Arrival,
  inCurrentSession,
  isPanelSession,
  joinsRun,
  placeAfter,
  repliesInThreadSql,
  waitsOnUsage,
  workKeepsThread,
  workTakesPersonMessage,
} from "./run-scope";
import type { AgentRun } from "./runs";
import { holdOf, hopLimitReached, pauseStretch, personAskedLately, stretchOf, stretchStop } from "./stretch";
import { sharesWorkings } from "./workings";

const { agentConsultations, agents, agentWorks, channelMembers, channels, agentRuns, messages, outbox } = schema;

/** The outbox job that looks again at an agent's wake waiting outside any run (`StartRunOptions.park`). */
export const INBOX_JOB = "agent_inbox.deliver";

/** Default concurrent non-main-person-DM runs per agent (docs/adr/doug-0090-agent-handoff-contract.md). */
export const AGENT_TASK_LIMIT_DEFAULT = 4;

/** How often a parked wake looks whether its agent has left the computer's line. */
export const INBOX_LOOK_MS = 30_000;

/**
 * Each look keeps a parked question or note open at least this long: well past the next look, and short enough that
 * one whose looks stopped expires and its asker hears it.
 */
const INBOX_KEEP_OPEN_MS = 5 * 60_000;

export type RunTrigger = AgentRun["trigger"];

export interface DispatchResult {
  runs: AgentRun[];
  /** Why nothing was started, when nothing was. */
  skipped?: "no_mentions" | "hop_limit" | "message_missing";
  /**
   * Mentioned agents dispatch couldn't wake (I5, I7): no longer in the conversation, archived, or only certain
   * people may talk to them and the person behind the message (nobody, for a run with none) isn't one.
   */
  dropped?: { agentId: string; handle: string; reason: "not_in_channel" | "audience" }[];
}

/** What starting a run on a message reads of it. */
type Trigger = Pick<
  Message,
  "id" | "orgId" | "channelId" | "threadId" | "hop" | "stretchId" | "authorAgentId" | "authorUserId" | "agentRunId"
> & { meta?: Message["meta"]; createdAt?: Date };

/**
 * Creates one `agent_run` per agent for a trigger message and enqueues its
 * execution, in the caller's transaction. Shared by every way agents wake up
 * (mentions, router, DMs, routines, webhooks, issues). Idempotent:
 * `(trigger_message_id, agent_id)` is unique and the execute job has a dedupe
 * key, so a redelivered event starts nothing twice.
 *
 * Callers decide WHO may run (eligibility, the depth backstop); this never grants anything.
 */
export async function createAgentRuns(
  tx: Executor,
  message: Trigger,
  agentIds: string[],
  trigger: RunTrigger,
  options: StartRunOptions = {},
): Promise<AgentRun[]> {
  const uniqueAgentIds = [...new Set(agentIds)];
  if (uniqueAgentIds.length === 0) return [];
  // Separate router workers can both find no active run before either inserts one. Serialize the
  // decision to start or join in this channel, before reading its runs (ADR 0029). A single lock also
  // covers workers that picked the same teammates in different orders.
  if (options.joinChannelRun) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`route:${message.channelId}`}))`);
  }
  if (uniqueAgentIds.length === 1) {
    const only = uniqueAgentIds[0];
    if (!only) return [];
    const started = await startOrJoinRun(tx, message, only, trigger, options);
    return started && "created" in started ? [started.created] : [];
  }
  return createAgentRunsBatch(tx, message, uniqueAgentIds, trigger, { ...options, several: true });
}

/**
 * Batched multi-agent dispatch path for `createAgentRuns`: reads channel metadata once, checks active runs in one
 * `inArray` query, locks all `task_limit` keys in sorted `unnest` order, checks task limits in one grouped query,
 * and inserts all `agent_runs` and `outbox` rows in multi-row statements.
 */
async function createAgentRunsBatch(
  tx: Executor,
  message: Trigger,
  agentIds: string[],
  trigger: RunTrigger,
  options: StartRunOptions,
): Promise<AgentRun[]> {
  const place = options.after ? placeAfter(options.after, message) : null;
  const threadRootId = place?.threadRootId ?? message.threadId ?? message.id;
  const main: Arrival | null =
    threadRootId !== message.id || place?.replyInThread
      ? null
      : place
        ? { main: "handed" }
        : {
            main: {
              userId: message.authorUserId,
              several: Boolean(options.several),
              tabLink: typeof message.meta?.tabLink === "string" ? message.meta.tabLink : null,
              panelSession: !message.threadId && isPanelSession(message.meta),
            },
          };
  const otherTab =
    !options.background && !message.threadId && sessionRunOfMeta(message.meta)
      ? await holdForMessage(tx, { ...message, threadId: null }, (anchorId) => [anchorId])
      : false;

  const [chan] = await tx
    .select({ kind: channels.kind, dmKey: channels.dmKey, replyInThreads: channels.replyInThreads })
    .from(channels)
    .where(and(eq(channels.orgId, message.orgId), eq(channels.id, message.channelId)));
  const isDm = chan?.kind === "dm";
  const isMainPersonDm = !options.background && !message.threadId && isDm && !isAgentOnlyDm(chan);
  const replyInThread =
    place?.replyInThread ??
    ((isPanelSession(message.meta) && !message.threadId) ||
      (!message.threadId && chan?.kind === "channel" && Boolean(chan.replyInThreads)));

  let remaining = agentIds;
  if (!options.background && !options.alongside && !otherTab) {
    const dm = isDm ? sql`true` : sql`false`;
    const waitingForComputer =
      !main || options.granted
        ? sql`false`
        : sql`(${agentRuns.status} = 'waiting_input' and (${agentRuns.waitingMachineId} is not null or ${waitsOnUsage(sql`${agentRuns}`)}) and not ${dm})`;
    const onMain = main && joinsRun(sql`${agentRuns}`, main);
    const allActive = await tx
      .select({
        id: agentRuns.id,
        orgId: agentRuns.orgId,
        agentId: agentRuns.agentId,
        status: agentRuns.status,
        triggerMessageId: agentRuns.triggerMessageId,
        waitingForComputer:
          onMain && message.hop >= 1 ? sql<boolean>`(${onMain} and ${waitingForComputer})` : sql<boolean>`false`,
        inLine: sql<boolean>`coalesce(${agentRuns.transcript}->'waitingForBrain'->>'code' = 'busy', false)`,
      })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.orgId, message.orgId),
          inArray(agentRuns.agentId, agentIds),
          eq(agentRuns.channelId, message.channelId),
          inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]),
          eq(agentRuns.background, false),
          inCurrentSession(sql`${agentRuns}`),
          message.authorUserId
            ? workTakesPersonMessage(sql`${agentRuns}`, message.authorUserId)
            : workKeepsThread(sql`${agentRuns}`),
          or(
            joinsRun(sql`${agentRuns}`, { thread: threadRootId }),
            onMain
              ? and(
                  onMain,
                  or(
                    dm,
                    options.joinChannelRun ? inArray(agentRuns.status, ["queued", "running"]) : undefined,
                    waitingForComputer,
                  ),
                )
              : undefined,
          ),
        ),
      )
      .orderBy(sql`${agentRuns.createdAt} desc`);

    if (allActive.length > 0) {
      const activeByAgent = new Map<string, typeof allActive>();
      for (const row of allActive) {
        const list = activeByAgent.get(row.agentId);
        if (!list) activeByAgent.set(row.agentId, [row]);
        else if (list.length < 10) list.push(row);
      }
      const quoted = message.meta ? await quotedRunId(tx, { orgId: message.orgId, meta: message.meta }) : null;
      let personAuthor: boolean | undefined;
      const isByPerson = async () => {
        if (personAuthor === undefined) personAuthor = await byPerson(tx, message);
        return personAuthor;
      };
      const nextRemaining: string[] = [];
      for (const agentId of agentIds) {
        const active = activeByAgent.get(agentId);
        if (!active || active.length === 0) {
          nextRemaining.push(agentId);
          continue;
        }
        let joined = false;
        for (const run of active) {
          if (
            run.triggerMessageId === message.id ||
            (await holdsMessages(tx, run, message.authorUserId, quoted === run.id)) ||
            !(await mayJoin(tx, message, run.id))
          )
            continue;
          const after =
            run.status === "running" &&
            message.meta?.steerNow !== true &&
            (message.meta?.queueAfter === true ||
              (await effectiveBusyMessageModeInTx(tx, message.orgId, agentId)) === "queue");
          if (!(await queueOnRun(tx, run.id, message.id, { after }))) break;
          if (run.waitingForComputer && message.hop >= 1) {
            await tx
              .update(agentRuns)
              .set({ hop: sql`greatest(${agentRuns.hop}, ${message.hop + 1})` })
              .where(eq(agentRuns.id, run.id));
          }
          if (run.inLine && !message.authorAgentId && message.hop === 0 && (await isByPerson()))
            await frontOfLine(tx, run, message.id);
          joined = true;
          break;
        }
        if (!joined) nextRemaining.push(agentId);
      }
      remaining = nextRemaining;
    }
  }

  const now = new Date();
  const parkedOutboxValues: (typeof outbox.$inferInsert)[] = [];

  if (
    remaining.length > 0 &&
    options.park &&
    message.authorAgentId &&
    message.hop >= 1 &&
    !options.granted &&
    !options.background
  ) {
    let askedLately: boolean | undefined;
    const personRecent = async () => {
      if (askedLately === undefined) askedLately = await personAskedLately(tx, message.orgId, stretchOf(message));
      return askedLately;
    };
    const nextRemaining: string[] = [];
    const runAt = new Date(now.getTime() + INBOX_LOOK_MS);
    for (const agentId of remaining) {
      const inLine = await agentLineRank(tx, message.orgId, agentId);
      if (inLine !== null && (inLine < 2 || !(await personRecent()))) {
        parkedOutboxValues.push({
          orgId: message.orgId,
          kind: INBOX_JOB,
          payload: {
            messageId: message.id,
            agentId,
            trigger,
            look: options.park,
            since: options.parkedSince ?? now.getTime(),
          },
          dedupeKey: `${INBOX_JOB}:${agentId}:${message.id}:${options.park}`,
          nextAttemptAt: runAt,
          maxAttempts: 8,
        });
      } else {
        nextRemaining.push(agentId);
      }
    }
    remaining = nextRemaining;
  }

  if (remaining.length > 0 && !options.granted && !options.background && message.hop >= 1) {
    const nextRemaining: string[] = [];
    for (const agentId of remaining) {
      const stop = await stretchStop(tx, message.orgId, stretchOf(message), agentId, message.id);
      if (stop) {
        await pauseStretch(tx, message.orgId, await holdOf(tx, message, agentId, trigger, stop, options.after));
      } else {
        nextRemaining.push(agentId);
      }
    }
    remaining = nextRemaining;
  }

  let readyToInsert = remaining;
  if (remaining.length > 0 && !isMainPersonDm) {
    // Acquire every `task_limit` advisory lock in sorted agent order in one statement to prevent ABBA deadlocks.
    const sortedAgents = [...remaining].sort();
    const lockValues = sql.join(
      sortedAgents.map((id) => sql`${`task_limit:${message.orgId}:${id}`}`),
      sql`, `,
    );
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(k)) from unnest(array[${lockValues}]::text[]) with ordinality as t(k, ord) order by ord`,
    );
    const agentIdArray = `{${remaining.join(",")}}`;
    const limitRows = rowsOf<{ agent_id: string; task_limit: number | null; active_count: number }>(
      await tx.execute(sql`select
        a.id::text as agent_id,
        a.task_limit,
        coalesce(rc.active_count, 0)::int as active_count
      from ${agents} a
      left join (
        select r.agent_id, count(*)::int as active_count
        from ${agentRuns} r
        join ${channels} c on c.id = r.channel_id and c.org_id = r.org_id
        where r.org_id = ${message.orgId}::uuid
          and r.agent_id = any(${agentIdArray}::uuid[])
          and r.status in ('queued', 'running')
          and not (
            r.background = false
            and c.kind = 'dm'
            and coalesce(c.dm_key, '') like '%u:%'
            and r.thread_root_id = r.trigger_message_id
          )
        group by r.agent_id
      ) rc on rc.agent_id = a.id
      where a.org_id = ${message.orgId}::uuid
        and a.id = any(${agentIdArray}::uuid[])`),
    );
    const byAgent = new Map(limitRows.map((r) => [r.agent_id, r]));
    const look = options.park ?? 1;
    const runAt = new Date(now.getTime() + INBOX_LOOK_MS);
    readyToInsert = [];
    for (const agentId of remaining) {
      const limitRow = byAgent.get(agentId);
      const taskLimit = Math.max(1, Number(limitRow?.task_limit ?? AGENT_TASK_LIMIT_DEFAULT));
      if (Number(limitRow?.active_count ?? 0) >= taskLimit) {
        parkedOutboxValues.push({
          orgId: message.orgId,
          kind: INBOX_JOB,
          payload: {
            messageId: message.id,
            agentId,
            trigger,
            look,
            since: options.parkedSince ?? now.getTime(),
            parkReason: "task_limit",
            ...(options.background ? { background: true } : {}),
          },
          dedupeKey: `${INBOX_JOB}:${agentId}:${message.id}:${look}`,
          nextAttemptAt: runAt,
          maxAttempts: 8,
        });
      } else {
        readyToInsert.push(agentId);
      }
    }
  }

  let created: AgentRun[] = [];
  if (readyToInsert.length > 0) {
    const hop = options.granted ? 1 : message.hop + 1;
    const stretchId = options.granted ?? stretchOf(message);
    created = await tx
      .insert(agentRuns)
      .values(
        readyToInsert.map((agentId) => ({
          orgId: message.orgId,
          agentId,
          channelId: message.channelId,
          threadRootId,
          triggerMessageId: message.id,
          replyInThread,
          trigger,
          hop,
          stretchId,
          ...(options.background ? { background: true } : {}),
        })),
      )
      .onConflictDoNothing()
      .returning();
    if (otherTab && created.length > 0) {
      await holdForMessage(tx, { ...message, threadId: null }, () => created.map((r) => r.id));
    }
  }

  const outboxValues: (typeof outbox.$inferInsert)[] = [
    ...parkedOutboxValues,
    ...created.map((run) => ({
      orgId: message.orgId,
      kind: "agent_run.execute",
      payload: { runId: run.id, ...(options.parkedSince ? { lineSince: options.parkedSince } : {}) },
      dedupeKey: `agent_run.execute:${run.id}`,
      nextAttemptAt: now,
      maxAttempts: 4,
    })),
  ];
  if (outboxValues.length > 0) {
    await tx.insert(outbox).values(outboxValues).onConflictDoNothing();
  }
  if (parkedOutboxValues.length > 0) {
    caches.orgResources.delete(`${message.orgId}:parkedWakes`);
  }
  return created;
}

export interface StartRunOptions {
  /**
   * A person's new message in the channel (the router picked the agent): it also joins the agent's
   * run that answers in the channel itself (ADR 0029), so two people calling one agent get one answer.
   * Routines, agents' messages and consultations keep one run per message.
   */
  joinChannelRun?: boolean;
  /**
   * Background work (a routine's run): it holds no conversation's slot, so it never joins the
   * conversation's active run (nor does anything ever join it).
   */
  background?: boolean;
  /**
   * A person let the work go on (Continuar on a stretch's pause card): the run starts at hop 1 in this fresh
   * stretch, past the limits of the one that held it (ADR 0089).
   */
  granted?: string;
  /**
   * The agent inbox (ADR 0032 "Calm wakes"): an agent's message for an agent already in its computer's line with a
   * run that ranks at least as high starts no run while that one waits. It waits outside any run (`INBOX_JOB`, this
   * look's number) and starts or joins one once the agent has nothing in line; a person's message never waits so.
   */
  park?: number;
  /** A parked wake: when it started waiting. Its run's place in the computer's line counts from then. */
  parkedSince?: number;
  /**
   * A separate request starting beside the agent's run at work in the conversation (docs/adr/doug-0038-parallel-work.md):
   * it never joins that run; `startParallelRun` took it out of its inbox and checked the cap.
   */
  alongside?: boolean;
  /**
   * The message calls other agents too (`createAgentRuns` with several): where it would answer in the thread under it
   * (ADR 0214 §5), it joins no run in the channel, so every agent it calls answers there.
   */
  several?: boolean;
  /**
   * The run this one goes on from (its unread messages handed on, a retry, a held wake-up): it answers where that one
   * did (`placeAfter`), and the message joins only the agent's active run there.
   */
  after?: Pick<AgentRun, "threadRootId" | "replyInThread">;
}

/**
 * One agent and one message: the message joins the agent's active run in that conversation (read
 * at its next step; `joined`), or a run starts on it (`created`). Null: nothing to do (a
 * redelivered event), or a run agents started on their own would pass its stretch's limits
 * (`stretchStop`): the wake-up is held for the pause card (ADR 0089). A run that ends between the
 * lookup and the append is never appended to: the message starts a run of its own instead.
 */
export async function startOrJoinRun(
  tx: Executor,
  message: Trigger,
  agentId: string,
  trigger: RunTrigger,
  options: StartRunOptions = {},
): Promise<{ created: AgentRun } | { joined: string } | null> {
  const place = options.after ? placeAfter(options.after, message) : null;
  const threadRootId = place?.threadRootId ?? message.threadId ?? message.id;
  // Where the message reaches the agent's runs from (`joinsRun`): the main timeline, new there or handed on from a run
  // that answered there; otherwise only its own conversation, a thread or the one handed on into the thread under it.
  const main: Arrival | null =
    threadRootId !== message.id || place?.replyInThread
      ? null
      : place
        ? { main: "handed" }
        : {
            main: {
              userId: message.authorUserId,
              several: Boolean(options.several),
              tabLink: typeof message.meta?.tabLink === "string" ? message.meta.tabLink : null,
              panelSession: !message.threadId && isPanelSession(message.meta),
            },
          };
  // Work that came back for a run of a tab the person left (docs/adr/doug-0056-conversation-sessions.md, addendum
  // 2026-12-18): it never joins a run of the tab in front; the run it starts is held in that tab.
  const otherTab =
    !options.background && !message.threadId && sessionRunOfMeta(message.meta)
      ? await holdForMessage(tx, { ...message, threadId: null }, (anchorId) => [anchorId])
      : false;
  // One active run per agent and conversation (background runs hold no slot): the message goes to it, read at its next step, instead of a second run.
  if (!options.background && !options.alongside && !otherTab) {
    // Several runs may be active (in the agents' DM one per person behind them; elsewhere a person's run
    // next to an unattended one, or one held by a decision): the message joins the newest it may
    // (`mayJoin`). A run waiting on an approval, a secret or a mission's decision takes nothing new
    // (`holdsMessages`): the agent answers this in a run of its own meanwhile.
    // Its run in the channel waiting for its computer, its plan or its budget takes the message: one turn per agent
    // there, not one per mention, each waiting for the same thing. Not a Continuar's: that starts a fresh stretch.
    const dm = sql`exists (select 1 from ${channels} c where c.id = ${message.channelId}::uuid and c.kind = 'dm')`;
    const waitingForComputer =
      !main || options.granted
        ? sql`false`
        : sql`(${agentRuns.status} = 'waiting_input' and (${agentRuns.waitingMachineId} is not null or ${waitsOnUsage(sql`${agentRuns}`)}) and not ${dm})`;
    // Each copy of joinsRun can require two partitioned message lookups. Test it once across
    // all reasons for joining the main timeline. Only an agent's hop needs the extra projection.
    const onMain = main && joinsRun(sql`${agentRuns}`, main);
    const active = await tx
      .select({
        id: agentRuns.id,
        orgId: agentRuns.orgId,
        status: agentRuns.status,
        triggerMessageId: agentRuns.triggerMessageId,
        waitingForComputer:
          onMain && message.hop >= 1 ? sql<boolean>`(${onMain} and ${waitingForComputer})` : sql<boolean>`false`,
        inLine: sql<boolean>`coalesce(${agentRuns.transcript}->'waitingForBrain'->>'code' = 'busy', false)`,
      })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.orgId, message.orgId),
          eq(agentRuns.agentId, agentId),
          eq(agentRuns.channelId, message.channelId),
          inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]),
          eq(agentRuns.background, false),
          // Never a run from before the conversation's latest "Nova sessão" (docs/adr/doug-0056-conversation-sessions.md).
          inCurrentSession(sql`${agentRuns}`),
          // A person's message never goes to background work at work: a reply turn answers it (agents' still join).
          message.authorUserId
            ? workTakesPersonMessage(sql`${agentRuns}`, message.authorUserId)
            : workKeepsThread(sql`${agentRuns}`),
          // In a DM the main timeline is one conversation; each thread (a mission's) is its own.
          or(
            joinsRun(sql`${agentRuns}`, { thread: threadRootId }),
            onMain
              ? and(
                  onMain,
                  or(
                    dm,
                    options.joinChannelRun ? inArray(agentRuns.status, ["queued", "running"]) : undefined,
                    waitingForComputer,
                  ),
                )
              : undefined,
          ),
        ),
      )
      .orderBy(sql`${agentRuns.createdAt} desc`)
      .limit(10);
    // A card holds its task only (docs/adr/doug-0152-task-scoped-cards.md): a person's message reaches a run waiting on
    // one only when it quotes that run.
    const quoted = message.meta ? await quotedRunId(tx, { orgId: message.orgId, meta: message.meta }) : null;
    for (const run of active) {
      if (
        run.triggerMessageId === message.id ||
        (await holdsMessages(tx, run, message.authorUserId, quoted === run.id)) ||
        !(await mayJoin(tx, message, run.id))
      )
        continue;
      const after =
        run.status === "running" &&
        message.meta?.steerNow !== true &&
        (message.meta?.queueAfter === true ||
          (await effectiveBusyMessageModeInTx(tx, message.orgId, agentId)) === "queue");
      if (!(await queueOnRun(tx, run.id, message.id, { after }))) break;
      if (run.waitingForComputer && message.hop >= 1) {
        // An agent's message keeps its depth: the run's replies carry its hop, so the hop limit still holds.
        await tx
          .update(agentRuns)
          .set({ hop: sql`greatest(${agentRuns.hop}, ${message.hop + 1})` })
          .where(eq(agentRuns.id, run.id));
      }
      // A person's message the router or a hand-on brought here (no steering after it): a person waits on it now.
      if (run.inLine && !message.authorAgentId && message.hop === 0 && (await byPerson(tx, message)))
        await frontOfLine(tx, run, message.id);
      return { joined: run.id };
    }
  }
  if (options.park && message.authorAgentId && message.hop >= 1 && !options.granted && !options.background) {
    const inLine = await agentLineRank(tx, message.orgId, agentId);
    // Work a person asked for lately never waits behind the agent's own chatter.
    if (inLine !== null && (inLine < 2 || !(await personAskedLately(tx, message.orgId, stretchOf(message))))) {
      await enqueue(tx, {
        orgId: message.orgId,
        kind: INBOX_JOB,
        payload: {
          messageId: message.id,
          agentId,
          trigger,
          look: options.park,
          since: options.parkedSince ?? Date.now(),
        },
        dedupeKey: `${INBOX_JOB}:${agentId}:${message.id}:${options.park}`,
        runAt: new Date(Date.now() + INBOX_LOOK_MS),
      });
      caches.orgResources.delete(`${message.orgId}:parkedWakes`);
      return null;
    }
  }
  // Agents started it (its trigger is an agent's, hop 1 or more): within its stretch's limits. A routine's background
  // run keeps its own.
  if (!options.granted && !options.background && message.hop >= 1) {
    const stop = await stretchStop(tx, message.orgId, stretchOf(message), agentId, message.id);
    if (stop) {
      await pauseStretch(tx, message.orgId, await holdOf(tx, message, agentId, trigger, stop, options.after));
      return null;
    }
  }
  // Concurrent task limit per agent (docs/adr/doug-0090-agent-handoff-contract.md):
  // Non-main-person-DM runs (delegations/consultations, channel threads, background tasks) are bounded by
  // `agents.task_limit ?? AGENT_TASK_LIMIT_DEFAULT`. A person's main 1:1 DM lane is exempt so direct requests are
  // never blocked behind delegated or background work.
  const [chan] = await tx
    .select({ kind: channels.kind, dmKey: channels.dmKey })
    .from(channels)
    .where(and(eq(channels.orgId, message.orgId), eq(channels.id, message.channelId)));
  const isMainPersonDm = !options.background && !message.threadId && chan?.kind === "dm" && !isAgentOnlyDm(chan);
  if (!isMainPersonDm) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`task_limit:${message.orgId}:${agentId}`}))`);
    const [limitRow] = rowsOf<{ task_limit: number | null; active_count: number }>(
      await tx.execute(sql`select
        (select a.task_limit from ${agents} a where a.org_id = ${message.orgId}::uuid and a.id = ${agentId}::uuid) as task_limit,
        (select count(*)::int from ${agentRuns} r
          join ${channels} c on c.id = r.channel_id and c.org_id = r.org_id
          where r.org_id = ${message.orgId}::uuid
            and r.agent_id = ${agentId}::uuid
            and r.status in ('queued', 'running')
            and not (
              r.background = false
              and c.kind = 'dm'
              and coalesce(c.dm_key, '') like '%u:%'
              and r.thread_root_id = r.trigger_message_id
            )) as active_count`),
    );
    const taskLimit = Math.max(1, Number(limitRow?.task_limit ?? AGENT_TASK_LIMIT_DEFAULT));
    if (Number(limitRow?.active_count ?? 0) >= taskLimit) {
      const look = options.park ?? 1;
      await enqueue(tx, {
        orgId: message.orgId,
        kind: INBOX_JOB,
        payload: {
          messageId: message.id,
          agentId,
          trigger,
          look,
          since: options.parkedSince ?? Date.now(),
          parkReason: "task_limit",
          ...(options.background ? { background: true } : {}),
        },
        dedupeKey: `${INBOX_JOB}:${agentId}:${message.id}:${look}`,
        runAt: new Date(Date.now() + INBOX_LOOK_MS),
      });
      caches.orgResources.delete(`${message.orgId}:parkedWakes`);
      return null;
    }
  }
  const [run] = await tx
    .insert(agentRuns)
    .values({
      orgId: message.orgId,
      agentId,
      channelId: message.channelId,
      threadRootId,
      triggerMessageId: message.id,
      replyInThread:
        place?.replyInThread ?? repliesInThreadSql(message.channelId, message.threadId, isPanelSession(message.meta)),
      trigger,
      hop: options.granted ? 1 : message.hop + 1,
      stretchId: options.granted ?? stretchOf(message),
      ...(options.background ? { background: true } : {}),
    })
    .onConflictDoNothing()
    .returning();
  if (!run) return null;
  if (otherTab) await holdForMessage(tx, { ...message, threadId: null }, () => [run.id]);
  await enqueue(tx, {
    orgId: message.orgId,
    kind: "agent_run.execute",
    payload: { runId: run.id, ...(options.parkedSince ? { lineSince: options.parkedSince } : {}) },
    dedupeKey: `agent_run.execute:${run.id}`,
    maxAttempts: 4,
  });
  return { created: run };
}

/**
 * A parked wake looks again (`INBOX_JOB`): it starts or joins its agent's run in its conversation, or, the agent still
 * in line, waits for the next look. One agent's looks go one at a time, so wakes for one conversation share a run. A
 * note or question waiting so is answered by that run, and doesn't expire while it waits.
 */
export async function deliverParked(
  db: Database,
  orgId: string,
  input: {
    messageId: string;
    agentId: string;
    trigger: RunTrigger;
    look: number;
    since?: number;
    background?: boolean;
  },
) {
  const message = await getMessage(db, orgId, input.messageId);
  if (!message || message.deletedAt) return;
  // Archived, out of the conversation or, for a mention, out of the reach of whom it acts for since it parked: the
  // wake is dropped. A question or note so stops being kept open, and its asker hears it expired.
  const [still] = await eligibleChannelAgents(
    db,
    orgId,
    message.channelId,
    [input.agentId],
    input.trigger === "mention" ? { requesterUserId: await mentionRequester(db, message) } : {},
  );
  if (!still) return;
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`inbox:${input.agentId}`}))`);
    if ((await deliveredAgents(tx, message)).has(input.agentId)) return;
    if (!(await mayWakeConsultation(tx, message, input.agentId))) return;
    // A portal task waits behind the agent's portal tasks with an earlier production day
    // (docs/adr/doug-0104-portal-agent-queue.md): it looks again later, its place in line kept.
    if (await portalTaskWaitsBehind(tx, orgId, input.agentId, message.id)) {
      const look = input.look + 1;
      await enqueue(tx, {
        orgId,
        kind: INBOX_JOB,
        payload: {
          messageId: message.id,
          agentId: input.agentId,
          trigger: input.trigger,
          look,
          since: input.since ?? Date.now(),
          parkReason: "task_limit",
          ...(input.background ? { background: true } : {}),
        },
        dedupeKey: `${INBOX_JOB}:${input.agentId}:${message.id}:${look}`,
        runAt: new Date(Date.now() + INBOX_LOOK_MS),
      });
      caches.orgResources.delete(`${orgId}:parkedWakes`);
      await takeConsultation(tx, { orgId, messageId: message.id, agentId: input.agentId }, null);
      return;
    }
    const out = await startOrJoinRun(tx, message, input.agentId, input.trigger, {
      park: input.look + 1,
      parkedSince: input.since ?? Date.now(),
      ...(input.background ? { background: true } : {}),
    });
    await takeConsultation(
      tx,
      { orgId, messageId: message.id, agentId: input.agentId },
      out ? ("created" in out ? out.created.id : out.joined) : null,
    );
  });
}

/**
 * Wakes parked `INBOX_JOB` items immediately instead of waiting for `INBOX_LOOK_MS`:
 * - `task_limit` parked wakes whenever any run frees a slot (even if the agent has another run in a computer line);
 * - all parked wakes once the agent leaves its computer's line.
 */
export async function kickParkedWakes(db: Executor, orgId: string, agentId: string) {
  if (cachesEnabled() && !("rollback" in db)) {
    const hasParked = await caches.orgResources.getOrLoad(`${orgId}:parkedWakes`, async () => {
      const [row] = await db
        .select({ id: outbox.id })
        .from(outbox)
        .where(and(eq(outbox.orgId, orgId), eq(outbox.kind, INBOX_JOB), eq(outbox.status, "pending")))
        .limit(1);
      return Boolean(row);
    });
    if (!hasParked) return;
  }
  const inLine = (await agentLineRank(db, orgId, agentId)) !== null;
  const now = new Date();
  await db
    .update(outbox)
    .set({ nextAttemptAt: now })
    .where(
      and(
        eq(outbox.orgId, orgId),
        eq(outbox.kind, INBOX_JOB),
        eq(outbox.status, "pending"),
        sql`${outbox.payload}->>'agentId' = ${agentId}`,
        sql`${outbox.nextAttemptAt} > ${now}`,
        inLine ? sql`${outbox.payload}->>'parkReason' = 'task_limit'` : undefined,
      ),
    );
}

type WaitingAsk = { orgId: string; messageId: string; agentId?: string };

const waitingAsk = (where: WaitingAsk) =>
  and(
    eq(agentConsultations.orgId, where.orgId),
    eq(agentConsultations.messageId, where.messageId),
    where.agentId !== undefined ? eq(agentConsultations.targetAgentId, where.agentId) : undefined,
    eq(agentConsultations.status, "open"),
    isNull(agentConsultations.targetRunId),
  );

/** A claimed job or a pause card can outlive its question. Lock it until the new run takes it. */
export async function mayWakeConsultation(tx: Executor, message: Message, agentId: string) {
  if (!message.meta.consultation) return true;
  const query = tx
    .select({ id: agentConsultations.id })
    .from(agentConsultations)
    .where(waitingAsk({ orgId: message.orgId, messageId: message.id, agentId }));
  const [waiting] = await ("rollback" in tx ? query.for("update") : query);
  return Boolean(waiting);
}

/**
 * The question or note posted as `messageId` that no run took yet now waits on `runId`; with none, it waits on, its
 * deadline moved on (a parked wake's look).
 */
export async function takeConsultation(tx: Executor, where: WaitingAsk, runId: string | null) {
  await tx
    .update(agentConsultations)
    .set(
      runId
        ? { targetRunId: runId }
        : {
            expiresAt: sql`greatest(${agentConsultations.expiresAt}, ${new Date(Date.now() + INBOX_KEEP_OPEN_MS).toISOString()}::timestamptz)`,
          },
    )
    .where(waitingAsk(where));
}

/** The outbox job that wakes an agent once for the replies to its message that woke several agents. */
export const MENTION_REPORT_JOB = "mention.report_once";

/**
 * How long after the asked message its report waits at most for the agents it woke: past it, the author hears the
 * replies already in, even while one of them still waits for room on its computer (a run asks until it runs).
 */
const MENTION_REPORT_WAIT_MS = 35 * 60_000;

/**
 * Report once for @mentions (ADR 0032 "Calm wakes"; `reportHandOffs` does it for notes): `reply` names the author of
 * the message its run answers, a message that woke at least one other agent too (a run on it, a run it joined, or a
 * wake for it still parked), and the author's run that wrote it is no longer at work (one at work takes every reply).
 * The author is then woken once, when all of them are done (`reportMentionReplies`), instead of once per reply. One
 * look goes per message and author: it wakes on the newest reply anyway. Returns the author left out of this reply's
 * wake, else null.
 */
export async function deferMentionReport(db: Database, reply: Message, allowed: string[]): Promise<string | null> {
  if (!reply.agentRunId) return null;
  const [own] = await db
    .select({ triggerId: agentRuns.triggerMessageId })
    .from(agentRuns)
    .where(and(eq(agentRuns.orgId, reply.orgId), eq(agentRuns.id, reply.agentRunId)));
  const asked = own ? await getMessage(db, reply.orgId, own.triggerId) : null;
  const author = asked?.authorAgentId;
  if (!asked || !author || !allowed.includes(author) || asked.channelId !== reply.channelId) return null;
  if (asked.agentRunId) {
    const [writer] = await db
      .select({ status: agentRuns.status })
      .from(agentRuns)
      .where(and(eq(agentRuns.orgId, reply.orgId), eq(agentRuns.id, asked.agentRunId)));
    if (writer?.status === "queued" || writer?.status === "running") return null;
  }
  const [woke] = rowsOf<{ n: number }>(
    await db.execute(sql`select count(*)::int as n from (
        select ${agentRuns.agentId}::text from ${agentRuns} where ${siblingRuns(reply.orgId, asked.id, author, true)}
        union ${parkedWakes(reply.orgId, asked.id, author)}) w`),
  );
  if (Number(woke?.n ?? 0) < 2) return null;
  const [looking] = await db
    .select({ id: outbox.id })
    .from(outbox)
    .where(
      and(
        eq(outbox.orgId, reply.orgId),
        eq(outbox.kind, MENTION_REPORT_JOB),
        eq(outbox.status, "pending"),
        sql`${outbox.payload}->>'triggerId' = ${asked.id}`,
        sql`${outbox.payload}->>'agentId' = ${author}`,
      ),
    )
    .limit(1);
  if (!looking)
    await enqueue(db, {
      orgId: reply.orgId,
      kind: MENTION_REPORT_JOB,
      payload: { replyId: reply.id, triggerId: asked.id, agentId: author, look: 0 },
      dedupeKey: `${MENTION_REPORT_JOB}:${reply.id}:${author}:0`,
    });
  return author;
}

/** Runs of agents other than the author on `triggerId`; with `joined`, also runs it joined that haven't read it. */
const siblingRuns = (orgId: string, triggerId: string, authorId: string, joined = false) =>
  and(
    eq(agentRuns.orgId, orgId),
    joined
      ? sql`(${agentRuns.triggerMessageId} = ${triggerId}::uuid or ${triggerId}::uuid = any(${agentRuns.pendingMessageIds}))`
      : eq(agentRuns.triggerMessageId, triggerId),
    ne(agentRuns.agentId, authorId),
    eq(agentRuns.background, false),
  );

/** The agents other than the author whose wake for `triggerId` still waits outside any run (`INBOX_JOB`). */
const parkedWakes = (orgId: string, triggerId: string, authorId: string) =>
  sql`select ${outbox.payload}->>'agentId' from ${outbox} where ${outbox.orgId} = ${orgId}::uuid
    and ${outbox.kind} = ${INBOX_JOB} and ${outbox.status} in ('pending', 'processing')
    and ${outbox.payload}->>'messageId' = ${triggerId} and ${outbox.payload}->>'agentId' <> ${authorId}`;

/**
 * A deferred report's look (`MENTION_REPORT_JOB`): while an agent the message woke is at work on it (queued,
 * running, in its computer's line, or parked), it looks again later, for at most `MENTION_REPORT_WAIT_MS`; then the
 * author is woken once, on the newest reply that names it (the others are in the conversation it reads). Long work
 * that stepped into the background and a wait for a computer that is gone don't hold it.
 */
export async function reportMentionReplies(
  db: Database,
  orgId: string,
  input: { replyId: string; triggerId: string; agentId: string; look: number },
  options: { maxHops: number },
) {
  const asked = await getMessage(db, orgId, input.triggerId);
  if (!asked) return null;
  if (Date.now() - asked.createdAt.getTime() < MENTION_REPORT_WAIT_MS) {
    const [working] = rowsOf<{ yes: boolean | string }>(
      await db.execute(sql`select (exists (select 1 from ${agentRuns}
          where ${siblingRuns(orgId, input.triggerId, input.agentId, true)} and ${agentRuns.workId} is null
            and (${agentRuns.status} in ('queued', 'running') or (${agentRuns.status} = 'waiting_input'
              and ${agentRuns.waitingMachineId} is not null
              and ${agentRuns.transcript}->'waitingForBrain'->>'code' = 'busy')))
        or exists (${parkedWakes(orgId, input.triggerId, input.agentId)})) as yes`),
    );
    if (working?.yes === true || working?.yes === "t") {
      const look = input.look + 1;
      await enqueue(db, {
        orgId,
        kind: MENTION_REPORT_JOB,
        payload: { ...input, look },
        dedupeKey: `${MENTION_REPORT_JOB}:${input.replyId}:${input.agentId}:${look}`,
        runAt: new Date(Date.now() + INBOX_LOOK_MS),
      });
      return null;
    }
  }
  const [last] = await db
    .select({ id: messages.id })
    .from(messages)
    .innerJoin(agentRuns, eq(agentRuns.id, messages.agentRunId))
    .where(
      and(
        eq(messages.orgId, orgId),
        eq(messages.channelId, asked.channelId),
        gte(messages.createdAt, asked.createdAt),
        isNull(messages.deletedAt),
        sql`${input.agentId}::uuid = any(${messages.mentionedAgentIds})`,
        siblingRuns(orgId, input.triggerId, input.agentId),
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(1);
  if (!last) return null;
  return dispatchMentions(db, { orgId, messageId: last.id }, { ...options, onlyAgentIds: [input.agentId] });
}

const byPerson = async (tx: Executor, message: Pick<Message, "id" | "orgId">) => {
  const [row] = await tx
    .select({ authorType: messages.authorType })
    .from(messages)
    .where(and(eq(messages.orgId, message.orgId), eq(messages.id, message.id)));
  return row?.authorType === "person";
};

/**
 * Whether a message may join a run active in its conversation (ADR 0053 §4, §9). A person's own words
 * steer the agent's run there (and put them behind an unattended one), except in the agents' DM, where a
 * run works for one person, and background work, which only its asker's join (ADR 0121). Another agent's message for a person, and work coming back to a person's run (a
 * note's reply, a task that ended, a folder decision), joins only a run working for that same person. A
 * routine's report joins only a run such news woke: never one working for a person, nor the agent's own work
 * (a mission's); it starts a run of its own. What nobody is behind still goes to whatever run works there.
 */
export async function mayJoin(
  tx: Executor,
  message: Pick<Message, "id" | "orgId" | "channelId"> & { createdAt?: Date },
  runId: string,
): Promise<boolean> {
  // Read the author, channel and target together. A known timestamp lets Postgres prune the other
  // partitions. Missing or mismatched messages must not borrow a run's authority.
  const [author] = await tx
    .select({
      type: messages.authorType,
      userId: messages.authorUserId,
      meta: messages.meta,
      workId: agentRuns.workId,
      asker: agentWorks.requestedByUserId,
      kind: channels.kind,
      dmKey: channels.dmKey,
    })
    .from(messages)
    .innerJoin(channels, and(eq(channels.orgId, messages.orgId), eq(channels.id, messages.channelId)))
    .innerJoin(agentRuns, and(eq(agentRuns.orgId, messages.orgId), eq(agentRuns.id, runId)))
    .leftJoin(agentWorks, and(eq(agentWorks.orgId, agentRuns.orgId), eq(agentWorks.id, agentRuns.workId)))
    .where(
      and(
        eq(messages.orgId, message.orgId),
        eq(messages.channelId, message.channelId),
        message.createdAt ? messageAt(message.id, message.createdAt) : eq(messages.id, message.id),
      ),
    );
  if (!author) return false;
  const agentsDm = isAgentOnlyDm(author);
  if (agentsDm) {
    const incomingLane = (author.meta?.consultation as { laneKey?: unknown } | undefined)?.laneKey;
    const msgLane = typeof incomingLane === "string" && incomingLane ? incomingLane : null;
    const [targetTrigger] = await tx
      .select({ meta: messages.meta })
      .from(agentRuns)
      .innerJoin(messages, and(eq(messages.id, agentRuns.triggerMessageId), eq(messages.orgId, agentRuns.orgId)))
      .where(and(eq(agentRuns.orgId, message.orgId), eq(agentRuns.id, runId)));
    const targetLaneRaw = (targetTrigger?.meta?.consultation as { laneKey?: unknown } | undefined)?.laneKey;
    const runLane = typeof targetLaneRaw === "string" && targetLaneRaw ? targetLaneRaw : null;
    if ((msgLane || runLane) && msgLane !== runLane) return false;
  }
  if (!agentsDm && author.type === "person") {
    // A person's words never join what an external call's words started: they start a run of their own, as them.
    if (fromMeeting(await runAuthorityById(tx, message.orgId, runId))) return false;
    // Background work acts on its asker's access: another person's own words never join it (`steerWork`).
    if (author.workId) return author.asker !== null && author.asker === author.userId;
    return author.userId ? sharesWorkings(tx, message.orgId, runId, author.userId) : true;
  }
  const root = await messageRoot(tx, message.orgId, message.id);
  // An external call's words always start a run of their own (docs/adr/doug-0238-meeting-live-assistant.md): in a
  // person's run they would act as that person.
  if (root.kind === "meeting") return false;
  const behind = await runAuthorityById(tx, message.orgId, runId);
  if (fromMeeting(behind)) return false;
  if (root.kind === "agent" && !agentsDm) return true;
  if (root.kind === "person") return behind.personId === root.personId;
  if (root.kind === "agent") return behind.personId === null;
  // An integration app's message joins only a run that answers that same app (ADR 0251).
  if (root.kind === "app") return behind.kind === "unattended" && behind.appId === root.appId;
  return behind.kind === "unattended" && behind.reason !== "agent" && behind.reason !== "app";
}

/** Active agents among `agentIds` that are members of the channel, or the right hand there (re-checked at dispatch time). */
export async function eligibleChannelAgents(
  db: Executor,
  orgId: string,
  channelId: string,
  agentIds: string[],
  options: { autoReplyOnly?: boolean; requesterUserId?: string | null } = {},
) {
  if (agentIds.length === 0) return [];
  return db
    .select({ id: agents.id, handle: agents.handle, name: agents.name, role: agents.role })
    .from(agents)
    .leftJoin(channelMembers, and(eq(channelMembers.agentId, agents.id), eq(channelMembers.channelId, channelId)))
    .where(
      and(
        eq(agents.orgId, orgId),
        inArray(agents.id, agentIds),
        isNull(agents.archivedAt),
        or(isNotNull(channelMembers.id), rightHandReaches(sql`${agents}`, sql`${channelId}::uuid`)),
        options.autoReplyOnly ? eq(channelMembers.autoReply, true) : undefined,
        // Who can talk to the agent, for the person behind the message.
        options.requesterUserId !== undefined
          ? audienceSql("agents", sql`${options.requesterUserId}::text`, { channelId: sql`${channelId}::uuid` })
          : undefined,
      ),
    );
}

/**
 * The person behind a message (`authority.ts`): its author, or for an agent's message the person
 * behind the run that wrote it. Null when nobody is (a routine, a webhook, an agent on its own).
 */
export const requesterOf = (db: Executor, message: Pick<Message, "orgId" | "id">) =>
  personOfMessage(db, message.orgId, message.id);

/**
 * Whom a mention acts for: an agent asking another one acts for the person behind its run, who must be allowed to
 * talk to it; a routine wakes only agents its creator can talk to.
 */
async function mentionRequester(db: Executor, message: Message) {
  const behind = message.agentRunId ?? (await routinePostRun(db, message));
  return (
    (await requesterOf(db, message)) ??
    (behind ? routineCreatorOf(await runAuthorityById(db, message.orgId, behind)) : null)
  );
}

// A replay must not join an unrelated run or park behind its own task slot. The unique
// constraint on insertion comes too late for either. Serialize deliveries of the same
// message and read its triggers in a fresh statement, including runs that already ended.
async function deliveredAgents(tx: Executor, message: Message) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`posted:${message.id}`}))`);
  const previous = await tx
    .select({ agentId: agentRuns.agentId })
    .from(agentRuns)
    .where(and(eq(agentRuns.orgId, message.orgId), eq(agentRuns.triggerMessageId, message.id)));
  return new Set(previous.map((r) => r.agentId));
}

async function dispatchPosted(db: Database, message: Message, agentIds: string[], trigger: "dm" | "mention") {
  if (!agentIds.length) return [];
  return db.transaction(async (tx) => {
    const seen = await deliveredAgents(tx, message);
    return createAgentRuns(
      tx,
      message,
      agentIds.filter((id) => !seen.has(id)),
      trigger,
      {
        several: agentIds.length > 1,
        ...(message.authorAgentId ? { park: 1 } : {}),
      },
    );
  });
}

/**
 * Handles `message.posted` for messages with mentions: starts one run per
 * explicitly @mentioned agent. A message whose hop already reached `maxHops`
 * (the depth backstop, `hopLimitReached`) triggers nobody.
 */
export async function dispatchMentions(
  db: Database,
  input: { orgId: string; messageId: string },
  options: { maxHops: number; onlyAgentIds?: string[] },
): Promise<DispatchResult> {
  const message = await getMessage(db, input.orgId, input.messageId);
  if (!message) return { runs: [], skipped: "message_missing" };
  const candidates = message.mentionedAgentIds.filter(
    (id) => id !== message.authorAgentId && (!options.onlyAgentIds || options.onlyAgentIds.includes(id)),
  );
  if (candidates.length === 0) return { runs: [], skipped: "no_mentions" };
  if (await hopLimitReached(db, message, options.maxHops)) return { runs: [], skipped: "hop_limit" };

  // Re-check at dispatch time: the agent may have been archived or removed from the channel since.
  const requester = await mentionRequester(db, message);
  const eligible = await eligibleChannelAgents(db, message.orgId, message.channelId, candidates, {
    requesterUserId: requester,
  });
  const runs = await dispatchPosted(
    db,
    message,
    eligible.map((a) => a.id),
    "mention",
  );
  const woken = new Set(eligible.map((a) => a.id));
  const missing = candidates.filter((id) => !woken.has(id));
  if (missing.length === 0) return { runs };
  const [here, missingAgents] = await Promise.all([
    eligibleChannelAgents(db, message.orgId, message.channelId, missing),
    db
      .select({ id: agents.id, handle: agents.handle })
      .from(agents)
      .where(and(eq(agents.orgId, message.orgId), inArray(agents.id, missing))),
  ]);
  const present = new Set(here.map((a) => a.id));
  const handles = new Map(missingAgents.map((a) => [a.id, a.handle]));
  const dropped = missing.map((agentId) => ({
    agentId,
    handle: handles.get(agentId) ?? agentId,
    reason: present.has(agentId) ? ("audience" as const) : ("not_in_channel" as const),
  }));
  return { runs, dropped };
}

/**
 * A person's message in a DM with an agent: the agent always answers (no
 * router), within the hop limit. Mentions in a DM go through `dispatchMentions`.
 */
export async function dispatchDm(
  db: Database,
  message: Message,
  options: { maxHops: number },
): Promise<DispatchResult & { agentIds: string[] }> {
  if (message.authorType !== "person") return { runs: [], agentIds: [] };
  if (message.hop >= options.maxHops) return { runs: [], skipped: "hop_limit", agentIds: [] };
  const dm = await dmAgents(db, message.orgId, message.channelId);
  const allowed = await eligibleChannelAgents(
    db,
    message.orgId,
    message.channelId,
    dm.map((a) => a.id),
    { requesterUserId: message.authorUserId },
  );
  const agentIds = allowed.map((a) => a.id);
  const runs = await dispatchPosted(db, message, agentIds, "dm");
  return { runs, agentIds };
}
