import { afterEach, expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  appendWorkEvents,
  type Brain,
  type BrainEvent,
  createJobHandlers,
  drainOutbox,
  projectRun,
  recordedBrain,
  workEventsOf,
} from "../src";
import { cliAgent, post, scriptedCli, statusOf } from "./cli-session-fixtures";
import { type Fixture, setup } from "./fixtures";

/** Events and projections (docs/adr/doug-0068-agent-as-cli-session.md §9). */

let f: Fixture;
afterEach(() => f?.close());

test("the fold: turns, tools, usage, the last turn's state and text", () => {
  const p = projectRun([
    { seq: 1, type: "turn_started", payload: {} },
    { seq: 2, type: "tool_called", payload: { id: "t1", name: "Bash", isError: false } },
    { seq: 3, type: "usage", payload: { input: 10, output: 2 } },
    { seq: 4, type: "turn_failed", payload: { code: "plan_limit" } },
    { seq: 5, type: "turn_started", payload: {} },
    { seq: 6, type: "steer_read", payload: { uuids: ["u1"] } },
    { seq: 7, type: "turn_done", payload: { text: "Feito." } },
  ]);
  expect(p).toEqual({
    turns: 2,
    state: "done",
    tools: [{ id: "t1", name: "Bash", isError: false }],
    text: "Feito.",
    steered: ["u1"],
    inputTokens: 10,
    outputTokens: 2,
    lastError: "plan_limit",
  });
});

test("on: a CLI session's turns are logged in order, and their projection agrees with the run", async () => {
  f = await setup();
  await cliAgent(f);
  const { brain } = scriptedCli(() => [
    { type: "tool_call", id: "t1", name: "Bash", input: { command: "ls" }, executed: { content: "a.txt" } },
    { type: "usage", input: 40, output: 5, source: "plan", model: "claude-sonnet-5-5" },
    { type: "done", text: "Achei o a.txt." },
  ]);
  const handlers = createJobHandlers({
    ...f.jobDeps,
    brains: { claude_code: () => brain },
    machines: { status: async (id) => statusOf(id) },
  });
  await post(f, "@dev o que tem na pasta?");
  await drainOutbox(f.db, handlers);
  const [run] = await f.db.select().from(schema.agentRuns);
  if (!run) throw new Error("no run");
  const events = await workEventsOf(f.db, f.org.id, run.id);
  expect(events.map((e) => [e.seq, e.type])).toEqual([
    [1, "turn_started"],
    [2, "tool_called"],
    [3, "usage"],
    [4, "turn_done"],
  ]);
  expect(run.status).toBe("done");
  const projected = projectRun(events);
  expect(projected).toMatchObject({ turns: 1, state: "done", text: "Achei o a.txt.", inputTokens: 40 });
  expect(projected.tools.map((t) => t.name)).toEqual(["Bash"]);
  expect((await f.db.select().from(schema.agentWorkEvents))[0]?.orgId).toBe(f.org.id);
});

test("appendWorkEvents batches sequential inserts in one statement and recordedBrain coalesces bursts cleanly", async () => {
  f = await setup();
  const runRef = { id: Bun.randomUUIDv7(), orgId: f.org.id, agentId: f.agent.id };

  const batchStmts = await statementsDuring(async () => {
    await appendWorkEvents(f.db, runRef, [
      { type: "turn_started", payload: { session: "s1", resume: false } },
      { type: "tool_started", payload: { id: "t1", name: "Bash" } },
      { type: "tool_called", payload: { id: "t1", name: "Bash", isError: false, ran: true } },
      { type: "turn_done", payload: { text: "ok" } },
    ]);
  });
  expect(batchStmts.filter((s) => s.includes("agent_work_events"))).toHaveLength(1);
  // Second batch continues numbering strictly after the previous max seq.
  await appendWorkEvents(f.db, runRef, [
    { type: "turn_started", payload: { session: "s1", resume: true } },
    { type: "turn_done", payload: { text: "ok2" } },
  ]);
  const stored = await workEventsOf(f.db, f.org.id, runRef.id);
  expect(stored.map((e) => [e.seq, e.type])).toEqual([
    [1, "turn_started"],
    [2, "tool_started"],
    [3, "tool_called"],
    [4, "turn_done"],
    [5, "turn_started"],
    [6, "turn_done"],
  ]);

  // Burst of 40 tool events coalesces while a write is in flight (simulate realistic 5ms Postgres RTT).
  const burstRun = { id: Bun.randomUUIDv7(), orgId: f.org.id, agentId: f.agent.id };
  const burstBrain: Brain = {
    kind: "claude_code",
    async *run(): AsyncGenerator<BrainEvent> {
      for (let i = 0; i < 20; i++) {
        yield { type: "tool_started", id: `t${i}`, name: "Bash" };
        yield { type: "tool_call", id: `t${i}`, name: "Bash", input: {}, executed: { content: "ok" } };
      }
      yield { type: "done", text: "all done" };
    },
  };
  let executeCalls = 0;
  const slowDb = {
    execute: async (query: Parameters<typeof f.db.execute>[0]) => {
      executeCalls++;
      await new Promise((r) => setTimeout(r, 5));
      return f.db.execute(query);
    },
  } as unknown as typeof f.db;
  const recorded = recordedBrain(burstBrain, slowDb, burstRun);
  const seen: string[] = [];
  for await (const ev of recorded.run({ system: "", messages: [], tools: [] } as never, {} as never)) {
    seen.push(ev.type);
  }
  expect(seen.at(-1)).toBe("done");
  // Coalesced 42 events into 2 SQL calls (turn_started + 1 batched insert for the remaining 41 events).
  expect(executeCalls).toBeLessThanOrEqual(2);
  const burstEvents = await workEventsOf(f.db, f.org.id, burstRun.id);
  expect(burstEvents).toHaveLength(42);
  expect(burstEvents.map((e) => e.seq)).toEqual(Array.from({ length: 42 }, (_, i) => i + 1));
  expect(burstEvents[0]?.type).toBe("turn_started");
  expect(burstEvents.at(-1)?.type).toBe("turn_done");

  // Early consumer break still drains queued events via finally.
  const brokenRun = { id: Bun.randomUUIDv7(), orgId: f.org.id, agentId: f.agent.id };
  const earlyBrain = recordedBrain(burstBrain, f.db, brokenRun);
  for await (const ev of earlyBrain.run({ system: "", messages: [], tools: [] } as never, {} as never)) {
    if (ev.type === "tool_call") break;
  }
  const drained = await workEventsOf(f.db, f.org.id, brokenRun.id);
  expect(drained.map((e) => [e.seq, e.type])).toEqual([
    [1, "turn_started"],
    [2, "tool_started"],
    [3, "tool_called"],
  ]);
});
