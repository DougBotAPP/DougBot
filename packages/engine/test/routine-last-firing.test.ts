import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { createAgent, createOrganization, insertMessage, lastFiringSteps } from "../src";
import { type Fixture, setup } from "./fixtures";

/**
 * Which run is a routine's last firing (`lastFiringSteps`, docs/adr/doug-0068-agent-as-cli-session.md, addendum
 * 2026-12-06), and that finding it walks the agent's runs instead of joining every workspace's messages. The caller
 * takes an error as "no steps", so each test here reads a real firing's steps, never only a null.
 */

let f = undefined as unknown as Fixture;
let home = undefined as unknown as Place;
const routineId = crypto.randomUUID();
beforeEach(async () => {
  f = await setup();
  home = { orgId: f.org.id, channelId: f.general.id, agentId: f.agent.id };
});
afterEach(() => f?.close());

interface Place {
  orgId: string;
  channelId: string;
  agentId: string;
}

const brief = (id: string) => ({ routineBrief: { routineId: id, routineRunId: crypto.randomUUID() } });

/** A run a routine's message started, `minutesAgo`; `command` is the one its only step ran (null: it ran none). */
async function firing(
  minutesAgo: number,
  command: string | null,
  over: { meta?: Record<string, unknown>; status?: "done" | "failed" | "running"; at?: Place } = {},
) {
  const { orgId, channelId, agentId } = over.at ?? home;
  const createdAt = new Date(Date.now() - minutesAgo * 60_000);
  const trigger = await insertMessage(f.db, {
    orgId,
    channelId,
    author: { type: "agent", agentId, runId: null, hop: 1, stretchId: null },
    body: "Hora da rotina",
    meta: over.meta ?? brief(routineId),
    createdAt,
  });
  const run = { id: Bun.randomUUIDv7(), orgId, agentId, triggerMessageId: trigger.id };
  await f.db.insert(schema.agentRuns).values({
    ...run,
    channelId,
    threadRootId: trigger.id,
    trigger: "mention",
    hop: 1,
    status: over.status ?? "done",
    background: true,
    createdAt,
  });
  if (command) {
    await f.db.insert(schema.agentRunSteps).values([
      {
        orgId,
        runId: run.id,
        seq: 1,
        kind: "tool_call",
        data: { name: "Bash", toolUseId: "t1", builtIn: true, input: { command } },
      },
      { orgId, runId: run.id, seq: 2, kind: "tool_result", data: { name: "Bash", toolUseId: "t1" } },
    ]);
  }
  return run;
}

const now = (meta?: Record<string, unknown>) => firing(0, null, { status: "running", meta });

describe("a routine's last firing", () => {
  test("is its newest finished run with steps: not another routine's, one with no tool call, or a failed one", async () => {
    await firing(60, "ls /older");
    await firing(50, "ls /last");
    await firing(40, "ls /another-routine", { meta: brief(crypto.randomUUID()) });
    await firing(30, "ls /not-a-routine", { meta: {} });
    await firing(20, null);
    await firing(10, "ls /failed", { status: "failed" });
    const steps = await lastFiringSteps(f.db, await now());
    expect(steps).toContain("$ ls /last (completed)");
    expect(steps).not.toContain("/older");
  });

  test("is never another agent's or another workspace's run", async () => {
    const ops = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Ops", handle: "ops", role: "Ops", instructions: "Help.", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    const { organization: other, general } = await createOrganization(f.db, f.owner.id, { name: "Other" });
    const [theirs] = await f.db.select().from(schema.agents).where(eq(schema.agents.orgId, other.id));
    if (!theirs) throw new Error("no agent in the other workspace");
    const elsewhere = { orgId: other.id, channelId: general.id, agentId: theirs.id };
    await firing(20, "ls /another-agent", { at: { ...home, agentId: ops.id } });
    const theirRun = await firing(10, "ls /another-workspace", { at: elsewhere });
    // A run of ours whose trigger is the other workspace's message: that message says nothing about our run.
    const crossed = await firing(5, "ls /crossed", { meta: {} });
    await f.db
      .update(schema.agentRuns)
      .set({ triggerMessageId: theirRun.triggerMessageId })
      .where(eq(schema.agentRuns.id, crossed.id));
    const run = await now();
    expect(await lastFiringSteps(f.db, run)).toBeNull();
    await firing(50, "ls /ours");
    expect(await lastFiringSteps(f.db, run)).toContain("$ ls /ours (completed)");
  });

  test("is found by `meta.routine.id` as well as by its brief", async () => {
    await firing(50, "ls /by-routine", { meta: { routine: { id: routineId } } });
    expect(await lastFiringSteps(f.db, await now())).toContain("$ ls /by-routine (completed)");
    await firing(40, "ls /by-brief");
    expect(await lastFiringSteps(f.db, await now({ routine: { id: routineId } }))).toContain("$ ls /by-brief");
  });

  test("is found when its trigger's id is there twice: an id is unique only with its date", async () => {
    const last = await firing(50, "ls /last");
    const [trigger] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, last.triggerMessageId));
    if (!trigger) throw new Error("no trigger");
    await f.db.insert(schema.messages).values({ ...trigger, createdAt: new Date(trigger.createdAt.getTime() + 1000) });
    expect(await lastFiringSteps(f.db, await now())).toContain("$ ls /last (completed)");
  });

  test("is looked for among the agent's runs, with no join of the messages", async () => {
    await firing(50, "ls /last");
    const run = await now();
    let steps = "";
    const statements = await statementsDuring(async () => {
      steps = (await lastFiringSteps(f.db, run)) ?? "";
    });
    expect(steps).toContain("$ ls /last (completed)");
    const finding = statements.filter((s) => s.includes('from "agent_runs"') && s.includes("routineBrief"));
    expect(finding).toHaveLength(1);
    expect(finding[0]).not.toMatch(/join "messages"/);
    // The run's columns keep their table's name in there: a bare "org_id" would be the message's own.
    expect(finding[0]).toContain('m.org_id = "agent_runs"."org_id" and m.id = "agent_runs"."trigger_message_id"');
  });
});
