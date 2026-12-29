import { and, asc, type Executor, eq, gt, isNull, rowsOf, schema, sql } from "@dougbot/db";
import { addRunStep } from "../runs";
import type { ToolContext } from "../tools/types";

const { agentRuns, agentRunSteps, approvals, mailSends } = schema;

export const replyConflict =
  "Another overlapping task is handling a reply to this same email. Do not retry or send it separately. Check its confirmation before reporting a send.";

function replyKey(accountId: string, messageId: string) {
  return new Bun.CryptoHasher("sha256").update(`${accountId}:${messageId}`).digest("hex");
}

async function competingReply(db: Executor, ctx: ToolContext, key: string) {
  const res = await db.execute(sql`
    with cur as (
      select ${agentRuns.createdAt} as created_at
      from ${agentRuns}
      where ${agentRuns.id} = ${ctx.runId} and ${agentRuns.orgId} = ${ctx.orgId}
    )
    select ${agentRunSteps.id} as id
    from ${agentRuns}
    inner join ${agentRunSteps} on ${agentRunSteps.runId} = ${agentRuns.id}
    left join ${mailSends}
      on ${mailSends.orgId} = ${ctx.orgId}
      and ${mailSends.id} = (${agentRunSteps.data}->>'replySendId')::uuid
    left join cur on true
    where ${agentRuns.orgId} = ${ctx.orgId}
      and ${agentRuns.agentId} = ${ctx.agentId}
      and ${agentRuns.channelId} = ${ctx.channelId}
      and ${agentRuns.id} <> ${ctx.runId}
      and (${agentRuns.finishedAt} is null or ${agentRuns.finishedAt} >= cur.created_at)
      and ${agentRunSteps.orgId} = ${ctx.orgId}
      and ${agentRunSteps.kind} = 'context'
      and ${agentRunSteps.data}->>'mailReplyKey' = ${key}
      and (${mailSends.sentAt} >= cur.created_at or (${mailSends.id} is null and ${agentRuns.finishedAt} is null))
    limit 1
  `);
  return rowsOf<{ id: string }>(res).length > 0;
}

export async function replyInProgress(ctx: ToolContext, accountId: string, messageId: string) {
  if (!ctx.runId) return false;
  const [[approved], competing] = await Promise.all([
    ctx.db
      .select({ runId: approvals.runId })
      .from(approvals)
      .where(
        and(
          eq(approvals.orgId, ctx.orgId),
          eq(approvals.agentId, ctx.agentId),
          eq(approvals.channelId, ctx.channelId),
          eq(approvals.connectionId, accountId),
          sql`${approvals.tool} ~ '^mail_.+_reply$'`,
          sql`${approvals.params}->>'message_id' = ${messageId}`,
          eq(approvals.status, "approved"),
          isNull(approvals.runAt),
          isNull(approvals.result),
          gt(approvals.expiresAt, new Date()),
        ),
      )
      .orderBy(asc(approvals.decidedAt), asc(approvals.id))
      .limit(1),
    competingReply(ctx.db, ctx, replyKey(accountId, messageId)),
  ]);
  return Boolean((approved?.runId && approved.runId !== ctx.runId) || competing);
}

export function claimReply(ctx: ToolContext, accountId: string, messageId: string, sendId: string) {
  const key = replyKey(accountId, messageId);
  return ctx.db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`mail-reply:${ctx.orgId}:${ctx.agentId}:${ctx.channelId}:${key}`}))`,
    );
    if (await competingReply(tx, ctx, key)) return false;
    await addRunStep(tx, { id: ctx.runId, orgId: ctx.orgId }, "context", { mailReplyKey: key, replySendId: sendId });
    return true;
  });
}

export async function releaseFailedReply(ctx: ToolContext, sendId: string) {
  await ctx.db
    .update(agentRunSteps)
    .set({ data: { failedReplySendId: sendId } })
    .where(
      and(
        eq(agentRunSteps.orgId, ctx.orgId),
        eq(agentRunSteps.runId, ctx.runId),
        eq(agentRunSteps.kind, "context"),
        sql`${agentRunSteps.data}->>'replySendId' = ${sendId}`,
      ),
    );
}
