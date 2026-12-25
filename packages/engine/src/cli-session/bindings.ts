import { and, desc, type Executor, eq, gt, inArray, lt, ne, or, schema, sql } from "@dougbot/db";
import { queueReviewIfDue } from "./review";

export type AgentCliSession = typeof schema.agentCliSessions.$inferSelect;

/**
 * A conversation bound to its CLI session (docs/adr/doug-0068-agent-as-cli-session.md §2). The computer brain resumes
 * the bound session whatever its age, size or the prompt it started with (§3 sends what changed in the turn); it
 * starts a new one only when the old one can't be resumed: on another computer or account, older than the
 * conversation's last "Nova sessão" (docs/adr/doug-0056-conversation-sessions.md §3), or in use by another run
 * (docs/adr/doug-0038-parallel-work.md).
 */

/** After this long without a turn the binding reads `unloaded`: the runner closed its process, the disk keeps it. */
export const CLI_UNLOAD_IDLE_MS = 15 * 60_000;

const { agentCliSessions, agentRuns, conversationSessions } = schema;

export interface BindingKey {
  orgId: string;
  agentId: string;
  /** The thread's root, or the channel of a flat conversation. */
  conversation: string;
  brain: string;
}

export interface BindingWhere {
  machineId: string;
  accountId: string | null;
  /** The run that asks: its own row never counts as another run using the session. */
  runId: string;
  channelId: string;
  /** When the run was made: a "Nova sessão" after it doesn't close its session. */
  runCreatedAt: Date;
  /**
   * A thread opened on a message the agent answered in the channel: the channel's session, only when a run of that
   * thread's root used it (the conversation goes on in the thread, as `sessionFor` reads it).
   */
  threadRootId?: string;
}

/** The bound session a run may resume now, or null (a new one starts). */
export async function boundSession(
  db: Executor,
  key: BindingKey,
  where: BindingWhere,
): Promise<AgentCliSession | null> {
  return (await sessionBindingStatus(db, key, where)).binding;
}

/** Read the binding, reset boundary and concurrent use in one snapshot. Keep the prior row to explain a
 * replacement without a second lookup. A different brain's row is for classification only. */
export async function sessionBindingStatus(db: Executor, key: BindingKey, where: BindingWhere) {
  const [found] = await db
    .select({
      prior: agentCliSessions,
      boundary: sql<boolean>`exists (select 1 from ${conversationSessions} cs
        where cs.org_id = ${key.orgId}::uuid and cs.channel_id = ${where.channelId}::uuid
          and cs.started_at <= ${where.runCreatedAt.toISOString()}::timestamptz
          and cs.started_at > "agent_cli_sessions"."created_at")`,
      busy: sql<boolean>`exists (select 1 from ${agentRuns} r
        where r.org_id = ${key.orgId}::uuid and r.agent_id = ${key.agentId}::uuid
          and r.brain_session_id = "agent_cli_sessions"."session_id" and r.id <> ${where.runId}::uuid
          and (r.work_id is not null or r.status in ('queued', 'running', 'waiting_input', 'waiting_approval')))`,
      inThread: where.threadRootId
        ? sql<boolean>`exists (select 1 from ${agentRuns} r
          where r.org_id = ${key.orgId}::uuid and r.agent_id = ${key.agentId}::uuid
            and r.brain_session_id = "agent_cli_sessions"."session_id" and r.thread_root_id = ${where.threadRootId}::uuid)`
        : sql<boolean>`true`,
    })
    .from(agentCliSessions)
    .where(
      and(
        eq(agentCliSessions.orgId, key.orgId),
        eq(agentCliSessions.agentId, key.agentId),
        eq(agentCliSessions.conversation, key.conversation),
      ),
    )
    .orderBy(desc(sql`(${agentCliSessions.brain} = ${key.brain})`), desc(agentCliSessions.lastTurnAt))
    .limit(1);
  const prior = found?.prior ?? null;
  // A run parked on a card resumes its own session later. A parallel turn must never write to it.
  const binding =
    prior &&
    prior.brain === key.brain &&
    prior.state !== "closed" &&
    prior.machineId === where.machineId &&
    (prior.accountId ?? null) === where.accountId &&
    found?.inThread &&
    !found.boundary &&
    !found.busy
      ? prior
      : null;
  return { binding, prior, boundary: found?.boundary ?? false };
}

/**
 * Binds the conversation to `sessionId` on its computer and account (made, or moved to a new session: what the old
 * one was told and its turns start over). Returns the binding.
 */
export async function bindSession(
  db: Executor,
  key: BindingKey,
  at: {
    sessionId: string;
    machineId: string;
    accountId: string | null;
    /** What the session was told where it was bound until now: a thread that goes on with the channel's session. */
    delivered?: AgentCliSession["delivered"];
  },
  now = new Date(),
): Promise<AgentCliSession> {
  // Track the previous sessionId replaced on this (orgId, agentId, conversation), including across brain switches
  // (docs/adr/doug-0092-history-recall-and-session-handoff.md).
  const previous = db
    .select({ sessionId: agentCliSessions.sessionId })
    .from(agentCliSessions)
    .where(
      and(
        eq(agentCliSessions.orgId, key.orgId),
        eq(agentCliSessions.agentId, key.agentId),
        eq(agentCliSessions.conversation, key.conversation),
        ne(agentCliSessions.sessionId, at.sessionId),
      ),
    )
    .orderBy(desc(agentCliSessions.lastTurnAt))
    .limit(1);

  const [row] = await db
    .insert(agentCliSessions)
    .values({
      id: Bun.randomUUIDv7(),
      ...key,
      sessionId: at.sessionId,
      replacedFrom: sql`(${previous})`,
      machineId: at.machineId,
      accountId: at.accountId,
      state: "live",
      delivered: at.delivered ?? null,
      createdAt: now,
      lastTurnAt: now,
    })
    .onConflictDoUpdate({
      target: [agentCliSessions.orgId, agentCliSessions.agentId, agentCliSessions.conversation, agentCliSessions.brain],
      set: {
        machineId: at.machineId,
        accountId: at.accountId,
        state: "live",
        unloadedAt: null,
        lastTurnAt: now,
        // A new session forgets what the old one was told and counted, and records which session it replaced.
        replacedFrom: sql`case when ${agentCliSessions.sessionId} = ${at.sessionId} then ${agentCliSessions.replacedFrom} else ${agentCliSessions.sessionId} end`,
        delivered: sql`case when ${agentCliSessions.sessionId} = ${at.sessionId} then ${agentCliSessions.delivered} else excluded.delivered end`,
        turns: sql`case when ${agentCliSessions.sessionId} = ${at.sessionId} then ${agentCliSessions.turns} else 0 end`,
        reviewedTurns: sql`case when ${agentCliSessions.sessionId} = ${at.sessionId} then ${agentCliSessions.reviewedTurns} else 0 end`,
        createdAt: sql`case when ${agentCliSessions.sessionId} = ${at.sessionId} then ${agentCliSessions.createdAt} else ${now.toISOString()}::timestamptz end`,
        sessionId: at.sessionId,
      },
    })
    .returning();
  if (!row) throw new Error("agent_cli_sessions upsert returned nothing");
  return row;
}

/** How long after a turn the provider still holds what the session opened with (its hour, less a margin). */
export const FULL_TEXT_WARM_MS = 55 * 60_000;

/**
 * Whether the agent's full text is there to be reused (doug-0068 addendum 2026-12-24): one of its sessions read it
 * within the hour, so a new one takes it from the provider's cache, or this conversation's own session has it. A quick
 * answer then reads it too: the short text would be written uncached, and written off at the next piece of work.
 */
export async function fullTextAtHand(
  db: Executor,
  where: { orgId: string; agentId: string; conversations: string[] },
  now = new Date(),
): Promise<boolean> {
  const [row] = await db
    .select({ id: agentCliSessions.id })
    .from(agentCliSessions)
    .where(
      and(
        eq(agentCliSessions.orgId, where.orgId),
        eq(agentCliSessions.agentId, where.agentId),
        ne(agentCliSessions.state, "closed"),
        sql`${agentCliSessions.delivered} is not null`,
        sql`${agentCliSessions.delivered}->'shortText' is null and ${agentCliSessions.delivered}->'readAnswer' is null`,
        or(
          gt(agentCliSessions.lastTurnAt, new Date(now.getTime() - FULL_TEXT_WARM_MS)),
          inArray(agentCliSessions.conversation, where.conversations),
        ),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * What the session was told, on every conversation bound to it: a channel and the thread that went on with its session
 * share one history, and either may take the next turn.
 */
export const keepDelivered = (
  db: Executor,
  at: Pick<AgentCliSession, "orgId" | "agentId" | "sessionId">,
  delivered: AgentCliSession["delivered"],
) =>
  db
    .update(agentCliSessions)
    .set({ delivered })
    .where(
      and(
        eq(agentCliSessions.orgId, at.orgId),
        eq(agentCliSessions.agentId, at.agentId),
        eq(agentCliSessions.sessionId, at.sessionId),
      ),
    );

/** The binding of a session the computer runs now (by its id), or null. */
export async function bindingOfSession(
  db: Executor,
  orgId: string,
  agentId: string,
  sessionId: string,
): Promise<AgentCliSession | null> {
  const [row] = await db
    .select()
    .from(agentCliSessions)
    .where(
      and(
        eq(agentCliSessions.orgId, orgId),
        eq(agentCliSessions.agentId, agentId),
        eq(agentCliSessions.sessionId, sessionId),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Replaces an existing bound session in place (e.g. after `session_not_found`, a missing folder, or a mid-run move),
 * recording `replacedFrom` and resetting `delivered` and turn counters so the replacement session receives its full
 * initial context and handoff (docs/adr/doug-0092-history-recall-and-session-handoff.md).
 */
export async function replaceBoundSession(
  db: Executor,
  orgId: string,
  agentId: string,
  oldSessionId: string,
  newSessionId: string,
  at?: { machineId?: string; accountId?: string | null },
  now = new Date(),
): Promise<AgentCliSession | null> {
  if (oldSessionId === newSessionId) return bindingOfSession(db, orgId, agentId, oldSessionId);
  const [row] = await db
    .update(agentCliSessions)
    .set({
      sessionId: newSessionId,
      replacedFrom: oldSessionId,
      ...(at?.machineId !== undefined ? { machineId: at.machineId } : {}),
      ...(at?.accountId !== undefined ? { accountId: at.accountId } : {}),
      state: "live",
      unloadedAt: null,
      delivered: null,
      turns: 0,
      reviewedTurns: 0,
      createdAt: now,
      lastTurnAt: now,
    })
    .where(
      and(
        eq(agentCliSessions.orgId, orgId),
        eq(agentCliSessions.agentId, agentId),
        eq(agentCliSessions.sessionId, oldSessionId),
      ),
    )
    .returning();
  return row ?? null;
}

/** A turn of the session ended (any way): one more turn, live again. */
export async function countTurn(db: Executor, bindingId: string, orgId: string, now = new Date()) {
  const [row] = await db
    .update(agentCliSessions)
    .set({ turns: sql`${agentCliSessions.turns} + 1`, lastTurnAt: now, state: "live", unloadedAt: null })
    .where(and(eq(agentCliSessions.id, bindingId), eq(agentCliSessions.orgId, orgId)))
    .returning();
  return row ?? null;
}

/**
 * Marks bindings idle past `idleMs` as `unloaded` (the workers' `cliSessions` tick): the runner closed their processes
 * on its own idle time, and their next turn resumes from disk. Returns the rows it marked.
 */
export async function unloadIdleSessions(db: Executor, now = new Date(), idleMs = CLI_UNLOAD_IDLE_MS) {
  const rows = await db
    .update(agentCliSessions)
    .set({ state: "unloaded", unloadedAt: now })
    .where(and(eq(agentCliSessions.state, "live"), lt(agentCliSessions.lastTurnAt, new Date(now.getTime() - idleMs))))
    .returning();
  // Gone idle: a review of what it did, when it did enough (§6).
  for (const row of rows) await queueReviewIfDue(db, row, true);
  return rows;
}
