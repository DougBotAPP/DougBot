import { and, type Database, eq, schema } from "@dougbot/db";
import { getAgentCached } from "../agents";
import { cachesEnabled } from "../cache";

/** Whether the agent runs as a CLI session (an agent that isn't there reads off). */
export async function cliSessionOn(db: Pick<Database, "select">, orgId: string, agentId: string): Promise<boolean> {
  if (cachesEnabled() && !("rollback" in db)) {
    const agent = await getAgentCached(db as Database, orgId, agentId);
    return agent?.cliSession === true;
  }
  const [row] = await db
    .select({ on: schema.agents.cliSession })
    .from(schema.agents)
    .where(and(eq(schema.agents.orgId, orgId), eq(schema.agents.id, agentId)));
  return row?.on === true;
}
