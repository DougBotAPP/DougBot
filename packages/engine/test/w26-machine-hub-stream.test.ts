import { afterEach, describe, expect, test } from "bun:test";
import { createMemoryPubSub, type PubSub, type ServerFrame } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { hubBrainLink } from "../src/brains/codex";
import { type BrainStreamEvent, createMachineHub, type MachineHub } from "../src/machine-hub";
import { type Fixture, setup } from "./fixtures";
import { fakeRunner, pairMachine, RUNNER } from "./machine-fixtures";
import { until } from "./stream-fixtures";

let f: Fixture;
const hubs: MachineHub[] = [];
afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.stop();
  await f?.machineHub?.stop();
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

type Request = Extract<ServerFrame, { type: "request" }>;

const brainTurn = (runId = crypto.randomUUID()) => ({
  op: "brain.turn" as const,
  runId,
  kind: "claude_code" as const,
  session: { id: crypto.randomUUID(), resume: true },
  cwd: "",
  system: "",
  prompt: "oi",
  mcp: { token: `agr_${"x".repeat(32)}` },
});

describe("W26 MachineHub direct local brain streaming & async MCP dedupe", () => {
  test("local brain.turn with onBrainEvent delivers 200 events + brain.done with 0 pubsub.publish calls; fallback without onBrainEvent still publishes", async () => {
    f = await setup({ machines: true });
    const basePubsub = createMemoryPubSub();
    let publishCalls = 0;
    const pubsub: PubSub = {
      ...basePubsub,
      publish: async (topic, payload) => {
        if (topic.startsWith("brain:")) publishCalls++;
        return basePubsub.publish(topic, payload);
      },
    };
    const hub = createMachineHub({ db: f.db, pubsub, replicaId: "replica-direct" });
    hubs.push(hub);
    const paired = await pairMachine({ db: f.db, pubsub }, f.owner.id, f.org.id, {
      name: "Mac",
      ...RUNNER,
      exec: true,
    });
    const runner = fakeRunner(hub);
    await runner.hello(paired.token);

    // 1. Direct local callback path (0 pubsub.publish calls)
    const runId = crypto.randomUUID();
    const received: BrainStreamEvent[] = [];
    const call = hub.call<"brain.turn">(paired.machineId, brainTurn(runId), {
      onBrainEvent: (frame) => received.push(frame),
    });
    await until(() => runner.sent.some((s) => s.type === "request" && s.op === "brain.turn"), "brain.turn sent");
    const req = runner.sent.find((s): s is Request => s.type === "request" && s.op === "brain.turn");
    if (!req) throw new Error("missing request");

    for (let i = 0; i < 200; i++) {
      await runner.frame({ type: "brain.event", runId, event: { type: "text_delta", text: "a" } });
    }
    await runner.frame({ type: "brain.done", runId });
    await runner.frame({ type: "result", id: req.id, ok: true, data: { runId, final: { type: "done", text: "ok" } } });
    await call;

    expect(received).toHaveLength(201);
    expect(received.at(-1)?.type).toBe("brain.done");
    expect(publishCalls).toBe(0);

    // 2. hubBrainLink (Codex/CLI brains) uses onBrainEvent directly with 0 pubsub.publish calls and 0 finalGraceMs stall
    const link = hubBrainLink({ hub, pubsub, finalGraceMs: 5_000 });
    const runId2 = crypto.randomUUID();
    const linkEvents: unknown[] = [];
    const t0 = performance.now();
    const linkTurn = link.turn(
      paired.machineId,
      {
        runId: runId2,
        kind: "codex",
        session: { id: crypto.randomUUID(), resume: false },
        cwd: "",
        system: "",
        prompt: "hi",
        mcp: { token: `agr_${"y".repeat(32)}` },
      },
      { signal: new AbortController().signal, onEvent: (ev) => linkEvents.push(ev) },
    );
    await until(
      () => runner.sent.some((s) => s.type === "request" && s.op === "brain.turn" && s.runId === runId2),
      "codex turn sent",
    );
    const req2 = runner.sent.find(
      (s): s is Request => s.type === "request" && s.op === "brain.turn" && s.runId === runId2,
    );
    if (!req2) throw new Error("missing req2");
    await runner.frame({ type: "brain.event", runId: runId2, event: { type: "text_delta", text: "hello" } });
    await runner.frame({ type: "brain.done", runId: runId2 });
    await runner.frame({
      type: "result",
      id: req2.id,
      ok: true,
      data: { runId: runId2, final: { type: "done", text: "hello" } },
    });
    await linkTurn;
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(publishCalls).toBe(0);
    expect(linkEvents.length).toBeGreaterThanOrEqual(2);

    // 3. Fallback without onBrainEvent still publishes on pubsub
    const runId3 = crypto.randomUUID();
    const call3 = hub.call<"brain.turn">(paired.machineId, brainTurn(runId3));
    await until(
      () => runner.sent.some((s) => s.type === "request" && s.op === "brain.turn" && s.runId === runId3),
      "fallback turn sent",
    );
    const req3 = runner.sent.find(
      (s): s is Request => s.type === "request" && s.op === "brain.turn" && s.runId === runId3,
    );
    if (!req3) throw new Error("missing req3");
    await runner.frame({ type: "brain.event", runId: runId3, event: { type: "text_delta", text: "z" } });
    await runner.frame({ type: "brain.done", runId: runId3 });
    await runner.frame({
      type: "result",
      id: req3.id,
      ok: true,
      data: { runId: runId3, final: { type: "done", text: "z" } },
    });
    await call3;
    expect(publishCalls).toBe(2);
  });

  test("stateless MCP tools bypass machine_mcp_calls DB writes while mutating tools send mcp.result without blocking on UPDATE and drain cleanly", async () => {
    f = await setup({ machines: true });
    const hub = createMachineHub({ db: f.db, pubsub: f.pubsub, replicaId: "replica-mcp" });
    hubs.push(hub);
    let runs = 0;
    hub.setMissionHooks({
      mcp: async (_machineId, frame) => {
        runs++;
        return { ok: true, text: `ran:${frame.tool}:${runs}` };
      },
    });
    const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
      name: "Mac-MCP",
      ...RUNNER,
      exec: true,
    });
    const runner = fakeRunner(hub);
    await runner.hello(paired.token);

    // Stateless read/discovery tool -> 0 rows in machine_mcp_calls, cached on local repeat
    await runner.frame({
      type: "mcp.call",
      callId: "stateless-1",
      taskId: "t",
      tool: "find_tools",
      args: { q: "mail" },
    });
    await until(
      () => runner.sent.some((s) => s.type === "mcp.result" && s.callId === "stateless-1"),
      "stateless result",
    );
    const dbRows1 = await f.db
      .select()
      .from(schema.machineMcpCalls)
      .where(eq(schema.machineMcpCalls.callId, "stateless-1"));
    expect(dbRows1).toHaveLength(0);

    // Repeat of stateless callId -> served from RAM cache (runs stays 1)
    runner.sent.length = 0;
    await runner.frame({
      type: "mcp.call",
      callId: "stateless-1",
      taskId: "t",
      tool: "find_tools",
      args: { q: "mail" },
    });
    await until(
      () => runner.sent.some((s) => s.type === "mcp.result" && s.callId === "stateless-1"),
      "stateless repeat",
    );
    expect(runs).toBe(1);

    // Mutating tool -> persists via async UPDATE, flushed cleanly on drain()
    await runner.frame({
      type: "mcp.call",
      callId: "mutate-1",
      taskId: "t",
      tool: "post_message",
      args: { text: "oi" },
    });
    await until(() => runner.sent.some((s) => s.type === "mcp.result" && s.callId === "mutate-1"), "mutate result");
    expect(runs).toBe(2);
    await hub.stop();
    await hub.drain(2000);
    const [persisted] = await f.db
      .select()
      .from(schema.machineMcpCalls)
      .where(eq(schema.machineMcpCalls.callId, "mutate-1"));
    expect(persisted?.result).toEqual({ ok: true, text: "ran:post_message:2" });
  });
});
