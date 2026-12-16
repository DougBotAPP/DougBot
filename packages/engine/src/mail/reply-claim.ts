import { and, asc, type Executor, eq, gt, gte, isNull, ne, or, schema, sql } from "@dougbot/db";
import { addRunStep } from "../runs";
import type { ToolContext } from "../tools/types";

const { agentRuns, agentRunSteps, approvals, mailSends } = schema;

export const replyConflict =
  "Another overlapping task is handling a reply to this same email. Do not retry or send it separately. Check its confirmation before reporting a send.";

function replyKey(accountId: string, messageId: string) {
  return new Bun.CryptoHasher("sha256").update(`${accountId}:${messageId}`).digest("hex");
}

async function competingReply(db: Executor, ctx: ToolContext, key: string) {
  const started = sql`(select created_at from ${agentRuns} where id = ${ctx.runId} and org_id = ${ctx.orgId})`;
  const [competing] = await db
    .select({ id: agentRunSteps.id })
    .from(agentRuns)
    .innerJoin(agentRunSteps, eq(agentRunSteps.runId, agentRuns.id))
    .leftJoin(
      mailSends,
      and(eq(mailSends.orgId, ctx.orgId), sql`${mailSends.id} = (${agentRunSteps.data}->>'replySendId')::uuid`),
    )
    .where(
      and(
        eq(agentRuns.orgId, ctx.orgId),
        eq(agentRuns.agentId, ctx.agentId),
        eq(agentRuns.channelId, ctx.channelId),
        ne(agentRuns.id, ctx.runId),
        or(isNull(agentRuns.finishedAt), gte(agentRuns.finishedAt, started)),
        eq(agentRunSteps.orgId, ctx.orgId),
        eq(agentRunSteps.kind, "context"),
        sql`${agentRunSteps.data}->>'mailReplyKey' = ${key}`,
        or(gte(mailSends.sentAt, started), and(isNull(mailSends.id), isNull(agentRuns.finishedAt))),
      ),
    )
    .limit(1);
  return Boolean(competing);
}

export async function replyInProgress(ctx: ToolContext, accountId: string, messageId: string) {
  if (!ctx.runId) return false;
  const [approved] = await ctx.db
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
    .limit(1);
  if (approved?.runId && approved.runId !== ctx.runId) return true;
  return competingReply(ctx.db, ctx, replyKey(accountId, messageId));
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
