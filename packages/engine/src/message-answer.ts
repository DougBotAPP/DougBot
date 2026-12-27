import { and, asc, type Database, eq, gte, isNull, schema } from "@dougbot/db";
import { type AgentReplyMessage, isAnswerMessage } from "./live-voice-reply";

const { agentRuns, messages } = schema;

/**
 * Following an agent's answer to one message, for what says it aloud: a call with the agent (`live-voice.ts`) and an
 * external meeting (`meeting-assistant.ts`).
 */

/** The run a message started; null while it has none (it joined one already going, or none started). */
export async function runOfMessage(
  db: Database,
  orgId: string,
  agentId: string,
  messageId: string,
): Promise<{ id: string; status: (typeof agentRuns.$inferSelect)["status"]; createdAt: Date } | null> {
  const [run] = await db
    .select({ id: agentRuns.id, status: agentRuns.status, createdAt: agentRuns.createdAt })
    .from(agentRuns)
    .where(and(eq(agentRuns.orgId, orgId), eq(agentRuns.triggerMessageId, messageId), eq(agentRuns.agentId, agentId)))
    .limit(1);
  return run ?? null;
}

/** What that run itself answered: never anything else said in the conversation meanwhile. */
export async function answersOfRun(
  db: Database,
  orgId: string,
  runId: string,
  since?: Date,
): Promise<AgentReplyMessage[]> {
  const rows = await db
    .select({ body: messages.body, meta: messages.meta })
    .from(messages)
    .where(
      and(
        eq(messages.orgId, orgId),
        eq(messages.agentRunId, runId),
        isNull(messages.deletedAt),
        since ? gte(messages.createdAt, new Date(since.getTime() - 1000)) : undefined,
      ),
    )
    .orderBy(asc(messages.createdAt))
    .limit(30);
  return rows.filter(isAnswerMessage);
}
