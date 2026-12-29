import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  createJobHandlers,
  drainOutbox,
  heldLaneOf,
  holdForLane,
  LANE_RETRY_MS,
  laneHoldReason,
  MAX_TASK_TURNS,
} from "../src";
import { cliAgent, post, scriptedCli, statusOf } from "./cli-session-fixtures";
import { type Fixture, setup } from "./fixtures";

/** A mailbox and lanes (docs/adr/doug-0068-agent-as-cli-session.md §7). */

let f: Fixture;
afterEach(() => f?.close());

const runs = () => f.db.select().from(schema.agentRuns);

test("server-busy: a CLI session's run past the server's slots stays queued with its reason, and starts once one frees", async () => {
  f = await setup();
  await cliAgent(f);
  const { brain, seen } = scriptedCli(() => [{ type: "done", text: "ok" }]);
  const handlers = (slots: number) =>
    createJobHandlers({
      ...f.jobDeps,
      cliLanes: { slots },
      brains: { claude_code: () => brain },
      machines: { status: async (id) => statusOf(id) },
    });
  await post(f, "@dev oi");
  await drainOutbox(f.db, handlers(0));
  const [held] = await runs();
  expect(held?.status).toBe("queued");
  expect(await heldLaneOf(f.db, held?.id as string)).toBe("server-busy");
  expect(seen).toHaveLength(0);
  const retry = (await f.db.select().from(schema.outbox)).filter((j) => j.dedupeKey?.includes(":lane:"));
  expect(retry.length).toBeGreaterThanOrEqual(1);
  expect((retry[0]?.nextAttemptAt.getTime() ?? 0) - Date.now()).toBeLessThanOrEqual(LANE_RETRY_MS + 1000);

  // A slot: the same run starts, its hold cleared.
  await f.db.update(schema.outbox).set({ nextAttemptAt: new Date(0) });
  await drainOutbox(f.db, handlers(4));
  expect(seen).toHaveLength(1);
  const [ran] = await runs();
  expect(ran?.status).toBe("done");
});

test("task-limit: at most four side tasks of one agent at work; its conversation still goes; an agent with it off never waits", async () => {
  f = await setup();
  await cliAgent(f);
  await post(f, "@dev oi");
  const [first] = await runs();
  if (!first) throw new Error("no run");
  for (let i = 0; i < MAX_TASK_TURNS + 1; i++) {
    const [m] = await f.db
      .insert(schema.messages)
      .values({
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: `t${i}`,
      })
      .returning();
    await f.db
      .insert(schema.agentRuns)
      .values({ ...first, id: crypto.randomUUID(), triggerMessageId: m?.id as string, threadRootId: m?.id as string });
  }
  const all = await runs();
  expect(all.length).toBe(MAX_TASK_TURNS + 2);
  const [main, task, ...busy] = all;
  for (const r of busy)
    await f.db
      .update(schema.agentRuns)
      .set({ status: "running", background: true })
      .where(eq(schema.agentRuns.id, r.id));
  await f.db
    .update(schema.agentRuns)
    .set({ background: true })
    .where(eq(schema.agentRuns.id, task?.id as string));

  expect(await holdForLane(f.db, task?.id as string)).toBe(true);
  expect(await heldLaneOf(f.db, task?.id as string)).toBe("task-limit");
  expect(await holdForLane(f.db, main?.id as string)).toBe(false);

  await f.db.update(schema.agents).set({ cliSession: false }).where(eq(schema.agents.id, f.agent.id));
  expect(await holdForLane(f.db, task?.id as string)).toBe(false);
});

test("heldLaneOf restricts to kind='context' and laneHoldReason skips tasks subquery for main runs and fast-paths slots<=0", async () => {
  f = await setup();
  await cliAgent(f);
  await post(f, "@dev oi");
  const [run] = await runs();
  if (!run) throw new Error("no run");

  // A non-context step containing heldLane is ignored; context step is read via (run_id, kind) index.
  await f.db.insert(schema.agentRunSteps).values([
    { orgId: f.org.id, runId: run.id, seq: 1, kind: "context", data: { heldLane: "server-busy" } },
    { orgId: f.org.id, runId: run.id, seq: 2, kind: "tool_result", data: { heldLane: "task-limit" } },
  ]);
  const heldStmts = await statementsDuring(async () => {
    expect(await heldLaneOf(f.db, run.id)).toBe("server-busy");
  });
  expect(heldStmts.some((s) => s.includes('"kind" ='))).toBe(true);

  // slots <= 0 short-circuits without hitting Postgres.
  const zeroSlotStmts = await statementsDuring(async () => {
    expect(await laneHoldReason(f.db, run, { slots: 0 })).toBe("server-busy");
  });
  expect(zeroSlotStmts).toHaveLength(0);

  // Non-side-task main run skips the tasks subquery and bounds server count with LIMIT.
  const mainStmts = await statementsDuring(async () => {
    expect(await laneHoldReason(f.db, run, { slots: 16 })).toBeNull();
  });
  expect(mainStmts).toHaveLength(1);
  expect(mainStmts[0]).toContain("limit");
  expect(mainStmts[0]).not.toContain("work_id is not null");
});
