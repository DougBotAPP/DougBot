import { type Executor, schema } from "@dougbot/db";

type Decision = typeof schema.routingDecisions.$inferInsert;

/** One decision per message. Workers starting runs must win the insert in the same transaction. */
export function insertDecision(
  db: Executor,
  message: { id: string; orgId: string; channelId: string },
  decision: Omit<Decision, "orgId" | "channelId" | "messageId">,
) {
  return db
    .insert(schema.routingDecisions)
    .values({ ...decision, orgId: message.orgId, channelId: message.channelId, messageId: message.id })
    .onConflictDoNothing();
}
