import { and, asc, type Executor, eq, inArray, isNull, rowsOf, schema, sql } from "@dougbot/db";
import { isDocEdit } from "./connectors/google-doc-round";
import type { Approval } from "./tools/gateway";

const { approvals } = schema;

/**
 * Approvals keep the order they were asked in (ADR 0182), within the task that asked them: a card holds one run's
 * requests only (`openApprovalCard`, docs/adr/doug-0152-task-scoped-cards.md). A run does its own calls in the order
 * asked once every request of its pause is decided (the executor's resume), and one approved before a request asked
 * before it on its card was refused or expired doesn't run at all: what it came after never happened. Another run's
 * requests never hold, wait for or cancel this one's: each task goes on as its own card is decided. Actions approved
 * ahead (`run_at`, done at their routine's time) and a mission's requests (no run) stand outside.
 */

export type NotRunApproval = Pick<
  Approval,
  | "id"
  | "orgId"
  | "status"
  | "messageId"
  | "runId"
  | "runAt"
  | "createdAt"
  | "decidedAt"
  | "tool"
  | "params"
  | "preview"
>;

type EligibleNotRunApproval = NotRunApproval & {
  messageId: string;
  runId: string;
  decidedAt: Date;
};

function isEligibleForNotRun(approval: NotRunApproval): approval is EligibleNotRunApproval {
  return (
    approval.status === "approved" &&
    Boolean(approval.messageId) &&
    Boolean(approval.runId) &&
    !approval.runAt &&
    Boolean(approval.decidedAt) &&
    !isDocEdit(approval)
  );
}

/**
 * Why an approved action must not run: a request its own run asked before it on its card was refused, or expired
 * unanswered, after this one was approved. The person approved it counting on that earlier one; one approved after the
 * refusal was approved knowing it, and runs. Another run's requests never count. An edit of a Google Doc stands on its own
 * (doug-0233, decision 17): refusing one change of a round never knocks down another, and its excerpt tells whether it
 * still fits.
 */
export async function notRunAfter(db: Executor, approval: NotRunApproval): Promise<NotRunBefore | null> {
  if (!isEligibleForNotRun(approval)) return null;
  // Direct single-table lookup using the in-memory approval fields (no self-join); truncate to milliseconds so
  // Postgres timestamptz compares symmetrically with JS Date values read through Drizzle.
  const [row] = rowsOf<NotRunBefore>(
    await db.execute(sql`select id, title, status, params from approvals
      where org_id = ${approval.orgId}::uuid
        and message_id = ${approval.messageId}::uuid
        and run_id = ${approval.runId}::uuid
        and run_at is null
        and id <> ${approval.id}::uuid
        and status in ('refused', 'expired')
        and (date_trunc('milliseconds', created_at), id) < (date_trunc('milliseconds', ${approval.createdAt.toISOString()}::timestamptz), ${approval.id}::uuid)
        and date_trunc('milliseconds', coalesce(decided_at, expires_at)) > date_trunc('milliseconds', ${approval.decidedAt.toISOString()}::timestamptz)
      order by created_at, id
      limit 1`),
  );
  return row ?? null;
}

/**
 * Batch form of `notRunAfter`: checks every eligible approval in one single-table SQL query and returns a map of
 * skipped approval id to the earliest earlier refused or expired request on its card.
 */
export async function notRunAfterBatch(
  db: Executor,
  items: readonly NotRunApproval[],
): Promise<Map<string, NotRunBefore>> {
  const skipped = new Map<string, NotRunBefore>();
  const eligible = items.filter(isEligibleForNotRun);
  if (eligible.length === 0) return skipped;
  if (eligible.length === 1) {
    const only = eligible[0] as EligibleNotRunApproval;
    const before = await notRunAfter(db, only);
    if (before) skipped.set(only.id, before);
    return skipped;
  }
  const orgIds = [...new Set(eligible.map((a) => a.orgId))];
  const runIds = [...new Set(eligible.map((a) => a.runId))];
  const messageIds = [...new Set(eligible.map((a) => a.messageId))];
  const minDecidedAt = new Date(Math.min(...eligible.map((a) => a.decidedAt.getTime())));
  const maxCreatedAt = new Date(Math.max(...eligible.map((a) => a.createdAt.getTime())));
  const blockers = await db
    .select({
      id: approvals.id,
      orgId: approvals.orgId,
      runId: approvals.runId,
      messageId: approvals.messageId,
      title: approvals.title,
      status: approvals.status,
      params: approvals.params,
      createdAt: approvals.createdAt,
      decidedAt: approvals.decidedAt,
      expiresAt: approvals.expiresAt,
    })
    .from(approvals)
    .where(
      and(
        orgIds.length === 1 ? eq(approvals.orgId, orgIds[0] as string) : inArray(approvals.orgId, orgIds),
        runIds.length === 1 ? eq(approvals.runId, runIds[0] as string) : inArray(approvals.runId, runIds),
        messageIds.length === 1
          ? eq(approvals.messageId, messageIds[0] as string)
          : inArray(approvals.messageId, messageIds),
        isNull(approvals.runAt),
        inArray(approvals.status, ["refused", "expired"]),
        sql`date_trunc('milliseconds', ${approvals.createdAt}) <= date_trunc('milliseconds', ${maxCreatedAt.toISOString()}::timestamptz)`,
        sql`date_trunc('milliseconds', coalesce(${approvals.decidedAt}, ${approvals.expiresAt})) > date_trunc('milliseconds', ${minDecidedAt.toISOString()}::timestamptz)`,
      ),
    )
    .orderBy(asc(approvals.createdAt), asc(approvals.id));
  if (blockers.length === 0) return skipped;
  const byCard = new Map<string, typeof blockers>();
  for (const b of blockers) {
    if (!b.runId || !b.messageId) continue;
    const key = `${b.orgId}:${b.runId}:${b.messageId}`;
    let list = byCard.get(key);
    if (!list) {
      list = [];
      byCard.set(key, list);
    }
    list.push(b);
  }
  for (const a of eligible) {
    const cardBlockers = byCard.get(`${a.orgId}:${a.runId}:${a.messageId}`);
    if (!cardBlockers) continue;
    const aCreated = a.createdAt.getTime();
    const aDecided = a.decidedAt.getTime();
    const aId = a.id.toLowerCase();
    for (const b of cardBlockers) {
      const bCreated = b.createdAt.getTime();
      if (bCreated > aCreated) break;
      const bId = b.id.toLowerCase();
      if (bId === aId || (bCreated === aCreated && bId >= aId)) continue;
      const bEnded = (b.decidedAt ?? b.expiresAt).getTime();
      if (bEnded > aDecided) {
        skipped.set(a.id, {
          id: b.id,
          title: b.title,
          status: b.status as "refused" | "expired",
          params: b.params,
        });
        break;
      }
    }
  }
  return skipped;
}

/** The earlier request that keeps an approved action from running (`notRunAfter`). */
export interface NotRunBefore {
  id: string;
  title: string;
  status: "refused" | "expired";
  params?: Record<string, unknown> | null;
}

/** A request as the agent asked it: its tool and its first short values, so two of one tool tell apart. */
function askedAs(before: Pick<NotRunBefore, "title" | "params">) {
  const values = Object.entries(before.params ?? {})
    .filter((e): e is [string, string | number | boolean] => ["string", "number", "boolean"].includes(typeof e[1]))
    .slice(0, 3)
    .map(([k, v]) => `${k}=${String(v).slice(0, 60)}`)
    .join(", ");
  return values ? `"${before.title}" (${values})` : `"${before.title}"`;
}

/** What the agent reads (and the request's result says) for an action kept from running by `notRunAfter`. */
export function notRunText(before: Pick<NotRunBefore, "title" | "status" | "params">) {
  const what = before.status === "refused" ? "was refused" : "expired unanswered";
  return `Not done: ${askedAs(before)}, asked before this, ${what} after this one was approved, so this didn't run. If it still makes sense on its own, ask for it again.`;
}

/**
 * Keeps an approved action from running (`notRunAfter`): its result says why and names the earlier request
 * (`notRunAfter` in the stored result, read by the apps). Null when it already ran or was kept already.
 */
export async function markNotRun(db: Executor, approvalId: string, before: NotRunBefore): Promise<Approval | null> {
  const [row] = await db
    .update(approvals)
    .set({ result: { content: notRunText(before), isError: true, notRunAfter: before.id } })
    .where(and(eq(approvals.id, approvalId), isNull(approvals.executedAt), isNull(approvals.result)))
    .returning();
  return row ?? null;
}
