import { afterEach, describe, expect, test } from "bun:test";
import { brainTopic, createMemoryPubSub, MACHINE_PROTOCOL_VERSION, type MachineRequest } from "@dougbot/adapters";
import { countQueries, eq, schema } from "@dougbot/db";
import type { ModelMessage, ModelRequest, SystemBlock } from "@dougbot/providers";
import { lookupCase } from "../eval/table-lookup";
import {
  addChannelMember,
  type BrainEvent,
  type BrainTurn,
  buildRunContext,
  createClaudeCodeBrain,
  createJobHandlers,
  drainOutbox,
  ensureThreadSummary,
  insertMessage,
  isParallelReadCall,
  postPersonMessage,
  routeMessage,
  type ToolDefinition,
  toTurns,
} from "../src";
import { CodexBrain } from "../src/brains/codex";
import { ModelBrain } from "../src/brains/model";
import { CLOCK_SKEW_MARGIN_MS, waitForBurst } from "../src/burst";
import type { MachineStatus } from "../src/machine-hub";
import type { Message } from "../src/messages";
import { prefixCheck, prefixHashes } from "../src/prompt-prefix";
import { flushRunHeartbeats, registerRunHeartbeat } from "../src/run-heartbeat";
import { presentTools, toolGroupKey } from "../src/tools/directory";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

describe("prompt-cache prefix stability across multi-turn follow-ups", () => {
  test("thread summary refresh stays in turn notes and does not break the cached prefix", async () => {
    let version = 0;
    const fx = await setup({
      reply: (req) =>
        JSON.stringify(req.system).includes("short summaries")
          ? { chunks: [`Summary v${++version}`] }
          : { chunks: ["ok"] },
    });
    f = fx;
    const say = (body: string, threadId?: string, asAgent = false) =>
      insertMessage(fx.db, {
        orgId: fx.org.id,
        channelId: fx.general.id,
        ...(threadId ? { threadId } : {}),
        author: asAgent
          ? { type: "agent", agentId: fx.agent.id, runId: null, hop: 0, stretchId: null }
          : { type: "person", userId: fx.owner.id },
        body,
      });
    const root = await say("launch plan");
    // Alternate person/agent messages so the oldest kept message in the cut window is always an agent message,
    // keeping messages[0] pinned to `root` across turns so any prefix break isolates the thread summary alone.
    for (let i = 0; i < 24; i++) await say(`detail ${i}`, root.id, i % 2 === 1);
    await ensureThreadSummary(fx.context, fx.org.id, root.id, { force: true });
    const handlers = createJobHandlers({ ...fx.jobDeps, contextMessages: 16 });

    const ask = async (body: string) => {
      await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
        body,
        threadId: root.id,
      });
      await drainOutbox(fx.db, handlers);
    };

    await ask("@dev first question?");
    await ask("@dev second question?");
    // Refresh the stored summary directly between turn 2 and turn 3 (simulating a background refresh mid-thread).
    await ensureThreadSummary(fx.context, fx.org.id, root.id, { force: true });
    await ask("@dev third question?");

    const agentCalls = fx.provider.calls
      .map((c) => c.request)
      .filter((r) => !JSON.stringify(r.system).includes("short summaries"));
    expect(agentCalls).toHaveLength(3);
    const turn2 = agentCalls[1] as ModelRequest;
    const turn3 = agentCalls[2] as ModelRequest;
    const check = prefixCheck(prefixHashes(turn3), prefixHashes(turn2));
    expect(check.broke).toBeNull();
    expect(check.changed).toEqual([]);
    expect(turn2.notes?.text).toContain("Earlier in this thread (summary)");
    expect(turn3.notes?.text).toContain("Earlier in this thread (summary)");
    expect(turn3.notes?.text).not.toBe(turn2.notes?.text);
  });

  test("reportRanges and tableLookup keep historical messages byte-identical across follow-up questions", () => {
    const names = new Map([
      ["p", "Ana"],
      ["a", "Dev"],
    ]);
    const rows = Array.from({ length: 120 }, (_, i) => `Pedido OT-${4300 + i} | Doca azul | Remessa aceita.`);
    const base = {
      authorUserId: "p",
      authorAgentId: null,
      authorType: "person",
      channelId: "c",
      threadId: null,
      origin: "app",
      meta: {},
      createdAt: new Date(1),
    } as unknown as Message;
    const reply0 = {
      ...base,
      id: "r0",
      authorUserId: null,
      authorAgentId: "a",
      authorType: "agent",
      body: "Recebi.",
    } as Message;

    const reportMsg = { ...base, id: "m0", body: rows.join("\n") } as Message;
    const q1 = { ...base, id: "q1", body: "Qual a situação do pedido OT-4320?" } as Message;
    const r1 = { ...reply0, id: "r1", body: "Doca azul." } as Message;
    const q2 = { ...base, id: "q2", body: "Qual a situação do pedido OT-4380?" } as Message;
    const rt1 = toTurns([reportMsg, reply0, q1], "a", names, q1.id, { readReports: true });
    const rt2 = toTurns([reportMsg, reply0, q1, r1, q2], "a", names, q2.id, { readReports: true });
    expect(rt1[0]?.content).toBe(rt2[0]?.content);
    expect(String(rt1.at(-1)?.content)).toContain("OT-4320");
    expect(String(rt2.at(-1)?.content)).toContain("OT-4380");

    const lc = lookupCase(0);
    const tableMsg = { ...base, id: "t0", body: lc.body } as Message;
    const tq1 = { ...base, id: "tq1", body: "Qual é o ramal do pedido OS-4347?" } as Message;
    const tq2 = { ...base, id: "tq2", body: "Qual é o ramal do pedido OS-4348?" } as Message;
    const tt1 = toTurns([tableMsg, reply0, tq1], "a", names, tq1.id, { readReports: true });
    const tt2 = toTurns([tableMsg, reply0, tq1, r1, tq2], "a", names, tq2.id, { readReports: true });
    expect(tt1[0]?.content).toBe(tt2[0]?.content);
    expect(String(tt1.at(-1)?.content)).toContain("OS-4347");
    expect(String(tt2.at(-1)?.content)).toContain("OS-4348");
  });

  test("unreachedLine and googleDoc directives do not mutate earlier history turns", async () => {
    const names = new Map([
      ["p", "Ana"],
      ["a", "Dev"],
    ]);
    const base = {
      authorUserId: "p",
      authorAgentId: null,
      authorType: "person",
      channelId: "c",
      threadId: null,
      origin: "app",
      meta: {},
      createdAt: new Date(1),
    } as unknown as Message;
    const agentMsg = (id: string, body: string, meta: Record<string, unknown> = {}) =>
      ({
        ...base,
        id,
        authorUserId: null,
        authorAgentId: "a",
        authorType: "agent",
        body,
        meta,
      }) as Message;

    const u0 = { ...base, id: "u0", body: "fala com a vera" } as Message;
    const a0 = agentMsg("a0", "@vera olha isso", { unreachedAgents: ["vera"] });
    const u1 = { ...base, id: "u1", body: "outra coisa" } as Message;
    const b0 = { ...agentMsg("b0", "oi"), authorAgentId: "other" } as Message;
    const u2 = { ...base, id: "u2", body: "e aí?" } as Message;
    const a1 = agentMsg("a1", "ok");
    const u3 = { ...base, id: "u3", body: "próximo assunto" } as Message;

    const t1 = toTurns([u0, a0, u1, b0, u2], "a", names, u2.id, { canAddAgents: true });
    const t2 = toTurns([u0, a0, u1, b0, u2, a1, u3], "a", names, u3.id, { canAddAgents: true });
    expect(t1.slice(0, 2)).toEqual(t2.slice(0, 2));
    expect(String(t1[2]?.content)).toContain("[Not delivered]: @vera");
    expect(String(t2[2]?.content)).not.toContain("[Not delivered]");

    // In buildRunContext, meta.googleDoc is carried in turn notes so message history stays immutable across turns.
    f = await setup();
    const docMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "ajusta esse trecho",
      meta: {
        googleDoc: {
          documentId: "doc-1",
          tabId: null,
          revisionId: "rev-1",
          start: 1,
          end: 5,
          excerpt: "hello",
          note: "melhora",
          agentId: f.agent.id,
          connectionId: "conn-1",
        },
      },
    });
    const [run1] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        channelId: f.general.id,
        threadRootId: docMsg.id,
        triggerMessageId: docMsg.id,
        agentId: f.agent.id,
        status: "running",
        trigger: "mention",
        hop: 0,
      })
      .returning();
    if (!run1) throw new Error("expected run row");
    const ctx1 = await buildRunContext(f.db, run1, f.agent, { maxMessages: 20, trigger: docMsg });
    expect(ctx1.system.some((b) => b.turn && b.text.includes("Google Docs request"))).toBe(true);
    expect(JSON.stringify(ctx1.messages)).not.toContain("Google Docs request");
  });
});

describe("parallel read classification and memoized batch execution", () => {
  test("isParallelReadCall allows big-connector child reads via use_tool and read-only multi-action executors", () => {
    const bigTools: ToolDefinition[] = Array.from({ length: 45 }, (_, i) => ({
      name: `crm_get_record_${i}`,
      description: `Read record ${i}`,
      scope: "custom:c1:read",
      connectionId: "conn-1",
      connectorLabel: "CRM",
      inputSchema: { type: "object", properties: { id: { type: "string" } } },
      execute: async () => ({ content: "ok" }),
    }));
    const firstBig = bigTools[0];
    if (!firstBig) throw new Error("expected big tool");
    const crmGroup = toolGroupKey(firstBig);
    const shown = presentTools(bigTools, undefined, [crmGroup]);
    // Loaded big connector is represented by crm_find_tools/crm_use_tool; global use_tool resolves its child reads too.
    const globalUse = presentTools(
      [
        ...bigTools,
        {
          name: "other_read",
          description: "Other",
          scope: "issues:read",
          inputSchema: { type: "object", properties: {} },
          execute: async () => ({ content: "ok" }),
        },
      ],
      undefined,
      [crmGroup],
    );
    expect(
      isParallelReadCall(globalUse, { name: "use_tool", input: { tool: "crm_get_record_3", arguments: { id: "3" } } }),
    ).toBe(true);
    expect(
      isParallelReadCall(shown, { name: "crm_use_tool", input: { tool: "crm_get_record_3", arguments: { id: "3" } } }),
    ).toBe(true);

    const composio: ToolDefinition = {
      name: "composio_execute",
      description: "Execute actions",
      scope: "custom:c2:write",
      readScope: "custom:c2:read",
      connectionId: "conn-2",
      sensitive: true,
      actions: (input) =>
        Array.isArray(input.tools) ? input.tools.map((t: Record<string, unknown>) => String(t.tool_slug ?? "")) : [],
      inputSchema: { type: "object", properties: { tools: { type: "array" } } },
      execute: async () => ({ content: "ok" }),
    };
    expect(
      isParallelReadCall([composio], {
        name: "composio_execute",
        input: { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS" }, { tool_slug: "SLACK_LIST_CHANNELS" }] },
      }),
    ).toBe(true);
    expect(
      isParallelReadCall([composio], {
        name: "composio_execute",
        input: { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS" }, { tool_slug: "GMAIL_SEND_EMAIL" }] },
      }),
    ).toBe(false);
    expect(isParallelReadCall([composio], { name: "composio_execute", input: { tools: [] } })).toBe(false);
    expect(
      isParallelReadCall([{ ...composio, whyAsks: true }], {
        name: "composio_execute",
        input: { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS" }] },
      }),
    ).toBe(false);
  });

  test("6 read-only multi-action executor calls execute concurrently in one memoized batch", async () => {
    let active = 0;
    let maxActive = 0;
    const allStarted = Promise.withResolvers<void>();
    let started = 0;
    let sourceListCalls = 0;
    const composioConnId = "00000000-0000-7000-8000-000000000001";
    const composio: ToolDefinition = {
      name: "composio_execute",
      description: "Execute actions",
      scope: "custom:c1:write",
      readScope: "custom:c1:read",
      connectionId: composioConnId,
      sensitive: true,
      actions: (input) =>
        Array.isArray(input.tools) ? input.tools.map((t: Record<string, unknown>) => String(t.tool_slug ?? "")) : [],
      inputSchema: { type: "object", properties: { tools: { type: "array" } } },
      execute: async (input) => {
        active++;
        maxActive = Math.max(maxActive, active);
        started++;
        if (started === 6) allStarted.resolve();
        await Promise.race([allStarted.promise, Bun.sleep(1_000)]);
        active--;
        return { content: JSON.stringify(input) };
      },
    };
    f = await setup({
      toolSources: [
        {
          name: "composio",
          tools: async () => {
            sourceListCalls++;
            return [composio];
          },
        },
      ],
      judge: (kind) => (kind === "follow_through" ? "done" : undefined),
      reply: (_req, call) =>
        call === 1
          ? {
              chunks: [],
              toolUses: Array.from({ length: 6 }, (_, i) => ({
                name: "composio_execute",
                input: { tools: [{ tool_slug: `GMAIL_FETCH_MESSAGE_${i}` }] },
              })),
            }
          : { chunks: ["Li os 6."] },
    });
    await f.db.insert(schema.agentScopes).values([
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        connectionId: composioConnId,
        scope: "custom:c1:write",
      },
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        connectionId: composioConnId,
        scope: "custom:c1:read",
      },
    ]);
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev leia os 6",
    });
    sourceListCalls = 0;
    await drainOutbox(f.db, f.handlers);
    expect(maxActive).toBe(6);
    // Listing memo shares tool enumeration across all 6 parallel invokes (1 initial + 1 inside batch instead of 7+).
    expect(sourceListCalls).toBeLessThanOrEqual(4);
  });

  test("multi-step model loop persists final transcript and all steps with deferred checkpointing", async () => {
    const ping: ToolDefinition = {
      name: "ping_read",
      description: "Read a value",
      scope: "issues:read",
      inputSchema: { type: "object", properties: { n: { type: "number" } } },
      execute: async (input) => ({ content: `pong ${input.n}` }),
    };
    f = await setup({
      toolSources: [{ name: "ping", tools: async () => [ping] }],
      judge: (kind) => (kind === "follow_through" ? "done" : undefined),
      reply: (_req, call) =>
        call <= 3
          ? {
              chunks: [],
              toolUses: [{ name: "ping_read", input: { n: call } }],
            }
          : { chunks: ["All three read."] },
    });
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev checa 3 vezes",
    });
    await drainOutbox(f.db, f.handlers);
    const [run] = await f.db.select().from(schema.agentRuns);
    expect(run?.status).toBe("done");
    const steps = await f.db.select().from(schema.agentRunSteps);
    const toolResults = steps.filter((s) => s.kind === "tool_result");
    expect(toolResults).toHaveLength(3);
    expect(toolResults.every((s) => (s.data as { isError?: boolean }).isError !== true)).toBe(true);
    expect(steps.filter((s) => s.kind === "model_call")).toHaveLength(4);
  });
});

describe("batched run heartbeats, ModelBrain loop cache, computer brain pre-turn, router and burst", () => {
  test("registerRunHeartbeat batches 50 active runs into a single SQL UPDATE", async () => {
    const fx = await setup();
    f = fx;
    const runIds: string[] = [];
    const oldTime = new Date(Date.now() - 60_000);
    for (let i = 0; i < 50; i++) {
      const m = await insertMessage(fx.db, {
        orgId: fx.org.id,
        channelId: fx.general.id,
        author: { type: "person", userId: fx.owner.id },
        body: `run ${i}`,
      });
      const [r] = await fx.db
        .insert(schema.agentRuns)
        .values({
          orgId: fx.org.id,
          channelId: fx.general.id,
          threadRootId: m.id,
          triggerMessageId: m.id,
          agentId: fx.agent.id,
          status: "running",
          trigger: "mention",
          hop: 0,
          heartbeatAt: oldTime,
        })
        .returning({ id: schema.agentRuns.id });
      if (!r) throw new Error("expected run row");
      runIds.push(r.id);
    }
    const stops = runIds.map((id) => registerRunHeartbeat(fx.db, id, 60_000));
    try {
      const { result, queries } = await countQueries(() => flushRunHeartbeats(fx.db));
      expect(result).toBe(50);
      expect(queries).toBe(1);
    } finally {
      for (const stop of stops) stop();
    }
    const updated = await fx.db.select({ heartbeatAt: schema.agentRuns.heartbeatAt }).from(schema.agentRuns);
    expect(updated).toHaveLength(50);
    expect(updated.every((r) => r.heartbeatAt && r.heartbeatAt.getTime() > oldTime.getTime())).toBe(true);
    expect(await flushRunHeartbeats(fx.db)).toBe(0);
  });

  test("ModelBrain caches turnNotes, tool specs, and prefix hashes across steps and invalidates on mutation", async () => {
    const sent: ModelRequest[] = [];
    const system: SystemBlock[] = [{ text: "# Conduct\nrules" }, { text: "# Now\n10:00", turn: true } as SystemBlock];
    const messages: ModelMessage[] = [
      { role: "user", content: "[Ana]: hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "[Ana]: note\n\n(current message) [Ana]: do work" },
    ];
    const tools = [
      { name: "tool_a", description: "A", inputSchema: { type: "object", properties: { x: { type: "string" } } } },
    ];
    const brain = new ModelBrain({
      gateway: {
        stream: async (req: ModelRequest) => {
          sent.push(req);
          return {
            text: "ok",
            content: [{ type: "text", text: "ok" }],
            stopReason: "end_turn",
            model: "claude-sonnet-4-5",
            usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
            costNanoUsd: 0,
          };
        },
      } as never,
      agent: { id: "a1", orgId: "o1", model: "claude-sonnet-4-5" } as never,
      maxOutputTokens: 100,
      conversation: () => ({ system, messages, notesAt: 2 }),
    });
    const turn: BrainTurn = {
      runId: "r1",
      orgId: "o1",
      agentId: "a1",
      channelId: "c1",
      threadRootId: null,
      system: "",
      messages: [],
      tools,
      trigger: "do work",
    };
    const runOnce = async () => {
      for await (const _ of brain.run(turn, {
        signal: new AbortController().signal,
        executeTool: async () => ({ content: "" }),
      })) {
        // drain
      }
    };
    await runOnce();
    const prefix0 = brain.prefix;
    messages.push(
      { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "tool_a", input: { x: "1" } }] },
      { role: "user", content: [{ type: "tool_result", toolUseId: "tu1", content: "res" }] },
    );
    await runOnce();
    // Notes, system, tools, and prefix hashes are reused across steps; unmarked trigger preserved at index 2.
    expect(sent[1]?.notes).toBe(sent[0]?.notes);
    expect(sent[1]?.system).toBe(sent[0]?.system);
    expect(sent[1]?.tools).toBe(sent[0]?.tools);
    expect(brain.prefix).toBe(prefix0);
    expect(sent[1]?.messages[2]?.content).toBe("[Ana]: note\n\n[Ana]: do work");

    // Mutating system invalidates cached notes/system/prefix cleanly.
    system.push({ text: "# Extra\nadded", turn: true } as SystemBlock);
    await runOnce();
    expect(sent[2]?.notes?.text).toContain("## Extra\nadded");
  });

  test("claude-code and codex brains skip hub.status when turn.machineStatus is provided", async () => {
    const status: MachineStatus = {
      id: "m1",
      orgId: "o1",
      online: true,
      name: "Mac",
      os: "linux",
      protocol: MACHINE_PROTOCOL_VERSION,
      execAllowed: true,
      executors: {
        claude: { version: "2.1.300", loggedIn: true },
        codex: { version: "0.40.0", loggedIn: true },
        detectedAt: new Date().toISOString(),
      },
    };
    const pubsub = createMemoryPubSub();
    let claudeStatusCalls = 0;
    const claudeBrain = createClaudeCodeBrain({
      hub: {
        status: async () => {
          claudeStatusCalls++;
          return status;
        },
        call: async (machineId: string, request: MachineRequest) => {
          const runId = (request as { runId: string }).runId;
          const final = { type: "done" as const, text: "done", session: { id: "s1" } };
          await pubsub.publish(brainTopic(runId), { type: "brain.event", machineId, event: final });
          return { event: final };
        },
      } as never,
      pubsub,
      agentScope: async () => ({ id: "a1", handle: "dev", name: "Dev" }),
      permissions: async () => ({ mode: "work" }),
    });
    const baseTurn: BrainTurn = {
      runId: "r1",
      orgId: "o1",
      agentId: "a1",
      channelId: "c1",
      threadRootId: null,
      system: "sys",
      messages: [],
      tools: [],
      trigger: "hi",
      session: { id: "s1", resume: false, machineId: "m1", cwd: "" },
      machineStatus: status,
    };
    const claudeEvents: BrainEvent[] = [];
    for await (const ev of claudeBrain.run(baseTurn, {
      signal: new AbortController().signal,
      executeTool: async () => ({ content: "" }),
    })) {
      claudeEvents.push(ev);
    }
    expect(claudeStatusCalls).toBe(0);
    expect(claudeEvents.some((e) => e.type === "done")).toBe(true);

    let codexStatusCalls = 0;
    const codexBrain = new CodexBrain({
      link: {
        status: async () => {
          codexStatusCalls++;
          return status;
        },
        turn: async (_id: string, _req: MachineRequest, opts: { onEvent: (e: BrainEvent) => void }) => {
          opts.onEvent({ type: "done", text: "done" });
          return { text: "done" };
        },
      } as never,
      mcp: async () => ({ token: "tok" }),
      permissions: async () => ({ mode: "work" }),
    });
    const codexEvents: BrainEvent[] = [];
    for await (const ev of codexBrain.run(baseTurn, {
      signal: new AbortController().signal,
      executeTool: async () => ({ content: "" }),
    })) {
      codexEvents.push(ev);
    }
    expect(codexStatusCalls).toBe(0);
    expect(codexEvents.some((e) => e.type === "done")).toBe(true);
  });

  test("routeMessage fast-exits person-to-person @mentions without sleeping quietMs, and prefetches cleanly during sleep", async () => {
    const fx = await setup();
    f = fx;
    const bia = await addMember(fx.db, fx.org.id, "member", "Bia");
    await fx.db
      .update(schema.organizationMembers)
      .set({ handle: "bia" })
      .where(eq(schema.organizationMembers.userId, bia.id));
    await addChannelMember(fx.db, fx.owner.id, fx.org.id, fx.general.id, { userId: bia.id });

    // 1. Normal unmentioned messages sleep quietMs while prefetching and cleanly discard prefetch if continued.
    const m1 = await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, bia.id, fx.org.id, fx.general.id, {
      body: "primeira parte",
    });
    const m2 = await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, bia.id, fx.org.id, fx.general.id, {
      body: "segunda parte",
    });
    const cont = await routeMessage(
      {
        db: fx.db,
        strategy: { name: "pick", decide: async () => ({ agents: [{ agentId: fx.agent.id, score: 0.9 }] }) },
        policy: { minScore: 0.5, maxAgents: 2, maxHops: 3 },
        quietMs: 80,
      },
      { orgId: fx.org.id, messageId: m1.id },
    );
    expect(cont.skipped).toBe("continued");

    const routed = await routeMessage(
      {
        db: fx.db,
        strategy: {
          name: "pick",
          decide: async () => ({ agents: [{ agentId: fx.agent.id, score: 0.9 }], needsAgent: 0.95 }),
        },
        policy: { minScore: 0.5, maxAgents: 2, maxHops: 3 },
        quietMs: 80,
      },
      { orgId: fx.org.id, messageId: m2.id },
    );
    expect(routed.selected).toEqual([fx.agent.id]);

    // 2. Person-to-person @mention with no recent agent question fast-exits immediately without sleeping quietMs.
    const msg = await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
      body: "@bia confere o PR depois?",
    });
    expect(msg.mentionedUserIds).toContain(bia.id);
    const t0 = performance.now();
    const result = await routeMessage(
      {
        db: fx.db,
        strategy: { name: "unused", decide: async () => ({ agents: [] }) },
        policy: { minScore: 0.5, maxAgents: 2, maxHops: 3 },
        quietMs: 2_500,
      },
      { orgId: fx.org.id, messageId: msg.id },
    );
    const elapsed = performance.now() - t0;
    expect(result.selected).toEqual([]);
    expect(elapsed).toBeLessThan(800);

    // 3. When a candidate agent just asked this person a question, an @mention of a colleague still routes to that agent.
    await insertMessage(fx.db, {
      orgId: fx.org.id,
      channelId: fx.general.id,
      author: { type: "agent", agentId: fx.agent.id, runId: null, hop: 0, stretchId: null },
      body: "@ana devo enviar o relatório agora?",
    });
    const reply = await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
      body: "sim, manda com cópia pro @bia",
    });
    expect(reply.mentionedUserIds).toContain(bia.id);
    const answerRoute = await routeMessage(
      {
        db: fx.db,
        strategy: { name: "unused", decide: async () => ({ agents: [] }) },
        policy: { minScore: 0.5, maxAgents: 2, maxHops: 3 },
        quietMs: 60,
      },
      { orgId: fx.org.id, messageId: reply.id },
    );
    expect(answerRoute.selected).toEqual([fx.agent.id]);
  });

  test("waitForBurst short-circuits past hard cap with 0 queries and avoids spurious prewarm under 60ms DB jitter", async () => {
    const fx = await setup({
      contextTools: true,
      quietMs: 300,
      reply: (r) => (r.maxTokens === 0 ? { chunks: [], usage: { outputTokens: 0 } } : { chunks: ["Oi!"] }),
    });
    f = fx;
    const oldMsg = await insertMessage(fx.db, {
      orgId: fx.org.id,
      channelId: fx.general.id,
      author: { type: "person", userId: fx.owner.id },
      body: "old",
      createdAt: new Date(Date.now() - 300 * 4 - CLOCK_SKEW_MARGIN_MS - 500),
    });
    let slept = 0;
    const { queries } = await countQueries(() =>
      waitForBurst(fx.db, oldMsg, 300, undefined, undefined, () => {
        slept++;
      }),
    );
    expect(queries).toBe(0);
    expect(slept).toBe(0);

    // Inject 60ms DB latency on the burst query for an already-expired window: must NOT fire a spurious prewarm.
    const origSelect = fx.db.select.bind(fx.db) as unknown as (
      ...a: unknown[]
    ) => Record<string, (...x: unknown[]) => unknown>;
    (fx.db as unknown as { select: unknown }).select = (...args: unknown[]) => {
      const builder = origSelect(...args);
      const isBurst = args[0] && typeof args[0] === "object" && "latest" in args[0] && "now" in args[0];
      if (!isBurst) return builder;
      const origFrom = builder.from?.bind(builder);
      if (origFrom) {
        builder.from = (...fArgs: unknown[]) => {
          const q = origFrom(...fArgs) as Record<string, (...x: unknown[]) => Promise<unknown>>;
          const origWhere = q.where?.bind(q);
          if (origWhere) {
            q.where = async (...wArgs: unknown[]) => {
              await Bun.sleep(60);
              return origWhere(...wArgs);
            };
          }
          return q;
        };
      }
      return builder;
    };
    const handlers = createJobHandlers({ ...fx.jobDeps, prewarm: true });
    await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
      body: "@dev oi",
    });
    await Bun.sleep(400);
    await drainOutbox(fx.db, handlers);
    expect(fx.provider.calls.filter((c) => c.request.maxTokens === 0)).toHaveLength(0);
    expect(fx.provider.calls.filter((c) => c.request.maxTokens > 0)).toHaveLength(1);
  });
});
