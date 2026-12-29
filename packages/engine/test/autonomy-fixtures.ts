import { eq, schema } from "@dougbot/db";
import { createAgent, insertMessage } from "../src";
import type { Fixture } from "./fixtures";

const { agentRuns } = schema;
export async function agentInGeneral(f: Fixture, name: string, handle: string, brakes: Record<string, unknown> = {}) {
  const a = await createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    { name, handle, role: "Dev", credentialId: f.credential.id },
    { model: "claude-sonnet-5-5" },
  );
  await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, agentId: a.id });
  if (Object.keys(brakes).length > 0)
    await f.db.update(schema.agents).set({ autonomyBrakes: brakes }).where(eq(schema.agents.id, a.id));
  return a;
}

/** An agent's message nobody asked for (no run, no person at its root): a routine's or an alert's. */
export const alertFrom = (f: Fixture, agentId: string, body: string) =>
  insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    author: { type: "agent", agentId, runId: null, hop: 1, stretchId: null },
    body,
  });

/** A run of `agentId` working on `trigger`. */
export async function workingRun(
  f: Fixture,
  agentId: string,
  triggerId: string,
  status: "running" | "done" = "running",
) {
  const [run] = await f.db
    .insert(agentRuns)
    .values({
      orgId: f.org.id,
      agentId,
      channelId: f.general.id,
      threadRootId: triggerId,
      triggerMessageId: triggerId,
      trigger: "mention",
      hop: 2,
      status,
    })
    .returning();
  if (!run) throw new Error("no run");
  return run;
}

export async function gateRun(f: Fixture, body: string) {
  const trigger = await alertFrom(f, f.agent.id, body);
  const { id: runId } = await workingRun(f, f.agent.id, trigger.id);
  return { orgId: f.org.id, agentId: f.agent.id, channelId: f.general.id, runId, threadRootId: trigger.id };
}
