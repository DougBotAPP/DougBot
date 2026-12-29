import { afterEach, expect, test } from "bun:test";
import { currentQueryCount, eq, schema } from "@dougbot/db";
import {
  createChannel,
  createJobHandlers,
  drainOutbox,
  enableCaches,
  issueFromMessage,
  postPersonMessage,
  type StageTiming,
  updateIssue,
} from "../src";
import { type Fixture, setup } from "./fixtures";
import { until } from "./stream-fixtures";

let f: Fixture;
afterEach(async () => {
  enableCaches(false);
  await f?.close();
});

/**
 * Round-trip budget of the hot path (the database may be ~185 ms away): a mention run on warm caches, as a running
 * server makes it. Counts SQL statements; transaction BEGIN/COMMIT are not counted. Raise these only on purpose.
 */
async function mentionRun(options: { askAgent?: boolean; sayNow?: boolean } = {}) {
  let beforeModel = -1;
  const statusPicked = new Set<string>();
  f = await setup({
    ...options,
    reply: (req) => {
      // The agent's call only: the router's (structured output) may run after an agent's answer (ADR 0034).
      if (!req.outputSchema) beforeModel = currentQueryCount();
      return { chunks: [req.outputSchema ? '{"needs_agent":0,"scores":[],"reason":"none"}' : "ok"] };
    },
    judge: (kind, _id, _state, _question, request) => {
      if (kind === "agent_status" && request.runId) statusPicked.add(request.runId);
      return undefined;
    },
  });
  // Its open tasks from private channels it isn't in: hidden from #general, in the same one statement.
  const deps = { db: f.db, pubsub: f.pubsub };
  for (const n of [1, 2, 3]) {
    const secret = await createChannel(f.db, f.owner.id, f.org.id, { name: `secreto-${n}`, visibility: "private" });
    const said = await postPersonMessage(deps, f.owner.id, f.org.id, secret.id, { body: `Cofre ${n}` });
    const issue = await issueFromMessage(deps, f.owner.id, f.org.id, said.id);
    await updateIssue(deps, { type: "person", userId: f.owner.id }, f.org.id, issue.id, {
      assignees: [{ type: "agent", id: f.agent.id }],
    });
  }
  enableCaches();
  let profile: { runId: string; stages: StageTiming[]; total: { queries: number } } | null = null;
  const handlers = createJobHandlers({
    ...f.jobDeps,
    statusJudge: true,
    onRunProfile: (p) => {
      profile = p;
    },
  });
  // Warm the caches like a running server would have them (agent, org, channel, scopes).
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body: "@dev warm up" });
  await drainOutbox(f.db, handlers);

  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body: "@dev hi" });
  await drainOutbox(f.db, handlers);
  expect(beforeModel).toBeGreaterThan(0);
  expect(profile).not.toBeNull();
  const p = profile as unknown as { runId: string; stages: StageTiming[]; total: { queries: number } };
  expect(p.stages.map((s) => s.stage)).toEqual(["claim", "context", "model#1", "turn_end#1", "persist", "events"]);
  // Its status line is still picked, in a request of its own beside the run (ADR 0084 §8), counted in neither.
  await until(() => statusPicked.has(p.runId), "the run's status pick");
  return { beforeModel, total: p.total.queries, runId: p.runId };
}

test("claim → model request stays within 13 statements; a whole mention run within 21", async () => {
  const run = await mentionRun();
  // Kept tight on purpose: empty org resources are skipped via cached presence flags, and hot metadata
  // (agent, channel, org settings, connections, sandbox, conversation brain) stays cached across turns.
  expect(run.beforeModel).toBeLessThanOrEqual(13);
  expect(run.total).toBeLessThanOrEqual(21);
});

test("with tools, as every production run has them (find_agent among them): within 13 before the model call, 21 in all", async () => {
  const run = await mentionRun({ askAgent: true, sayNow: true });
  expect(run.beforeModel).toBeLessThanOrEqual(13);
  expect(run.total).toBeLessThanOrEqual(21);
});

test("the run keeps its stage profile in its profiles column, for the operator's analytics, and adds no step", async () => {
  const run = await mentionRun();
  const [row] = await f.db
    .select({ profiles: schema.agentRuns.profiles, transcript: schema.agentRuns.transcript })
    .from(schema.agentRuns)
    .where(eq(schema.agentRuns.id, run.runId));
  const kept = (row?.profiles ?? row?.transcript?.profiles) as { stages: StageTiming[] }[] | undefined;
  expect(kept?.map((p) => p.stages.map((s) => s.stage))).toEqual([
    ["claim", "context", "model#1", "turn_end#1", "persist", "events"],
  ]);
  const steps = await f.db
    .select({ data: schema.agentRunSteps.data })
    .from(schema.agentRunSteps)
    .where(eq(schema.agentRunSteps.runId, run.runId));
  expect(steps.some((s) => "profile" in s.data)).toBe(false);
});
