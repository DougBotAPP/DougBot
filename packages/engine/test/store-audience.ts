import { type Database, eq, schema } from "@dougbot/db";
import { caches } from "../src/cache";

/**
 * Writes an agent's stored audience, which nothing in the product changes any more: it decides nothing about talking
 * to the agent and only keeps what was private before (docs/adr/doug-0201-agents-answer-the-whole-team.md).
 */
export async function storeAudience(
  db: Database,
  agentId: string,
  audience: { mode: "everyone" | "people" | "owner"; userIds?: string[]; roleIds?: string[] },
) {
  const [row] = await db
    .update(schema.agents)
    .set({
      audienceMode: audience.mode,
      audienceUserIds: audience.userIds ?? [],
      audienceRoleIds: audience.roleIds ?? [],
    })
    .where(eq(schema.agents.id, agentId))
    .returning();
  if (!row) throw new Error("no agent");
  caches.agents.clear();
  return row;
}
