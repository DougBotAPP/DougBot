import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import {
  activeRunsIn,
  addRunStep,
  canTransition,
  InvalidRunTransitionError,
  RUN_TRANSITIONS,
  type RunStatus,
  transitionRun,
} from "../src";
import { turnCalls } from "../src/continuation";
import { type Fixture, setup } from "./fixtures";

describe("state machine", () => {
  test("allowed transitions", () => {
    const all = Object.keys(RUN_TRANSITIONS) as RunStatus[];
    const edges = all.flatMap((from) => all.filter((to) => canTransition(from, to)).map((to) => `${from}->${to}`));
    expect(edges.sort()).toEqual(
      [
        "queued->running",
        "queued->failed",
        "running->waiting_approval",
        "running->done",
        "running->failed",
        "waiting_approval->running",
        "waiting_approval->failed",
        "running->waiting_input",
        "waiting_input->running",
        "waiting_input->failed",
        "queued->canceled",
        "running->canceled",
        "waiting_approval->canceled",
        "waiting_input->canceled",
      ].sort(),
    );
  });
});

describe("transitionRun", () => {
  let f: Fixture;
  let runId: string;
  beforeEach(async () => {
    f = await setup();
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: crypto.randomUUID(),
        triggerMessageId: crypto.randomUUID(),
        trigger: "mention",
        hop: 1,
      })
      .returning();
    runId = run?.id ?? "";
  });
  afterEach(() => f.close());

  test("walks the happy path with an approval pause, stamping times", async () => {
    const running = await transitionRun(f.db, runId, "queued", "running");
    expect(running?.startedAt).toBeInstanceOf(Date);
    await transitionRun(f.db, runId, "running", "waiting_approval");
    const resumed = await transitionRun(f.db, runId, "waiting_approval", "running");
    expect(resumed?.startedAt?.getTime()).toBe(running?.startedAt?.getTime() ?? 0);
    const done = await transitionRun(f.db, runId, "running", "done");
    expect(done?.status).toBe("done");
    expect(done?.finishedAt).toBeInstanceOf(Date);
  });

  test("the work it is doing now: a first start counts from its creation, a return to work from that moment", async () => {
    const created = new Date(Date.now() - 120_000);
    await f.db.update(schema.agentRuns).set({ createdAt: created }).where(eq(schema.agentRuns.id, runId));
    const working = async () => (await activeRunsIn(f.db, f.org.id, f.general.id)).find((r) => r.runId === runId);
    // Queued, then started: no moment of its own yet, so the person who wrote to it counts from their message.
    const started = await transitionRun(f.db, runId, "queued", "running");
    expect(started?.workingSince).toBeNull();
    expect((await working())?.workingMs).toBeGreaterThanOrEqual(120_000);
    // Back from a wait (an approval, an answer): it counts from now, and its first start stays where it was.
    await transitionRun(f.db, runId, "running", "waiting_input");
    const resumed = await transitionRun(f.db, runId, "waiting_input", "running");
    expect(resumed?.workingSince).toBeInstanceOf(Date);
    expect(resumed?.startedAt?.getTime()).toBe(started?.startedAt?.getTime() ?? 0);
    const now = await working();
    expect(now?.workingMs).toBeLessThan(60_000);
    expect(now?.startedAt).toBe(started?.startedAt?.toISOString() ?? "");
  });

  test("compare-and-set: a stale `from` changes nothing", async () => {
    await transitionRun(f.db, runId, "queued", "running");
    expect(await transitionRun(f.db, runId, "queued", "running")).toBeNull();
  });

  test("illegal transitions throw before touching the database", async () => {
    await expect(transitionRun(f.db, runId, "queued", "done")).rejects.toBeInstanceOf(InvalidRunTransitionError);
    await expect(transitionRun(f.db, runId, "done", "running")).rejects.toBeInstanceOf(InvalidRunTransitionError);
    const [row] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, runId));
    expect(row?.status).toBe("queued");
  });

  // 1f5e261f75. A checkpoint consumes no work, so even repeated checkpoints cannot subtract work.
  test("progress across turns and the judge's evidence use the same tool steps", async () => {
    const run = { id: runId, orgId: f.org.id };
    let executed = 0;
    let repeats = 0;
    for (const prefix of ["", "mcp__dougbot__"]) {
      const completed = new Set<string>();
      for (const isError of [true, false, false, true]) {
        for (const tool of ["say_now", "finish_stage", "web_fetch", "web_search"]) {
          const name = prefix + tool;
          const toolUseId = crypto.randomUUID();
          const input = { query: "RFC 9000", why: toolUseId };
          await addRunStep(f.db, run, "tool_call", { name, toolUseId, input });
          await addRunStep(f.db, run, "tool_result", { name, toolUseId, isError, content: "RFC 9000" });
          if (tool.startsWith("web_")) {
            executed++;
            if (completed.has(name)) repeats++;
            if (!isError) completed.add(name);
          }
        }
        const { result, queries } = await countQueries(async () => {
          const calls = await turnCalls(f.db, run);
          return { repeated: calls.repeated, tried: calls.tried() };
        });
        expect(queries).toBe(1);
        expect(executed - result.repeated).toBe(executed - repeats);
        expect(result.tried.some((line) => line.includes("say_now"))).toBe(false);
        expect(result.tried.filter((line) => line.includes("web_"))).toHaveLength(executed);
      }
    }
  });

  test("steps are numbered in order", async () => {
    const run = { id: runId, orgId: f.org.id };
    await addRunStep(f.db, run, "context", { a: 1 });
    await addRunStep(f.db, run, "model_call", { b: 2 });
    const steps = await f.db.select().from(schema.agentRunSteps).where(eq(schema.agentRunSteps.runId, runId));
    expect(steps.map((s) => [s.seq, s.kind])).toEqual([
      [1, "context"],
      [2, "model_call"],
    ]);
  });

  test("a step that loses the race for its number takes the next one instead of failing the run", async () => {
    const run = { id: runId, orgId: f.org.id };
    await f.db.execute(sql`create function take_first() returns trigger language plpgsql as $$
      begin
        insert into agent_run_steps (id, org_id, run_id, seq, kind, data)
        values (gen_random_uuid(), new.org_id, new.run_id, new.seq, 'model_call', '{}');
        return new;
      end $$`);
    await f.db.execute(sql`create trigger take_first before insert on agent_run_steps
      for each row when (new.kind = 'context' and new.seq = 1) execute function take_first()`);
    await f.db.transaction(async (tx) => {
      const { queries } = await countQueries(() => addRunStep(tx, run, "context", {}));
      expect(queries).toBe(2);
    });
    const steps = await f.db
      .select()
      .from(schema.agentRunSteps)
      .where(eq(schema.agentRunSteps.runId, runId))
      .orderBy(schema.agentRunSteps.seq);
    expect(steps.map((s) => [s.seq, s.kind])).toEqual([
      [1, "model_call"],
      [2, "context"],
    ]);
  });
});
