import { eq, schema } from "@dougbot/db";
import { addChannelMember } from "../src";
import { addMember, type Fixture } from "./fixtures";
import { storeAudience } from "./store-audience";

/** What the owner kept private, each with a word of its own to look for. */
export const INSTRUCTION = "MARK-INSTRUCTION-4417";
export const GOAL = "MARK-GOAL-4417";
export const MEMORY = "MARK-MEMORY-4417";

/**
 * `@dev` belongs to the workspace's owner, its workings kept to them (docs/adr/doug-0201-agents-answer-the-whole-team.md
 * §3), and Bia, a plain member, shares #general with it.
 */
export async function ownedAgent(f: Fixture) {
  const bia = await addMember(f.db, f.org.id, "member", "Bia");
  await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: bia.id });
  await f.db
    .update(schema.agents)
    .set({
      ownerUserId: f.owner.id,
      instructions: `Keep the calendar. ${INSTRUCTION}.`,
      goal: { goal: `Nothing is late. ${GOAL}.`, doneWhen: ["The week is planned"] },
    })
    .where(eq(schema.agents.id, f.agent.id));
  return { agent: await storeAudience(f.db, f.agent.id, { mode: "owner" }), bia };
}

/** One active memory, the agent's own unless `over` says otherwise. */
export async function keep(
  f: Fixture,
  content: string,
  over: Partial<typeof schema.contextItems.$inferInsert> = {},
): Promise<string> {
  const [item] = await f.db
    .insert(schema.contextItems)
    .values({
      orgId: f.org.id,
      kind: "fact",
      scopeType: "agent",
      scopeId: f.agent.id,
      agentId: f.agent.id,
      content,
      pinned: true,
      trust: "high",
      createdByKind: "person",
      createdById: f.owner.id,
      ...over,
    })
    .returning();
  if (!item) throw new Error("no item");
  return item.id;
}
