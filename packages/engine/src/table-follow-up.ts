import { and, desc, type Executor, eq, schema, sql } from "@dougbot/db";
import { inSessionSql, sessionWindowAt } from "./conversation-sessions";
import { ownTyped, plainTextMeta } from "./message-origin";
import { messagePosition, messagePositionOf } from "./message-place";
import type { Message } from "./messages";
import type { AgentRun } from "./runs";
import { tableAnswer } from "./table-answer";

export function sameTableQuestion(body: string) {
  if (body.length > 280 || /[\r\n]/.test(body)) return;
  return /^(?:(?:na|usando a) mesma tabela|(?:in|using) the same table), (.+)$/i.exec(body.trim())?.[1];
}

// Only one table in the entire session, followed by uninterrupted local
// calculations. Read the actual rows again, even when the last answer is cached.
export async function tableFollowUp(db: Executor, run: AgentRun, trigger: Message, limit: number) {
  const { messages } = schema;
  const session = await sessionWindowAt(db, run.orgId, run.channelId, run.createdAt, run.id, { fresh: true });
  const rows = await db
    .select({
      id: messages.id,
      body: messages.body,
      meta: messages.meta,
      origin: messages.origin,
      threadId: messages.threadId,
      deletedAt: messages.deletedAt,
      editedAt: messages.editedAt,
      authorType: messages.authorType,
      authorAgentId: messages.authorAgentId,
      authorUserId: messages.authorUserId,
      stretchId: messages.stretchId,
    })
    .from(messages)
    .where(
      and(
        eq(messages.orgId, run.orgId),
        eq(messages.channelId, run.channelId),
        sql`${messagePosition} <= ${messagePositionOf(run.orgId, run.channelId, trigger.id)}`,
        session ? inSessionSql(session, run.id) : undefined,
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(limit + 1);
  const current = rows[0];
  if (
    !trigger.authorUserId ||
    current?.id !== trigger.id ||
    current.body !== trigger.body ||
    rows.length < 3 ||
    rows.length > limit ||
    rows.length % 2 === 0
  )
    return;
  const first = rows.at(-1);
  if (!first || first.body.includes("```")) return;
  const line = first.body.indexOf("\n");
  if (line < 1) return;
  const data = first.body.slice(line);
  for (let i = rows.length - 1; i >= 0; i -= 2) {
    const person = rows[i];
    if (
      !person ||
      person.threadId ||
      person.deletedAt ||
      person.editedAt ||
      person.authorUserId !== trigger.authorUserId ||
      !ownTyped(person) ||
      !plainTextMeta(person.meta)
    )
      return;
    if (i === 0) {
      const question = sameTableQuestion(person.body);
      if (question) return tableAnswer(question + data);
      return;
    }
    const reply = rows[i - 1];
    if (
      !reply ||
      reply.threadId ||
      reply.deletedAt ||
      reply.editedAt ||
      reply.authorType !== "agent" ||
      reply.authorAgentId !== run.agentId ||
      reply.stretchId !== person.id ||
      typeof reply.meta.tableAnswerMs !== "number"
    )
      return;
    if (person === first) {
      if (tableAnswer(person.body) !== reply.body) return;
    } else if (!sameTableQuestion(person.body)) return;
  }
}
