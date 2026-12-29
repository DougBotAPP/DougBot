import type { PubSub } from "@dougbot/adapters";
import {
  and,
  asc,
  type Database,
  type Executor,
  eq,
  inArray,
  rowsOf,
  type SQL,
  schema,
  sql,
  textArray,
} from "@dougbot/db";
import { recordAudit } from "./audit";
import { actingFor } from "./audit-chain";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishUserEvent } from "./events";
import { can, requireActiveMembership } from "./organizations";
import { membersWhoMaySql } from "./permissions";

const { issues, issueAssignees } = schema;

/**
 * Each assignee's queue (ADR doug-0022): the open tasks on one person or agent, in the order they are to be done. A
 * task has a place in the queue of each of its assignees (ADR 0188; `issue_assignees.queue_position`, addendum
 * 2026-11-20). Someone put on a task gets it at the end of their queue, so the queue starts as arrival order; owners
 * and administrators move tasks on Início's agenda. Positions are fractional: a move takes the middle of its new
 * neighbours and nothing else is written.
 */

/** The statuses a task holds its place in: what is still to do. */
export const QUEUE_STATUSES = ["todo", "in_progress", "in_review"] as const;

export type QueueAssignee = { type: "person" | "agent"; id: string };

/** Two neighbours closer than this: the queue is renumbered 1, 2, 3… in its final order. */
const MIN_GAP = 1e-6;

/** The tasks of `assignee`'s queue, over `issues` joined to `issue_assignees` (`queueJoin`). */
const inQueue = (orgId: string, assignee: QueueAssignee) =>
  and(
    eq(issueAssignees.orgId, orgId),
    eq(issueAssignees.assigneeType, assignee.type),
    eq(issueAssignees.assigneeId, assignee.id),
    inArray(issues.status, [...QUEUE_STATUSES]),
  );

/** Joins a select from `issues` to the rows of who has each task: one row per task and assignee. */
export const queueJoin = and(eq(issueAssignees.issueId, issues.id), eq(issueAssignees.orgId, issues.orgId));

/**
 * Append at max + 1 in the insert itself, or on reopening use the row's own assignee and exclude its old place.
 * A null result asks finishQueueAppends to repair a legacy or exhausted queue in this transaction.
 */
export function queueEndSql(orgId: string, assignee?: QueueAssignee): SQL {
  return sql`(select case when bool_or(qa.queue_position is null)
      or max(qa.queue_position) + 1 = max(qa.queue_position) then null
      else coalesce(max(qa.queue_position), 0) + 1 end
    from ${issueAssignees} qa join ${issues} q on q.id = qa.issue_id and q.org_id = qa.org_id
    where qa.org_id = ${orgId}::uuid and qa.assignee_type = ${assignee?.type ?? issueAssignees.assigneeType}
      and qa.assignee_id = ${assignee?.id ?? issueAssignees.assigneeId}
      ${assignee ? sql`` : sql`and qa.issue_id <> ${issueAssignees.issueId}`}
      and q.status in ('todo', 'in_progress', 'in_review'))`;
}

/** Preserve the prior order within each affected queue, with the arriving task last. */
export async function finishQueueAppends(tx: Executor, rows: { id: string; position: number | null }[]) {
  const ids = rows.filter((r) => r.position === null).map((r) => r.id);
  if (!ids.length) return;
  await tx.execute(sql`with places as (
    select a.id, row_number() over (partition by arrival.id
      order by a.id = arrival.id, a.queue_position nulls last, i.number) as place
    from issue_assignees arrival join issue_assignees a
      on a.org_id = arrival.org_id and a.assignee_type = arrival.assignee_type and a.assignee_id = arrival.assignee_id
    join issues i on i.id = a.issue_id and i.org_id = a.org_id
    where arrival.id = any(${textArray(ids)}::uuid[]) and i.status in ('todo', 'in_progress', 'in_review')
  ) update issue_assignees a set queue_position = p.place from places p where a.id = p.id`);
}

/**
 * The order the queue reads in, over a select joined with `queueJoin`: the assignee's position, then a task with none
 * (one that predates the queue) by number.
 */
export const queueOrder = () => [sql`${issueAssignees.queuePosition} asc nulls last`, asc(issues.number)];

/** Every assignee of a task that opens again gets it at the end of their queue: it arrives again (ADR doug-0022). */
export async function requeueTask(tx: Executor, issue: { id: string; orgId: string }) {
  const rows = await tx
    .update(issueAssignees)
    .set({ queuePosition: queueEndSql(issue.orgId) })
    .where(and(eq(issueAssignees.issueId, issue.id), eq(issueAssignees.orgId, issue.orgId)))
    .returning({ id: issueAssignees.id, position: issueAssignees.queuePosition });
  await finishQueueAppends(tx, rows);
}

/** One assignee's row of a task. */
const atAssignee = (issueId: string, assignee: QueueAssignee) =>
  and(
    eq(issueAssignees.issueId, issueId),
    eq(issueAssignees.assigneeType, assignee.type),
    eq(issueAssignees.assigneeId, assignee.id),
  );

export interface QueueMove {
  /** The task that moves. */
  taskId: string;
  /** The task it goes right after, as the screen showed them; null: the top of the queue. */
  afterId: string | null;
}

/**
 * Moves one task of `assignee`'s queue to right after `afterId` (or to the top). Owners and administrators only, the
 * people who see the team agenda (ADR 0151). Audited, and every administrator's open screens hear `issue.queue`.
 * Returns the queue's task ids in their new order.
 */
export async function moveInQueue(
  deps: { db: Database; pubsub?: PubSub },
  userId: string,
  orgId: string,
  assignee: QueueAssignee,
  move: QueueMove,
): Promise<string[]> {
  const { db } = deps;
  const membership = await requireActiveMembership(db, userId, orgId);
  if (!can(membership, "administrator")) throw new ForbiddenError();
  if (move.afterId === move.taskId) throw new ValidationError("a task can't go after itself");
  const order = await db.transaction(async (tx) => {
    // One move at a time per workspace's queues: two people dragging at once each see the other's result.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`task-queue:${orgId}:${assignee.type}:${assignee.id}`}))`,
    );
    const rows = await tx
      .select({ id: issues.id, position: issueAssignees.queuePosition, number: issues.number })
      .from(issues)
      .innerJoin(issueAssignees, queueJoin)
      .where(inQueue(orgId, assignee))
      .orderBy(...queueOrder());
    const from = rows.findIndex((r) => r.id === move.taskId);
    const moved = rows[from];
    if (!moved) throw new NotFoundError("task not in this queue");
    rows.splice(from, 1);
    const at = move.afterId === null ? 0 : rows.findIndex((r) => r.id === move.afterId) + 1;
    if (move.afterId !== null && !at) throw new NotFoundError("task not in this queue");
    const left = rows[at - 1]?.position ?? null;
    const right = rows[at]?.position ?? null;
    const position = left === null ? (right ?? 2) - 1 : right === null ? left + 1 : (left + right) / 2;
    rows.splice(at, 0, moved);
    const ids = rows.map((r) => r.id);
    // A wide gap can still have no representable midpoint at large magnitudes.
    if (
      rows.some((r) => r.position === null || !Number.isFinite(r.position)) ||
      !Number.isFinite(position) ||
      (left !== null && position <= left) ||
      (right !== null && position >= right) ||
      (left !== null && right !== null && right - left < MIN_GAP)
    ) {
      await tx.execute(sql`update ${issueAssignees} a set queue_position = q.place
        from unnest(${textArray(ids)}::uuid[]) with ordinality q(id, place)
        where a.issue_id = q.id and a.org_id = ${orgId}::uuid
          and a.assignee_type = ${assignee.type} and a.assignee_id = ${assignee.id}`);
    } else {
      await tx.update(issueAssignees).set({ queuePosition: position }).where(atAssignee(move.taskId, assignee));
    }
    await recordAudit(tx, {
      orgId,
      ...actingFor(userId),
      action: "issue.queue_changed",
      target: { type: "issue", id: move.taskId },
      details: { number: moved.number, assignee, from: from + 1, to: at + 1 },
    });
    return ids;
  });
  await announceQueue(deps, orgId, assignee);
  return order;
}

/** Every administrator's screens read the agenda again: only who's queue moved goes out, never a task. */
async function announceQueue(deps: { db: Database; pubsub?: PubSub }, orgId: string, assignee: QueueAssignee) {
  if (!deps.pubsub) return;
  const admins = rowsOf<{ user_id: string }>(
    await deps.db.execute(membersWhoMaySql(sql`${orgId}::uuid`, "administrator")),
  ).map((r) => r.user_id);
  for (const userId of new Set(admins)) {
    await publishUserEvent(deps.pubsub, orgId, userId, { type: "issue.queue", assignee });
  }
}

/**
 * The places in `userId`'s queue of their tasks from the approval portal, by card id: "Your tasks" on Início lists
 * the cards in this order inside each day (ADR doug-0022).
 */
export async function portalQueueOf(db: Database, orgId: string, userId: string): Promise<Map<string, number>> {
  const rows = await db
    .select({ card: sql<string | null>`${issues.source}->>'cardId'`, position: issueAssignees.queuePosition })
    .from(issues)
    .innerJoin(issueAssignees, queueJoin)
    .where(and(inQueue(orgId, { type: "person", id: userId }), sql`${issues.source}->>'type' = 'portal'`));
  return new Map(rows.flatMap((r) => (r.card && r.position !== null ? [[r.card, r.position] as const] : [])));
}
