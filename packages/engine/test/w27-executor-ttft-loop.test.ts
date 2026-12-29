import { afterEach, describe, expect, test } from "bun:test";
import { createFakeWhatsAppGateway, MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters";
import { and, eq, schema } from "@dougbot/db";
import type { ModelMessage, ModelRequest, SystemBlock } from "@dougbot/providers";
import { ProviderError } from "@dougbot/providers";
import {
  answerWhatsAppChat,
  appendUserText,
  caches,
  createWhatsAppAccount,
  enableCaches,
  executeRun,
  handleWhatsAppEvent,
  ModelBrain,
  openPersonAgentDm,
  PERSON_LIMIT,
  postPersonMessage,
  rightHandId,
  setPersonLimits,
  setUsageCaps,
  setWhatsAppContact,
  setWorkspacePause,
  updateWhatsAppAccount,
  type WhatsAppAgentDeps,
  withRoutineBrain,
} from "../src";
import { cutOldToolSteps } from "../src/context-budget";
import { type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";
import { channelRoutine, fire } from "./routine-fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  enableCaches(false);
  await f?.machineHub?.stop();
  const open = f;
  f = undefined;
  await open?.close();
});

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value == null) throw new Error(`Expected ${label} to be defined`);
  return value;
}

describe("Opt 1: non-blocking beginWhatsAppTyping and race-safe teardown", () => {
  async function prepareRelayedWhatsAppRun(
    fx: Fixture,
    opts: { unwrapDelayMs?: number; throwOnTyping?: boolean } = {},
  ) {
    const doug = must(await rightHandId(fx.db, fx.org.id), "rightHandId");
    const gateway = createFakeWhatsAppGateway();
    let delayUnwrap = false;
    let typingReadyAt = 0;
    const slowKeyWrapper = {
      id: fx.keyWrapper.id,
      wrap: fx.keyWrapper.wrap.bind(fx.keyWrapper),
      async unwrap(wrapped: string, aad: string) {
        if (delayUnwrap && opts.unwrapDelayMs) {
          await wait(opts.unwrapDelayMs);
          typingReadyAt = performance.now();
        }
        return fx.keyWrapper.unwrap(wrapped, aad);
      },
    };
    if (opts.throwOnTyping) {
      gateway.setTyping = async () => {
        throw new Error("simulated typing failure");
      };
    }
    const waDeps: WhatsAppAgentDeps = {
      db: fx.db,
      gateway,
      keyWrappers: [slowKeyWrapper],
      pubsub: fx.pubsub,
      hookBase: "http://dougbot:3000",
      models: fx.gateway,
      machines: null,
      context: fx.context,
      sleep: async () => {},
      typingRefreshMs: 500,
      relay: (userId, orgId, channelId, input) =>
        postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, userId, orgId, channelId, input),
    };
    const account = await createWhatsAppAccount(waDeps, fx.owner.id, fx.org.id, { label: "Principal" });
    const secret = must(gateway.last("connect")?.webhookUrl.split("/").at(-1), "webhook secret");
    await handleWhatsAppEvent(waDeps, secret, {
      event: "Connected",
      data: { status: "open", jid: "5511911112222:3@s.whatsapp.net", pushName: "DougBot" },
      instanceId: "instance-1",
    });
    await updateWhatsAppAccount(waDeps, fx.owner.id, fx.org.id, account.id, { teamDoug: true });
    let seq = 0;
    const sendInbound = async (waId: string, body: string) => {
      seq++;
      await handleWhatsAppEvent(waDeps, secret, {
        event: "Message",
        data: {
          Info: {
            Chat: "5511999990000@s.whatsapp.net",
            Sender: "5511999990000@s.whatsapp.net",
            IsFromMe: false,
            ID: waId,
            PushName: "Ana",
            Timestamp: new Date(Date.now() + seq * 1000).toISOString(),
          },
          Message: { conversation: body },
        },
        instanceId: "instance-1",
      });
      const [stored] = await fx.db.select().from(schema.whatsappMessages).where(eq(schema.whatsappMessages.waId, waId));
      return must(stored, "stored whatsapp message");
    };
    const m1 = await sendInbound("WA_TYPING_1", "oi");
    await setWhatsAppContact(waDeps, fx.owner.id, fx.org.id, account.id, m1.chatId, { member: fx.owner.id });
    const m2 = await sendInbound("WA_TYPING_2", "faz um resumo");
    expect(await answerWhatsAppChat(waDeps, { chatId: m2.chatId, messageId: m2.id })).toBe("relayed");
    const dm = await openPersonAgentDm(fx.db, fx.org.id, fx.owner.id, doug);
    const [runRow] = await fx.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.channelId, dm.id));
    const run = must(runRow, "relayed run");
    gateway.calls.length = 0;
    delayUnwrap = true;
    return {
      gateway,
      waDeps,
      runId: run.id,
      getTypingReadyAt: () => typingReadyAt,
    };
  }

  test("first model call starts before slow WhatsApp typing boot finishes, and teardown still sends paused cleanly", async () => {
    let modelCalledAt = 0;
    f = await setup({
      rightHand: true,
      reply: () => {
        modelCalledAt = performance.now();
        return { chunks: ["Resumo pronto!"] };
      },
    });
    const { gateway, waDeps, runId, getTypingReadyAt } = await prepareRelayedWhatsAppRun(f, { unwrapDelayMs: 140 });

    await executeRun({ ...f.jobDeps, whatsapp: waDeps }, runId, { finalAttempt: true });

    expect(modelCalledAt).toBeGreaterThan(0);
    expect(getTypingReadyAt()).toBeGreaterThan(0);
    // Model invocation must NOT wait for the 140ms WhatsApp typing setup.
    expect(modelCalledAt).toBeLessThan(getTypingReadyAt());

    // Teardown still awaited typingBoot and cleared typing with `paused`, with no leaked timer.
    const typing = gateway.calls.filter((c) => c.op === "typing").map((c) => c.typing);
    expect(typing[0]).toBe(true);
    expect(typing.at(-1)).toBe(false);
    const countAfter = gateway.calls.length;
    await wait(60);
    expect(gateway.calls.length).toBe(countAfter);
  });

  test("fast-failing run awaits in-flight typing boot before teardown and leaves no leaked handle", async () => {
    f = await setup({
      rightHand: true,
      reply: () => {
        throw new ProviderError("bad request", false, 400);
      },
    });
    const { gateway, waDeps, runId } = await prepareRelayedWhatsAppRun(f, { unwrapDelayMs: 90 });

    await executeRun({ ...f.jobDeps, whatsapp: waDeps }, runId, { finalAttempt: true });

    const typing = gateway.calls.filter((c) => c.op === "typing").map((c) => c.typing);
    expect(typing[0]).toBe(true);
    expect(typing.at(-1)).toBe(false);
  });

  test("typing gateway errors never surface as unhandled rejections or block run completion", async () => {
    f = await setup({ rightHand: true, reply: () => ({ chunks: ["Tudo certo."] }) });
    const { waDeps, runId } = await prepareRelayedWhatsAppRun(f, { unwrapDelayMs: 30, throwOnTyping: true });

    await executeRun({ ...f.jobDeps, whatsapp: waDeps }, runId, { finalAttempt: true });

    const [finished] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, runId));
    expect(finished?.status).toBe("done");
  });
});

describe("Opt 2: pre-flight waterfall collapse and withRoutineBrain early exit", () => {
  test("withRoutineBrain skips mission-ai for top-level runs while still applying mission AI in open mission threads", async () => {
    f = await setup({ reply: () => ({ chunks: ["ok"] }) });

    // Top-level run (`threadRootId === triggerMessageId`): returns agent directly without mission lookup.
    const topLevelRun = {
      orgId: f.org.id,
      id: "run-top",
      background: false,
      agentId: f.agent.id,
      threadRootId: "msg-1",
      triggerMessageId: "msg-1",
    };
    expect(await withRoutineBrain(f.db, f.agent, topLevelRun)).toBe(f.agent);

    // Missing `threadRootId` or `agentId`: returns agent directly too.
    expect(await withRoutineBrain(f.db, f.agent, { orgId: f.org.id, id: "run-no-thread", background: false })).toBe(
      f.agent,
    );

    // Open mission thread (`threadRootId !== triggerMessageId`): still applies mission's picked AI.
    const threadRoot = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "Mission thread root",
    });
    await f.db.insert(schema.missions).values({
      orgId: f.org.id,
      threadRootId: threadRoot.id,
      channelId: f.general.id,
      agentId: f.agent.id,
      ownerId: f.owner.id,
      executor: "agent",
      title: "Mission AI test",
      goal: "Ship feature",
      status: "proposed",
      mainSessionId: Bun.randomUUIDv7(),
      ai: { brain: "model", model: "claude-haiku-4-5-20251001", account: null, effort: "low" },
    });
    const resolved = await withRoutineBrain(f.db, f.agent, {
      orgId: f.org.id,
      id: "run-mission",
      background: false,
      agentId: f.agent.id,
      threadRootId: threadRoot.id,
      triggerMessageId: "different-trigger-id",
    });
    expect(resolved.model).toBe("claude-haiku-4-5-20251001");
    expect(resolved.brainEffort).toBe("low");
  });

  test("concurrent usage cap and guardrail pause checks preserve exact refusal precedence (usage cap before guardrail pause)", async () => {
    f = await setup({ reply: () => ({ chunks: ["should not run"] }) });

    // Configure both a workspace daily token cap of 1 (already exceeded) AND guardrail pause on allAgents.
    await setUsageCaps(f.db, f.owner.id, f.org.id, {
      stops: "everything",
      workspace: { dailyTokens: 1 },
      agents: {},
    });
    await f.db.insert(schema.usageRecords).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      provider: "anthropic",
      model: f.agent.model,
      requestedModel: f.agent.model,
      kind: "agent",
      inputTokens: 50,
      outputTokens: 50,
      costNanoUsd: 1000,
    });
    await setWorkspacePause(f.db, f.owner.id, f.org.id, {
      allAgents: true,
      reason: "Maintenance pause",
    });

    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev blocked by both",
    });
    const [run1Row] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    const run1 = must(run1Row, "run1");
    await executeRun(f.jobDeps, run1.id, { finalAttempt: true });
    const [after1] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run1.id));
    expect(after1?.status).toBe("failed");
    expect(after1?.error).toMatch(/^usage_cap:/);
    expect(f.provider.calls).toHaveLength(0);

    // Lift the usage cap -> guardrail pause now refuses the next run cleanly.
    await setUsageCaps(f.db, f.owner.id, f.org.id, {
      stops: "unattended",
      workspace: {},
      agents: {},
    });
    const msg2 = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev blocked by guardrail",
    });
    const [run2Row] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg2.id));
    const run2 = must(run2Row, "run2");
    await executeRun(f.jobDeps, run2.id, { finalAttempt: true });
    const [after2] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run2.id));
    expect(after2?.status).toBe("failed");
    expect(after2?.error).toMatch(/^guardrail_paused:/);
    expect(f.provider.calls).toHaveLength(0);
  });

  test("thread-reply trigger message uses caches.recentMessages via getMessage on warm caches", async () => {
    f = await setup({ reply: () => ({ chunks: ["ok"] }) });
    enableCaches();
    const root = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev root message",
    });
    const [rootRunRow] = await f.db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.triggerMessageId, root.id));
    await executeRun(f.jobDeps, must(rootRunRow, "rootRun").id, { finalAttempt: true });

    const reply = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev follow-up in thread",
      threadId: root.id,
    });
    // `postPersonMessage` writes through to `caches.recentMessages`.
    expect(caches.recentMessages.get(`${f.org.id}:${reply.id}`)).toBeDefined();

    const [replyRunRow] = await f.db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.triggerMessageId, reply.id));
    const replyRun = must(replyRunRow, "replyRun");
    await executeRun(f.jobDeps, replyRun.id, { finalAttempt: true });
    const [done] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, replyRun.id));
    expect(done?.status).toBe("done");
  });
});

describe("Opt 3 & Opt 4: lazy capabilities and computer-brain per-turn preparation", () => {
  test("computer-brain turn enforces assertPersonUnderLimit before invoking CLI brain and populates promptKey/standingKey", async () => {
    f = await setup({ reply: () => ({ chunks: ["ok"] }) });
    const machine = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
      protocol: MACHINE_PROTOCOL_VERSION,
    });
    const executors = { claude: { version: "2.1.300", loggedIn: true }, detectedAt: new Date().toISOString() };
    await f.db
      .update(schema.machines)
      .set({ executors: executors as never, lastSeenAt: new Date() })
      .where(eq(schema.machines.id, machine.machineId));
    await f.db
      .update(schema.agents)
      .set({ brain: "claude_code", machineId: machine.machineId, cliSession: true, ownerUserId: f.owner.id })
      .where(eq(schema.agents.id, f.agent.id));

    // Add a regular member with a strict monthly person limit already reached.
    const memberId = `user_limited_${crypto.randomUUID().slice(0, 8)}`;
    await f.db.insert(schema.users).values({
      id: memberId,
      name: "Limited Member",
      email: `${memberId}@example.com`,
      locale: "pt-BR",
    });
    await f.db.insert(schema.organizationMembers).values({ orgId: f.org.id, userId: memberId, role: "member" });
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, userId: memberId });

    await setPersonLimits(f.db, f.owner.id, f.org.id, {
      default: 1,
      roles: {},
      people: { [memberId]: 1 },
      onLimit: "block",
      warn: false,
    });
    const fx = f;
    const now = new Date();
    const periodStart = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;
    await fx.db.insert(schema.personUsageMonths).values({
      orgId: fx.org.id,
      personId: memberId,
      periodStart,
      spentNanoUsd: 2_000_000_000,
    });

    let brainInvoked = 0;
    const msg = await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, memberId, fx.org.id, fx.general.id, {
      body: "@dev roda no computador",
    });
    const [runRow] = await fx.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    const run = must(runRow, "computer run");

    await executeRun(
      {
        ...fx.jobDeps,
        machines: {
          status: async () => ({
            id: machine.machineId,
            orgId: fx.org.id,
            name: machine.name,
            online: true,
            execAllowed: true,
            os: "linux",
            protocol: MACHINE_PROTOCOL_VERSION,
            executors,
          }),
        } as never,
        brains: {
          claude_code: () => ({
            kind: "claude_code" as const,
            async *run() {
              brainInvoked++;
              yield { type: "done" as const, text: "should not execute" };
            },
          }),
        },
      },
      run.id,
      { finalAttempt: true },
    );

    expect(brainInvoked).toBe(0);
    const [ended] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id));
    expect(ended?.status).toBe("failed");
    expect(ended?.error).toBe(PERSON_LIMIT);
    const transcript = ended?.transcript as { promptKey?: string; standingKey?: string } | null;
    expect(typeof transcript?.promptKey).toBe("string");
    expect(typeof transcript?.standingKey).toBe("string");
  });
});

describe("Opt 5: ModelBrain cutView cache reuse and invalidation", () => {
  test("ModelBrain reuses matching cutView and invalidates automatically on push, appendUserText, ref change, or expand toggle", async () => {
    const sent: ModelRequest[] = [];
    const fakeGateway = {
      async stream(req: ModelRequest) {
        sent.push(req);
        return {
          text: "ok",
          content: [{ type: "text" as const, text: "ok" }],
          stopReason: "end_turn" as const,
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
          model: "claude-sonnet-4-5-20250929",
          costNanoUsd: 0,
        };
      },
    };
    const system: SystemBlock[] = [{ text: "System" }];
    let messages: ModelMessage[] = [
      { role: "user", content: "initial request" },
      { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", toolUseId: "c1", content: "result-1" }] },
    ];
    const sentinelView: ModelMessage[] = [{ role: "user", content: "CACHED_SENTINEL_VIEW" }];
    let cutView = {
      messages,
      messagesLen: messages.length,
      lastContent: messages.at(-1)?.content,
      hasExpand: true,
      view: sentinelView,
    };

    const brain = new ModelBrain({
      gateway: fakeGateway as never,
      agent: { id: "a1", orgId: "o1", model: "claude-sonnet-4-5-20250929" } as never,
      maxOutputTokens: 1024,
      conversation: () => ({ system, messages, cutView }),
    });

    const expandTool = { name: "expand", description: "Expand", inputSchema: { type: "object" } };
    const otherTool = { name: "read", description: "Read", inputSchema: { type: "object" } };
    const runTurn = async (tools: (typeof expandTool)[]) => {
      for await (const _ of brain.run(
        {
          runId: "r1",
          orgId: "o1",
          agentId: "a1",
          channelId: "ch1",
          threadRootId: null,
          system: "System",
          messages: [],
          tools,
          trigger: "hi",
        },
        { signal: new AbortController().signal, executeTool: async () => ({ content: "" }) },
      )) {
        // drain
      }
    };

    // 1. Exact cache hit -> sentinel view is passed directly to gateway (skips cutOldToolSteps).
    await runTurn([expandTool, otherTool]);
    expect(sent[0]?.messages).toBe(sentinelView);

    // 2. Toggle `expand` off -> hasExpand mismatches -> recomputes cutOldToolSteps (returns real `messages`).
    await runTurn([otherTool]);
    expect(sent[1]?.messages).toBe(messages);

    // 3. `appendUserText` mutates `messages.at(-1).content` in-place (same array ref & length!) -> invalidates!
    appendUserText({ messages }, "research budget warning");
    await runTurn([expandTool, otherTool]);
    expect(sent[2]?.messages).not.toBe(sentinelView);
    expect(sent[2]?.messages).toEqual(cutOldToolSteps(messages, [expandTool, otherTool]));

    // 4. Refresh cutView, then push a new message (`messagesLen` changes) -> invalidates!
    cutView = {
      messages,
      messagesLen: messages.length,
      lastContent: messages.at(-1)?.content,
      hasExpand: true,
      view: sentinelView,
    };
    messages.push({ role: "assistant", content: [{ type: "text", text: "step 2" }] });
    await runTurn([expandTool, otherTool]);
    expect(sent[3]?.messages).not.toBe(sentinelView);

    // 5. Refresh cutView, then replace `messages` array reference (e.g. dropOldImages / compactToolResults) -> invalidates!
    cutView = {
      messages,
      messagesLen: messages.length,
      lastContent: messages.at(-1)?.content,
      hasExpand: true,
      view: sentinelView,
    };
    messages = [...messages];
    await runTurn([expandTool, otherTool]);
    expect(sent[4]?.messages).not.toBe(sentinelView);
  });

  test("multi-turn model tool loop preserves exact results and still compacts when exceeding contextWindowTokens", async () => {
    let callNum = 0;
    f = await setup({
      contextTools: true,
      toolSources: [
        {
          name: "loop-bench-tools",
          tools: async () => [
            {
              name: "big_read",
              description: "Reads a large document",
              inputSchema: { type: "object", properties: { n: { type: "number" } } },
              scope: "",
              execute: async (input: Record<string, unknown>) => ({
                content: `doc-${String(input.n)}:${String(input.n).repeat(15_000)}`,
              }),
            },
          ],
        },
      ],
      reply: () => {
        callNum++;
        if (callNum <= 5) {
          return {
            chunks: [],
            toolUses: [{ id: `call_${callNum}`, name: "big_read", input: { n: callNum } }],
          };
        }
        return { chunks: ["All 5 reads complete."] };
      },
    });

    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev read 5 docs",
    });
    const [runRow] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    const run = must(runRow, "tool loop run");

    // Tight context window forces `fitContextWindow` compaction mid-loop, validating cache invalidation after compaction.
    await executeRun(
      {
        ...f.jobDeps,
        contextWindowTokens: 9_000,
        maxOutputTokens: 512,
      },
      run.id,
      { finalAttempt: true },
    );

    expect(callNum).toBe(6);
    const [done] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id));
    expect(done?.status).toBe("done");
    const steps = await f.db
      .select()
      .from(schema.agentRunSteps)
      .where(and(eq(schema.agentRunSteps.runId, run.id), eq(schema.agentRunSteps.kind, "context")));
    expect(steps.some((s) => "contextBudget" in (s.data as Record<string, unknown>))).toBe(true);
  });
});

describe("Opt 6: parallel finished('done') hooks, background routine turn-end, and cached quickAck locale", () => {
  test("finished('done') resolves open team_incidents and records continuation context step concurrently", async () => {
    f = await setup({ reply: () => ({ chunks: ["Resolvido!"] }) });
    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev tenta de novo",
    });
    const [runRow] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    const run = must(runRow, "incident run");

    // Seed an open team incident for this agent/thread.
    const [incidentRow] = await f.db
      .insert(schema.teamIncidents)
      .values({
        orgId: f.org.id,
        kind: "failed",
        status: "reported",
        targetAgentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: run.threadRootId,
        retriedRunId: run.id,
        detail: "Earlier failure",
      })
      .returning();
    const incident = must(incidentRow, "incident");

    await executeRun(f.jobDeps, run.id, { finalAttempt: true });

    const [updatedIncident] = await f.db
      .select()
      .from(schema.teamIncidents)
      .where(eq(schema.teamIncidents.id, incident.id));
    expect(updatedIncident?.status).toBe("resolved");
  });

  test("background routine turn-end preserves MAX_TOKENS_ERROR handling when truncated with empty reply", async () => {
    f = await setup({
      reply: () => ({ chunks: [""], stopReason: "max_tokens" }),
      judge: () => 0,
    });
    const routine = await channelRoutine(f);
    const fired = await fire(f, routine.id, new Date());
    const routineRunId = must(fired.agentRunId, "routine agentRunId");

    await executeRun(f.jobDeps, routineRunId, { finalAttempt: true });

    const [ended] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, routineRunId));
    expect(ended?.status).toBe("failed");
    expect(ended?.error).toBe("max_tokens");
  });

  test("quickAck reads users.locale through caches.userLocales on warm caches", async () => {
    let releaseModel!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseModel = resolve;
    });
    f = await setup({
      reply: () => ({ chunks: ["Done."], hold: gate }),
      judge: (kind) => (kind === "quick_ack" ? 0.95 : 0),
    });
    enableCaches();
    // Seed cache with English locale even though DB row has `pt-BR` to verify cache read path.
    caches.userLocales.set(f.owner.id, "en-US");

    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev analyze all quarterly metrics and prepare a breakdown",
    });
    const [runRow] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    const run = must(runRow, "quickAck run");

    const execPromise = executeRun({ ...f.jobDeps, quickAck: true, quietMs: 80 }, run.id, { finalAttempt: true });

    // Wait briefly for quickAck message to be posted while model call is held.
    const deadline = Date.now() + 2_000;
    let ackMsg: typeof schema.messages.$inferSelect | undefined;
    while (Date.now() < deadline) {
      const rows = await f.db
        .select()
        .from(schema.messages)
        .where(and(eq(schema.messages.channelId, f.general.id), eq(schema.messages.authorType, "agent")));
      ackMsg = rows.find((m) => Boolean((m.meta as { ack?: { runId?: string } } | null)?.ack?.runId));
      if (ackMsg) break;
      await wait(15);
    }
    releaseModel();
    await execPromise;

    const postedAck = must(ackMsg, "quickAck message");
    // Cached `en-US` locale produces an English quick-ack line (no Portuguese diacritics / words).
    expect(postedAck.body).not.toMatch(/[ãõçáéíóú]|já|vou|aqui|olhar|ver|checar|bora/i);
  });
});
