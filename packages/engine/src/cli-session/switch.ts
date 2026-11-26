import { and, type Database, eq, isNull, schema } from "@dougbot/db";
import { requireAgentManager } from "../agents";
import { recordAudit } from "../audit";
import { caches } from "../cache";

/**
 * The agent as a CLI session (docs/adr/doug-0068-agent-as-cli-session.md §1): one switch per agent, off by default.
 * On, its computer brain resumes one bound session per conversation, keeps its system prompt and gets what changed in
 * the turn, lists few direct tools and `tool_call`, and a cancel interrupts the turn instead of killing the CLI.
 */
export interface CliSessionSwitch {
  on: boolean;
}

/** Whether the agent runs as a CLI session (an agent that isn't there reads off). */
export async function cliSessionOn(db: Pick<Database, "select">, orgId: string, agentId: string): Promise<boolean> {
  const [row] = await db
    .select({ on: schema.agents.cliSession })
    .from(schema.agents)
    .where(and(eq(schema.agents.orgId, orgId), eq(schema.agents.id, agentId)));
  return row?.on === true;
}

/** The switch as `GET …/cli-session` shows it; only who manages the agent reads it. */
export async function getCliSession(
  db: Database,
  actorId: string,
  orgId: string,
  agentId: string,
): Promise<CliSessionSwitch> {
  await requireAgentManager(db, actorId, orgId, agentId);
  return { on: await cliSessionOn(db, orgId, agentId) };
}

/** Turns it on or off for one agent (who manages it), audited as `agent.cli_session`. */
export async function setCliSession(
  db: Database,
  actorId: string,
  orgId: string,
  agentId: string,
  on: boolean,
): Promise<CliSessionSwitch> {
  await requireAgentManager(db, actorId, orgId, agentId);
  await db.transaction(async (tx) => {
    const [before] = await tx
      .select({ on: schema.agents.cliSession })
      .from(schema.agents)
      .where(and(eq(schema.agents.orgId, orgId), eq(schema.agents.id, agentId), isNull(schema.agents.deletedAt)))
      .for("update");
    if (!before || before.on === on) return;
    await tx
      .update(schema.agents)
      .set({ cliSession: on, updatedAt: new Date() })
      .where(and(eq(schema.agents.orgId, orgId), eq(schema.agents.id, agentId)));
    await recordAudit(tx, {
      orgId,
      actor: { type: "person", id: actorId },
      action: "agent.cli_session",
      target: { type: "agent", id: agentId },
      details: { on },
    });
  });
  caches.agents.delete(`${orgId}:${agentId}`);
  return { on };
}
