import type { PubSub } from "@dougbot/adapters";
import { and, type Database, desc, eq, gt, gte, inArray, ne, schema, sql } from "@dougbot/db";
import type * as AppApi from "@dougbot/ui/app-api";
import { planCheckedAt } from "@dougbot/ui/plan-state";
import { managesAgent, REACH_COLUMNS } from "./audience";
import { MAX_AUTHORITY_CHAIN, UUID } from "./authority";
import { cancelRun, runRequester } from "./cancel";
import { writtenSinceEach } from "./catch-up-news";
import { ANSWER_ANYWAY_MS, type ClosedNote } from "./catch-up-triage";
import { readableChannelIds } from "./channels";
import { ForbiddenError, NotFoundError } from "./errors";
import { requirePermission } from "./organizations";
import { routineBriefOf } from "./routine-brief";
import { replyThreadOf } from "./runs";

const { agentRuns, agents, agentWorks, channels, messages, routineRuns, routines } = schema;

/** One conversation (or routine, or long work) an agent picks up when its plan or budget is back. */
export type UsageQueueRow = AppApi.UsageQueueRow;

/** A catch-up the check skipped as already handled (ADR 0136), in the queue for a day with "Responder mesmo assim". */
export interface UsageQueueClosedRow {
  runId: string;
  channelId: string;
  threadId: string | null;
  channelKind: string;
  channelName: string | null;
  /** The skipped note: where "Ver conversa" goes, and what it says. */
  messageId: string;
  closed: ClosedNote;
  /** Someone asked it to answer anyway: the run that does. */
  continuedRunId: string | null;
  /** The viewer may press "Responder mesmo assim": who asked, the agent's owner, an admin; for 7 days. */
  mayAnswer: boolean;
}

/** An agent's line of work waiting on its plan or budget (ADR 0118): what it picks up, in order, when it is back. */
export interface UsageQueue {
  agentId: string;
  reason: "plan" | "budget" | null;
  /** The plan in words ("Claude"). */
  plan: string | null;
  /** When it resumes, when known. */
  resetsAt: string | null;
  /** A plan's line: when its plan was last read or asked about (`planCheckedAt`), which a limit lifted early needs. */
  checkedAt: string | null;
  /**
   * A plan's line: the account it waits on, which is another than the agent's own when its run went on with the next
   * account of the order (ADR 0041 §6); null: the computer's own sign-in, or a budget.
   */
  account: { id: string; label: string } | null;
  /** Every account of the order is at its limit: how many (`resetsAt` is when the first resets); null otherwise. */
  chain: number | null;
  /** Other agents waiting in the same plan's line (it belongs to the sign-in, not the agent). */
  sharedWith: string[];
  rows: UsageQueueRow[];
  /** In conversations the viewer can't read: counted, never shown. */
  hidden: number;
  /** "Don't run any": the agent's owner and admins. */
  mayStopAll: boolean;
  /** Skipped in the last day as already handled, newest first (readable conversations only). */
  closed: UsageQueueClosedRow[];
}

const USAGE_CODES = sql`(${agentRuns.transcript}->'waitingForBrain'->>'code' in ('plan_limit', 'budget', 'usage_pause'))`;

type TriggerMsgLink = {
  authorType: string | null;
  authorUserId: string | null;
  agentRunId: string | null;
  meta: Record<string, unknown> | null;
};

/** Inspects one message link in O(1) memory, matching `authority.ts:walkRoot`. Returns resolved personId or next hop. */
function inspectTriggerLink(
  m: TriggerMsgLink,
):
  | { resolved: true; personId: string | null }
  | { resolved: false; runId: string | null; routineRunId: string | null } {
  if (!m.authorType) return { resolved: true, personId: null };
  const meta = m.meta ?? {};
  if (m.authorType === "app") return { resolved: true, personId: null };
  if (m.authorType === "person") {
    if (routineBriefOf(meta) || meta.background === true) return { resolved: true, personId: null };
    return { resolved: true, personId: m.authorUserId ?? null };
  }
  const notice = meta.notice as { kind?: unknown; refs?: Record<string, unknown> } | undefined;
  if (notice?.kind === "routine_handoff") return { resolved: true, personId: null };
  if (notice?.kind === "team_incident" && meta.incidentRetry !== true) return { resolved: true, personId: null };
  const meetingSessionId = notice?.refs?.meetingSessionId;
  if (
    notice?.kind === "meeting_request" ||
    (notice?.kind === "wait_result" && typeof meetingSessionId === "string" && meetingSessionId)
  ) {
    return { resolved: true, personId: null };
  }
  if (
    notice?.kind === "github_event" ||
    notice?.kind === "work_follow_up" ||
    notice?.kind === "review_decision" ||
    notice?.kind === "portal_watch"
  ) {
    const pid = notice.refs?.personId;
    return { resolved: true, personId: typeof pid === "string" && pid ? pid : null };
  }
  for (const link of [notice?.refs, meta.machineTask, meta.machineAccess, meta.usageWait]) {
    const runId = (link as { runId?: unknown } | undefined)?.runId;
    if (typeof runId === "string" && UUID.test(runId)) return { resolved: false, runId, routineRunId: null };
  }
  if (m.agentRunId) return { resolved: false, runId: m.agentRunId, routineRunId: null };
  const routine = meta.routine as { runId?: unknown } | undefined;
  if (!meta.reminder && typeof routine?.runId === "string" && UUID.test(routine.runId)) {
    return { resolved: false, runId: null, routineRunId: routine.runId };
  }
  return { resolved: true, personId: null };
}

/** Resolves originating person for rare non-person delegated runs in 1 batched `inArray` query per hop. */
async function resolveDelegatedPersons(
  db: Database,
  orgId: string,
  pending: Map<string, { runId: string | null; routineRunId: string | null }>,
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  if (pending.size === 0) return out;
  const active = new Map(pending);
  for (let depth = 0; active.size > 0 && depth <= MAX_AUTHORITY_CHAIN; depth++) {
    const routineIds = [
      ...new Set([...active.values()].flatMap((v) => (!v.runId && v.routineRunId ? [v.routineRunId] : []))),
    ];
    if (routineIds.length > 0) {
      const rrRows = await db
        .select({ id: routineRuns.id, agentRunId: routineRuns.agentRunId })
        .from(routineRuns)
        .where(and(eq(routineRuns.orgId, orgId), inArray(routineRuns.id, routineIds)));
      const rrMap = new Map(rrRows.map((r) => [r.id, r.agentRunId]));
      for (const [key, v] of active) {
        if (!v.runId && v.routineRunId) {
          const arId = rrMap.get(v.routineRunId) ?? null;
          if (!arId) {
            out.set(key, null);
            active.delete(key);
          } else {
            v.runId = arId;
            v.routineRunId = null;
          }
        }
      }
    }
    const runIds = [...new Set([...active.values()].flatMap((v) => (v.runId ? [v.runId] : [])))];
    if (runIds.length === 0) break;
    const rows = await db
      .select({
        id: agentRuns.id,
        background: agentRuns.background,
        authorType: messages.authorType,
        authorUserId: messages.authorUserId,
        agentRunId: messages.agentRunId,
        meta: messages.meta,
      })
      .from(agentRuns)
      .leftJoin(messages, and(eq(messages.id, agentRuns.triggerMessageId), eq(messages.orgId, agentRuns.orgId)))
      .where(and(eq(agentRuns.orgId, orgId), inArray(agentRuns.id, runIds)));
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const [key, v] of [...active.entries()]) {
      const row = v.runId ? byId.get(v.runId) : undefined;
      if (!row || row.background) {
        out.set(key, null);
        active.delete(key);
        continue;
      }
      const next = inspectTriggerLink(row);
      if (next.resolved) {
        out.set(key, next.personId);
        active.delete(key);
      } else {
        active.set(key, { runId: next.runId, routineRunId: next.routineRunId });
      }
    }
  }
  return out;
}

/** People's conversations first, then long work, then routines, each by when it first paused. */
const rank = (r: { background: boolean; workId: string | null }) => (r.background ? 2 : r.workId ? 1 : 0);

async function queueAccess(db: Database, viewerId: string, orgId: string, agentId: string) {
  const membership = await requirePermission(db, viewerId, orgId, "read");
  const [agent] = await db
    .select({ id: agents.id, ...REACH_COLUMNS })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), eq(agents.id, agentId)));
  if (!agent) throw new NotFoundError("Agent not found");
  const mayAll = agent.ownerUserId === viewerId || managesAgent(agent, viewerId, membership);
  return { membership, agent, mayAll };
}

export async function usageQueue(db: Database, viewerId: string, orgId: string, agentId: string): Promise<UsageQueue> {
  const { mayAll } = await queueAccess(db, viewerId, orgId, agentId);
  const [runs, closed] = await Promise.all([
    db
      .select({
        run: {
          id: agentRuns.id,
          orgId: agentRuns.orgId,
          agentId: agentRuns.agentId,
          channelId: agentRuns.channelId,
          createdAt: agentRuns.createdAt,
          status: agentRuns.status,
          triggerMessageId: agentRuns.triggerMessageId,
          threadRootId: agentRuns.threadRootId,
          replyInThread: agentRuns.replyInThread,
          background: agentRuns.background,
          workId: agentRuns.workId,
          pendingMessageIds: agentRuns.pendingMessageIds,
        },
        requester: runRequester,
        triggeredAt: messages.createdAt,
        triggerAuthorType: messages.authorType,
        triggerAuthorUserId: messages.authorUserId,
        triggerOrigin: messages.origin,
        triggerAgentRunId: messages.agentRunId,
        triggerMeta: messages.meta,
        code: sql<string | null>`${agentRuns.transcript}->'waitingForBrain'->>'code'`,
        source: sql<string | null>`${agentRuns.transcript}->'waitingForBrain'->>'source'`,
        waitKey: sql<string | null>`${agentRuns.transcript}->'waitingForBrain'->>'waitKey'`,
        plan: sql<string | null>`${agentRuns.transcript}->'waitingForBrain'->>'plan'`,
        resetsAt: sql<string | null>`${agentRuns.transcript}->'waitingForBrain'->>'resetsAt'`,
        chain: sql<number | null>`(${agentRuns.transcript}->'waitingForBrain'->>'chain')::int`,
        since: sql<string>`coalesce(${agentRuns.transcript}->'waitingForBrain'->>'since',
          ${agentRuns.transcript}->'usageWait'->>'since', ${agentRuns.transcript}->'catchUp'->>'since',
          (extract(epoch from ${agentRuns.createdAt}) * 1000)::bigint::text)`,
        channelKind: channels.kind,
        channelName: channels.name,
      })
      .from(agentRuns)
      .innerJoin(channels, eq(channels.id, agentRuns.channelId))
      .leftJoin(messages, and(eq(messages.id, agentRuns.triggerMessageId), eq(messages.orgId, agentRuns.orgId)))
      .where(
        and(
          eq(agentRuns.orgId, orgId),
          eq(agentRuns.agentId, agentId),
          sql`((${agentRuns.status} = 'waiting_input' and ${USAGE_CODES})
            or (${agentRuns.status} = 'running' and ${agentRuns.transcript}->'catchUp' is not null))`,
        ),
      )
      .limit(500),
    closedRows(db, viewerId, orgId, agentId, mayAll),
  ]);
  const ordered = runs
    .map((r) => ({ ...r, sinceMs: Number(r.since) }))
    .sort(
      (a, b) =>
        Number(a.run.status !== "running") - Number(b.run.status !== "running") ||
        rank(a.run) - rank(b.run) ||
        a.sinceMs - b.sinceMs,
    );
  const head = ordered.find((r) => r.run.status === "waiting_input") ?? ordered[0];
  const keys = [...new Set(ordered.flatMap((r) => (r.waitKey ? [r.waitKey] : [])))];
  const budget = head?.code === "budget" || head?.source === "budget";
  const [readable, shared, read] = await Promise.all([
    readableChannelIds(
      db,
      orgId,
      viewerId,
      ordered.map((r) => r.run.channelId),
    ),
    keys.length
      ? db
          .selectDistinct({ agentId: agentRuns.agentId })
          .from(agentRuns)
          .where(
            and(
              eq(agentRuns.orgId, orgId),
              eq(agentRuns.status, "waiting_input"),
              ne(agentRuns.agentId, agentId),
              inArray(sql<string>`${agentRuns.transcript}->'waitingForBrain'->>'waitKey'`, keys),
            ),
          )
      : [],
    !budget && head?.waitKey ? planKeyRead(db, orgId, head.waitKey) : null,
  ]);
  const shown = ordered.filter((r) => readable.has(r.run.channelId));
  const workIds = shown.flatMap((r) => (r.run.workId ? [r.run.workId] : []));
  const bgIds = shown.filter((r) => r.run.background).map((r) => r.run.id);
  const pendingIds = shown.flatMap((r) => r.run.pendingMessageIds);
  const immediateMayStop = new Map<string, boolean>();
  const delegatedPending = new Map<string, { runId: string | null; routineRunId: string | null }>();
  for (const r of shown) {
    if (r.run.status !== "waiting_input") {
      immediateMayStop.set(r.run.id, false);
      continue;
    }
    if (mayAll || r.requester === viewerId) {
      immediateMayStop.set(r.run.id, true);
      continue;
    }
    const inspected = inspectTriggerLink({
      authorType: r.triggerAuthorType,
      authorUserId: r.triggerAuthorUserId,
      agentRunId: r.triggerAgentRunId,
      meta: r.triggerMeta,
    });
    if (inspected.resolved) {
      immediateMayStop.set(r.run.id, inspected.personId === viewerId);
    } else {
      delegatedPending.set(r.run.id, { runId: inspected.runId, routineRunId: inspected.routineRunId });
    }
  }
  const [works, routineNames, joined, activity, delegatedPersons] = await Promise.all([
    workIds.length
      ? db
          .select({ id: agentWorks.id, title: agentWorks.title })
          .from(agentWorks)
          .where(inArray(agentWorks.id, workIds))
      : [],
    bgIds.length
      ? db
          .select({ runId: routineRuns.agentRunId, name: routines.name })
          .from(routineRuns)
          .innerJoin(routines, eq(routines.id, routineRuns.routineId))
          .where(inArray(routineRuns.agentRunId, bgIds))
      : [],
    pendingIds.length
      ? db
          .select({ id: messages.id, userId: messages.authorUserId })
          .from(messages)
          .where(and(eq(messages.orgId, orgId), inArray(messages.id, pendingIds)))
      : [],
    writtenSinceEach(
      db,
      orgId,
      shown.map(({ run, triggeredAt }) => ({
        channelId: run.channelId,
        threadId: replyThreadOf(run),
        after: triggeredAt ?? run.createdAt,
        triggerId: run.triggerMessageId,
        exceptAgentId: agentId,
        runId: run.id,
        createdAt: run.createdAt,
      })),
    ),
    resolveDelegatedPersons(db, orgId, delegatedPending),
  ]);
  const authorOf = new Map(joined.map((m) => [m.id, m.userId]));
  const workTitleOf = new Map(works.map((w) => [w.id, w.title]));
  const routineNameOf = new Map(routineNames.map((n) => [n.runId, n.name]));
  const rows: UsageQueueRow[] = shown.map((r, i) => {
    const threadId = replyThreadOf(r.run);
    const askers = [
      ...new Set(
        [r.requester, ...r.run.pendingMessageIds.map((id) => authorOf.get(id) ?? null)].filter(
          (id): id is string => typeof id === "string",
        ),
      ),
    ];
    return {
      runId: r.run.id,
      kind: r.run.background ? "routine" : r.run.workId ? "work" : "conversation",
      channelId: r.run.channelId,
      threadId,
      channelKind: r.channelKind,
      channelName: r.channelKind === "dm" ? null : r.channelName,
      messageId: r.run.triggerMessageId,
      askers,
      since: new Date(r.sinceMs).toISOString(),
      after: activity[i] ?? { count: 0, names: [] },
      state: r.run.status === "running" ? "answering" : "queued",
      title: r.run.workId
        ? (workTitleOf.get(r.run.workId) ?? null)
        : r.run.background
          ? (routineNameOf.get(r.run.id) ?? null)
          : null,
      mayStop: immediateMayStop.has(r.run.id)
        ? (immediateMayStop.get(r.run.id) as boolean)
        : delegatedPersons.get(r.run.id) === viewerId,
    };
  });
  return {
    agentId,
    reason: head ? (budget ? "budget" : "plan") : null,
    plan: head?.plan ?? null,
    resetsAt: ordered.find((r) => r.resetsAt)?.resetsAt ?? null,
    checkedAt: read?.checkedAt ?? null,
    account: read?.account ?? null,
    chain: (!budget && head?.chain) || null,
    sharedWith: shared.map((s) => s.agentId),
    rows,
    hidden: ordered.length - shown.length,
    mayStopAll: mayAll,
    closed,
  };
}

/**
 * The plan a line waits on (`usageWaitKey`: `plan:<computer>:<kind>:<account or own>`): its account, and when it was
 * last read or asked about.
 */
async function planKeyRead(
  db: Database,
  orgId: string,
  key: string,
): Promise<{ checkedAt: string | null; account: { id: string; label: string } | null } | null> {
  const [, machineId, kind, account] = key.split(":");
  if (!machineId || !kind || !account) return null;
  if (account !== "own") {
    const [row] = await db
      .select({ usage: schema.machineAccounts.usage, label: schema.machineAccounts.label })
      .from(schema.machineAccounts)
      .where(and(eq(schema.machineAccounts.orgId, orgId), eq(schema.machineAccounts.id, account)));
    return {
      checkedAt: planCheckedAt(row?.usage as { at?: string; checkedAt?: string } | null | undefined),
      account: row ? { id: account, label: row.label } : null,
    };
  }
  const [row] = await db
    .select({ executors: schema.machines.executors })
    .from(schema.machines)
    .where(and(eq(schema.machines.orgId, orgId), eq(schema.machines.id, machineId)));
  const own = row?.executors.ownUsage as Record<string, { at?: string }> | undefined;
  return { checkedAt: planCheckedAt(own?.[kind]), account: null };
}

const CLOSED_SHOWN_MS = 24 * 3600_000;

/** The catch-ups the check skipped in the last day, newest first, in conversations the viewer reads. */
async function closedRows(
  db: Database,
  viewerId: string,
  orgId: string,
  agentId: string,
  mayAll: boolean,
  now = Date.now(),
): Promise<UsageQueueClosedRow[]> {
  const found = await db
    .select({
      id: agentRuns.id,
      channelId: agentRuns.channelId,
      channelKind: channels.kind,
      channelName: channels.name,
    })
    .from(agentRuns)
    .innerJoin(channels, eq(channels.id, agentRuns.channelId))
    .where(
      and(
        eq(agentRuns.orgId, orgId),
        eq(agentRuns.agentId, agentId),
        eq(agentRuns.status, "done"),
        gt(agentRuns.finishedAt, new Date(now - CLOSED_SHOWN_MS)),
        sql`${agentRuns.transcript}->'catchUpTriage'->>'outcome' = 'closed'`,
      ),
    )
    .orderBy(desc(agentRuns.finishedAt))
    .limit(50);
  const readable = await readableChannelIds(
    db,
    orgId,
    viewerId,
    found.map((r) => r.channelId),
  );
  const ids = found.filter((r) => readable.has(r.channelId)).map((r) => r.id);
  if (!ids.length) return [];
  const notes = await db
    .selectDistinctOn([agentRuns.id], {
      runId: agentRuns.id,
      id: messages.id,
      threadId: messages.threadId,
      wait: sql<Record<string, unknown>>`${messages.meta}->'usageWait'`,
    })
    .from(agentRuns)
    .innerJoin(
      messages,
      and(
        eq(messages.orgId, agentRuns.orgId),
        eq(messages.channelId, agentRuns.channelId),
        gte(messages.createdAt, agentRuns.createdAt),
        sql`${messages.meta}->'usageWait'->>'runId' = ${agentRuns.id}::text`,
        sql`${messages.meta}->'usageWait'->'closed' is not null`,
      ),
    )
    .where(and(eq(agentRuns.orgId, orgId), inArray(agentRuns.id, ids)))
    .orderBy(agentRuns.id, messages.createdAt, messages.id);
  const byRun = new Map(notes.map((n) => [n.runId, n]));
  const out: UsageQueueClosedRow[] = [];
  for (const r of found) {
    const note = byRun.get(r.id);
    if (!note) continue;
    const closed = note.wait.closed as ClosedNote;
    const continuedRunId = typeof note.wait.continuedRunId === "string" ? note.wait.continuedRunId : null;
    out.push({
      runId: r.id,
      channelId: r.channelId,
      threadId: note.threadId,
      channelKind: r.channelKind,
      channelName: r.channelKind === "dm" ? null : r.channelName,
      messageId: note.id,
      closed,
      continuedRunId,
      mayAnswer:
        !continuedRunId &&
        now - Date.parse(closed.at) < ANSWER_ANYWAY_MS &&
        (mayAll || closed.askers.includes(viewerId)),
    });
  }
  return out;
}

/**
 * "Don't run any" (`POST …/agents/{agentId}/usage-queue/cancel`): every conversation, routine and long work waiting on
 * the agent's plan or budget won't run. The agent's owner and admins; each stop is audited as any other.
 */
export async function cancelUsageQueue(
  deps: { db: Database; pubsub?: PubSub },
  userId: string,
  orgId: string,
  agentId: string,
): Promise<{ canceled: number; skipped: number }> {
  const { db } = deps;
  const { mayAll } = await queueAccess(db, userId, orgId, agentId);
  if (!mayAll)
    throw new ForbiddenError("Only the agent's owner or an admin can do this", "usage_queue.cancel_forbidden");
  const waitingNow = () =>
    db
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.orgId, orgId),
          eq(agentRuns.agentId, agentId),
          eq(agentRuns.status, "waiting_input"),
          USAGE_CODES,
        ),
      );
  const waiting = await waitingNow();
  // A note's "Don't run it" stops the turns it took in too: one already stopped that way is no failure.
  for (const r of waiting) await cancelRun(deps, userId, orgId, r.id, { tell: false }).catch(() => null);
  const left = (await waitingNow()).length;
  return { canceled: waiting.length - left, skipped: left };
}
