import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import type { ModelMessage, SystemBlock } from "@dougbot/providers";
import {
  createAgent,
  createJevRouterStrategy,
  createJobHandlers,
  createLlmRouterStrategy,
  createWebTaskToolSource,
  DEFAULT_ROUTER_POLICY,
  drainOutbox,
  ensureRightHand,
  insertContextItem,
  insertMessage,
  type Judge,
  type JudgeRequest,
  memoryReviewPrompt,
  openDm,
  openPersonAgentDm,
  postPersonMessage,
  proposeMemoryCleanup,
  RIGHT_HAND,
  ROUTER_SYSTEM,
  ROUTER_SYSTEM_PERSONAL,
  type RoutingCandidate,
  routeChain,
  routeMessage,
  routerPrompt,
  runMemoryReviewJob,
  SPOKEN_TO,
  setMemoryReviewSettings,
  type ToolContext,
  type WebTaskDeps,
} from "../src";
import { dropOldImages, IMAGES_LOW_WATER_CHARS, IMAGES_PER_REQUEST_CHARS } from "../src/context-budget";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

describe("router-jev payload deduplication", () => {
  const makeCandidates = (count: number): RoutingCandidate[] =>
    Array.from({ length: count }, (_, i) => ({
      agentId: `agent-${i}`,
      handle: `agent_${i}`,
      name: `Specialist ${i}`,
      role: `Domain Lead ${i}`,
      about: `Handles domain ${i} workflows, audits, deployments, and customer escalations with full SLA tracking. ${"x".repeat(160)}`,
      can: "Files (Drive), GitHub, Sentry, Linear, Slack, Google Calendar",
      machine: `Workstation-${i % 3} (Linux, online)`,
    }));

  test("hoists whoFor(), agent_reply rules, and candidate metadata once into state for 3x-4x smaller wire payloads", async () => {
    const captureBytes = async (count: number) => {
      let rawBody = "";
      const fetcher = (async (_url: string, init: RequestInit) => {
        rawBody = String(init.body);
        const parsed = JSON.parse(rawBody) as { questions: Record<string, unknown> };
        const answers: Record<string, unknown> = { needs_agent: { type: "noul", noul: 0.9 } };
        for (const key of Object.keys(parsed.questions)) {
          if (key.startsWith("agent_")) answers[key] = { type: "noul", noul: key === "agent_0" ? 0.92 : 0.1 };
        }
        return Response.json({ model: "jev-1.14.0", answers, usage: { input_tokens: 800, output_tokens: 15 } });
      }) as unknown as typeof fetch;

      const strategy = createJevRouterStrategy({ key: "k", recordUsage: async () => {}, fetch: fetcher });
      const result = await strategy.decide({
        orgId: "org-1",
        channel: { id: "ch-1", name: "ops", topic: "Production operations" },
        message: { id: "msg-1", author: "Ana", body: "Can someone check the Sentry errors from this morning?" },
        thread: [{ author: "@agent_0", body: "Morning! Deploy 42 went out cleanly." }],
        candidates: makeCandidates(count),
        authorUserId: "user-1",
        hasChannelLead: true,
      });
      return { rawBody, bytes: Buffer.byteLength(rawBody, "utf8"), result };
    };

    const r5 = await captureBytes(5);
    const r10 = await captureBytes(10);
    const r20 = await captureBytes(20);

    // Verify SPOKEN_TO (whoFor) and shared agent_reply rules appear exactly ONCE per request (not N+4 / N times).
    const escapedSpokenTo = JSON.stringify(SPOKEN_TO).slice(1, -1);
    for (const r of [r5, r10, r20]) {
      expect(r.rawBody.split(escapedSpokenTo).length - 1).toBe(1);
      expect(r.rawBody.split("Handles domain 0 workflows").length - 1).toBe(1);
      expect(r.result.agents[0]?.score).toBeGreaterThan(0.8);
    }

    // Legacy wire sizes for these profiles are ~26.7 KB (N=5), ~45.3 KB (N=10), ~82.4 KB (N=20);
    // deduplicated payloads cut wire bytes by ~2.8x–4.1x (3.2x–4.5x with shorter agent bios).
    expect(r5.bytes).toBeLessThan(10_500);
    expect(r10.bytes).toBeLessThan(14_000);
    expect(r20.bytes).toBeLessThan(21_500);
  });
});

describe("router cached prompt blocks and deterministic single-agent reply bypass", () => {
  test("routerPrompt places stable Channel + Agents into cached system[1] and leaves volatile history/message in userPrompt", async () => {
    f = await setup({
      reply: () => ({
        chunks: [
          '{"addressee":"none","needs_agent":0.9,"for_everyone":0,"already_answered":0,"social":{"react":false,"emoji":""},"scores":[{"handle":"dev","score":0.9}],"reason":"build"}',
        ],
      }),
    });
    const input = {
      orgId: f.org.id,
      channel: { id: f.general.id, name: "general", topic: "Engineering" },
      message: { id: "m1", author: "Ana", body: "why is CI red?" },
      thread: [{ author: "@dev", body: "Checking." }],
      candidates: [{ agentId: f.agent.id, handle: "dev", name: "Dev", role: "Engineer", about: "Builds things" }],
    };
    const built = routerPrompt(input);
    expect(built.system).toBe(ROUTER_SYSTEM);
    expect(routerPrompt({ ...input, personal: true }).system).toBe(ROUTER_SYSTEM_PERSONAL);
    expect(built.systemBlocks).toHaveLength(2);
    expect(built.systemBlocks[0]).toEqual({ text: ROUTER_SYSTEM });
    expect(built.systemBlocks[1]?.cache).toBe(true);
    expect(built.systemBlocks[1]?.text).toContain("Channel #general (topic: Engineering).");
    expect(built.systemBlocks[1]?.text).toContain("Agents:\n- @dev:");
    expect(built.userPrompt).not.toContain("Agents:\n");
    expect(built.userPrompt).toContain("<message>\n[Ana]: why is CI red?\n</message>");

    const strategy = createLlmRouterStrategy({ gateway: f.gateway, resolveModel: async () => "claude-haiku-5-5" });
    await strategy.decide(input);
    const req = f.provider.calls[0]?.request;
    expect(Array.isArray(req?.system)).toBe(true);
    const blocks = req?.system as SystemBlock[];
    expect(blocks[0]?.text).toBe(ROUTER_SYSTEM);
    expect(blocks[1]?.cache).toBe(true);
    expect(blocks[1]?.text).toContain("Agents:\n- @dev:");
    expect(String(req?.messages[0]?.content)).not.toContain("Agents:\n");
  });

  test("skips Jev and LLM network calls on deterministic single-agent replies without breaking multi-agent or solo non-reply routing", async () => {
    f = await setup();
    let jevCalls = 0;
    const jev = createJevRouterStrategy({
      key: "k",
      recordUsage: async () => {},
      fetch: (async () => {
        jevCalls++;
        return Response.json({
          model: "jev-1.14.0",
          answers: { needs_agent: { type: "noul", noul: 0.9 }, agent_0: { type: "noul", noul: 0.9 } },
          usage: { input_tokens: 500, output_tokens: 10 },
        });
      }) as unknown as typeof fetch,
    });
    const llm = createLlmRouterStrategy({ gateway: f.gateway, resolveModel: async () => "claude-haiku-5-5" });
    const strategy = routeChain([jev, llm]);
    const policy = { ...DEFAULT_ROUTER_POLICY, maxHops: 3 };

    const [me] = await f.db
      .select({ handle: schema.organizationMembers.handle })
      .from(schema.organizationMembers)
      .where(eq(schema.organizationMembers.userId, f.owner.id));

    // Case 1: Agent explicitly asked this person a question; person answers -> 0 network calls.
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
      body: `Deploy ready. Should I release now, @${me?.handle}?`,
    });
    const answer = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "pode sim",
    });
    const r1 = await routeMessage({ db: f.db, strategy, policy }, { orgId: f.org.id, messageId: answer.id });
    expect(r1.selected).toEqual([f.agent.id]);
    expect(r1.decidedBy).toEqual({ step: "rule", rule: "reply" });
    expect(jevCalls).toBe(0);
    expect(f.provider.calls).toHaveLength(0);

    // Case 2: Quote reply with a question to the channel's only agent -> 0 network calls.
    const report = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
      body: "Staging deploy finished with 2 warnings.",
    });
    const quoteQ = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "which warnings were those?",
      replyTo: report.id,
    });
    const r2 = await routeMessage({ db: f.db, strategy, policy }, { orgId: f.org.id, messageId: quoteQ.id });
    expect(r2.selected).toEqual([f.agent.id]);
    expect(r2.decidedBy).toEqual({ step: "rule", rule: "reply" });
    expect(jevCalls).toBe(0);

    // Case 3: With a second agent in the channel, a quote reply still asks Jev so addressee redirection works.
    const ops = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Ops", handle: "ops", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, agentId: ops.id });
    const multiReply = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "ops, can you look at those warnings?",
      replyTo: report.id,
    });
    await routeMessage({ db: f.db, strategy, policy }, { orgId: f.org.id, messageId: multiReply.id });
    expect(jevCalls).toBe(1);
  });
});

describe("memory review cached static system prompt and parallel memory cleanup", () => {
  test("memoryReviewPrompt splits 6.6KB+ static rules into cacheable system block and keeps XML data in user message", async () => {
    const builtA = memoryReviewPrompt(
      { name: "Alpha", role: "Ops", instructionsSummary: "Be concise." },
      { memories: [], limit: 200, essentialChars: 0 },
      [{ id: "m1", author: "user", text: "Deploy on Fridays.", createdAt: new Date() }],
      { skills: [], earlierSuggestions: [], automatic: true, canCreate: true, workSteps: [] },
    );
    const builtB = memoryReviewPrompt(
      { name: "Beta", role: "Sales", instructionsSummary: "Help close deals." },
      { memories: [], limit: 200, essentialChars: 0 },
      [{ id: "m2", author: "user", text: "Always send proposals in PDF.", createdAt: new Date() }],
      { skills: [], earlierSuggestions: [], automatic: true, canCreate: true, workSteps: [] },
    );

    expect(builtA.system.length).toBeGreaterThan(6_000);
    expect(builtA.system).toBe(builtB.system);
    expect(builtA.user.startsWith("<agent_profile>")).toBe(true);
    expect(builtA.user).not.toContain("Skill rules:");

    // End-to-end check: runMemoryReviewJob sends system as a cached SystemBlock[] and dynamic XML in messages[0].
    f = await setup({ reply: () => ({ chunks: ['{"skill":null,"operations":[]}'] }) });
    await setMemoryReviewSettings(f.db, f.owner.id, f.org.id, { interval: 10, skillLearning: "automatic" });
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: f.owner.id },
      body: "Remember we deploy on Thursdays.",
    });
    await runMemoryReviewJob(f.context, {
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: dm.id,
      threadId: null,
    });
    const req = f.provider.calls[0]?.request;
    expect(Array.isArray(req?.system)).toBe(true);
    const sys = req?.system as SystemBlock[];
    expect(sys).toHaveLength(1);
    expect(sys[0]?.cache).toBe(true);
    expect(sys[0]?.text.length).toBeGreaterThan(6_000);
    expect(String(req?.messages[0]?.content).startsWith("<agent_profile>")).toBe(true);
  });

  test("proposeMemoryCleanup processes 80-item batches concurrently with bounded concurrency and deterministic claim order", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    f = await setup();
    const fx = f;

    // Seed 200 eligible items -> 3 batches of 80, 80, 40.
    const ids: string[] = [];
    for (let i = 0; i < 200; i++) {
      const row = await insertContextItem(fx.db, {
        orgId: fx.org.id,
        agentId: fx.agent.id,
        scopeType: "agent",
        scopeId: fx.agent.id,
        kind: "fact",
        title: `Legacy note ${i}`,
        content: `Legacy temporary note number ${i}`,
        inclusion: "searchable",
        userControlled: false,
        createdByKind: "job",
      });
      ids.push(row.id);
    }

    const fakeGateway = {
      ...fx.gateway,
      async completeForAgent(call: Parameters<typeof fx.gateway.completeForAgent>[0]) {
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        await Bun.sleep(25);
        inFlight--;
        // Verify static system block is cache-marked.
        expect(Array.isArray(call.system)).toBe(true);
        expect((call.system as SystemBlock[])[0]?.cache).toBe(true);
        const userText = String(call.messages[0]?.content ?? "");
        const match = /<legacy_memories>\n([\s\S]*?)\n<\/legacy_memories>/.exec(userText);
        const batch = match?.[1] ? (JSON.parse(match[1]) as { id: string }[]) : [];
        const firstId = batch[0]?.id;
        return {
          text: JSON.stringify({
            archive: firstId ? [{ itemId: firstId, reason: "stale" }] : [],
            merge: [],
            promoteToSkill: [],
            rewriteInstructions: null,
          }),
          content: [],
          model: call.model,
          stopReason: "end_turn" as const,
          usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
          usageRecordId: "u1",
          costNanoUsd: 0,
          maxTokens: call.maxTokens,
        };
      },
    };

    const proposal = await proposeMemoryCleanup(
      { ...f.context, gateway: fakeGateway },
      f.owner.id,
      f.org.id,
      f.agent.id,
    );
    expect(maxInFlight).toBe(3);
    expect(proposal.plan.archive).toHaveLength(3);
  });
});

describe("context-budget dropOldImages batched hysteresis eviction", () => {
  const shot = (id: string, bytes: number): ModelMessage => ({
    role: "user",
    content: [
      {
        type: "tool_result",
        toolUseId: id,
        content: `screenshot ${id}`,
        images: [{ mediaType: "image/png", data: "a".repeat(bytes) }],
      },
    ],
  });

  test("16-step 1.8 MB screenshot loop triggers only 2 batched evictions instead of 8 consecutive prefix cache busts", () => {
    const SHOT_BYTES = 1_800_000;
    let transcript: ModelMessage[] = [{ role: "user", content: "Inspect the dashboard across 16 pages." }];
    let evictions = 0;

    for (let step = 1; step <= 16; step++) {
      transcript = [...transcript, { role: "assistant", content: `Step ${step}` }, shot(`s${step}`, SHOT_BYTES)];
      const next = dropOldImages(transcript);
      if (next !== transcript) {
        evictions++;
        transcript = next;
      }
      // Second pass on the same transcript is always a zero-allocation no-op.
      expect(dropOldImages(transcript)).toBe(transcript);
    }

    // Steps 1-8 <= 15 MB (0 evictions); step 9 evicts down to <= 9 MB (keeps 5 = 9.0 MB); steps 10-12 stay cached;
    // step 13 evicts down to 9.0 MB; steps 14-16 stay cached -> 2 total prefix mutations instead of 8!
    expect(evictions).toBe(2);
    const remainingImages = transcript.filter(
      (m) => typeof m.content !== "string" && m.content.some((b) => b.type === "tool_result" && b.images?.length),
    );
    expect(remainingImages).toHaveLength(8); // steps 9..16 kept (8 * 1.8 MB = 14.4 MB <= 15 MB)
    expect(IMAGES_LOW_WATER_CHARS).toBeLessThan(IMAGES_PER_REQUEST_CHARS);
  });

  test("preserves a single newest image between low-water and max cap while dropping older images", () => {
    const msgs: ModelMessage[] = [shot("old", 6_000_000), shot("newest", 10_000_000)];
    const out = dropOldImages(msgs);
    expect(out).not.toBe(msgs);
    const oldBlock = out[0]?.content;
    const newBlock = out[1]?.content;
    expect(Array.isArray(oldBlock) && oldBlock[0]?.type === "tool_result" && !oldBlock[0].images).toBe(true);
    expect(Array.isArray(newBlock) && newBlock[0]?.type === "tool_result" && newBlock[0].images?.length === 1).toBe(
      true,
    );
    expect(dropOldImages(out)).toBe(out);
  });
});

describe("web_task sticky session & prefix split + executor reviewActive onLearn guard", () => {
  test("web_task passes a stable session ID and identical system+Task prefix across multi-round navigation while keeping appGuide one-shot", async () => {
    f = await setup();
    await ensureRightHand(f.db, f.org.id);
    const [doug] = await f.db.select().from(schema.agents).where(eq(schema.agents.builtin, RIGHT_HAND));
    if (!doug) throw new Error("missing right hand");
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, doug.id);
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: f.owner.id },
      body: "find mug price",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: doug.id,
        channelId: dm.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("missing run");
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: doug.id,
      runId: run.id,
      channelId: dm.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
    };

    const recorded: { session?: string; system: unknown; prompt: string }[] = [];
    const turns = [
      '{"steps":[{"do":"open","url":"https://shop.test/"}]}',
      '{"steps":[{"do":"click","target":"e1"}]}',
      '{"done":"R$ 10,00"}',
      '{"ref":"e1"}',
    ];
    const gateway = {
      async navigatorReady() {
        return true;
      },
      async stream(call: { session?: string; system: unknown; messages: { content: unknown }[] }) {
        recorded.push({ session: call.session, system: call.system, prompt: String(call.messages[0]?.content) });
        return { text: turns.shift() ?? '{"done":"ok"}' };
      },
    } as unknown as WebTaskDeps["gateway"];

    let url = "";
    const link = {
      async act(c: { command: string; args: string[] }) {
        if (c.command === "open") url = c.args[0] ?? "";
        if (c.command === "click") url = "https://shop.test/mug";
        if (c.command === "snapshot") {
          return {
            ok: true as const,
            data:
              url === "https://shop.test/mug"
                ? { snapshot: '- StaticText "R$ 10,00"', refs: {}, origin: url }
                : { snapshot: '- link "Mug" [ref=e1]', refs: { e1: { role: "link", name: "Mug" } }, origin: url },
          };
        }
        return { ok: true as const, data: {} };
      },
      async batch(list: { command: string; args: string[] }[]) {
        const out = [];
        for (const c of list) out.push(await this.act(c));
        return out;
      },
      capture: async () => null,
    };

    const src = createWebTaskToolSource({
      judge: { name: "none", ask: async () => ({}) },
      models: ["inception/mercury-2.5"],
      gateway,
      serverBrowser: { link: () => link },
    });
    const [tool] = await src.tools(ctx);
    const out = await tool?.execute({ task: "Find the blue mug price" }, ctx);
    expect(out?.isError).toBeUndefined();
    expect(recorded).toHaveLength(3);

    // Every round shares the exact same sticky session ID and identical system+Task prefix.
    expect(recorded[0]?.session).toStartWith(`web_task:${ctx.runId}:`);
    expect(recorded[1]?.session).toBe(recorded[0]?.session);
    expect(recorded[2]?.session).toBe(recorded[0]?.session);
    expect(typeof recorded[0]?.system).toBe("string");
    expect(String(recorded[0]?.system)).toContain("Task: Find the blue mug price");
    expect(recorded[1]?.system).toBe(recorded[0]?.system);
    expect(recorded[2]?.system).toBe(recorded[0]?.system);
    // Task is hoisted into cached system, not repeated in per-round user messages.
    expect(recorded[0]?.prompt).not.toContain("Task: Find the blue mug price");

    // appGuide single-shot pointing remains stateless (no session).
    await src.appGuide({
      ctx,
      personId: f.owner.id,
      target: "Apply",
      refs: new Map([["@s1:e1", { role: "button", name: "Apply" }]]),
    });
    expect(recorded[3]?.session).toBeUndefined();
  });

  test("executor omits dead LEARN_QUESTION from continuationVerdict when memory review is active", async () => {
    const judgeCalls: JudgeRequest[] = [];
    const spyJudge: Judge = {
      name: "jev",
      calibrated: true,
      async ask(req) {
        judgeCalls.push(req);
        if (req.kind === "follow_through") {
          return {
            verdict: { choice: "done", probabilities: { done: 0.99 } },
            ...(req.questions.learn ? { learn: { choice: "none", probabilities: { none: 0.99 } } } : {}),
          };
        }
        return {};
      },
    };

    f = await setup({ reply: () => ({ chunks: ["Here is the deployment summary: all 4 services are healthy."] }) });
    const handlers = createJobHandlers({
      ...f.jobDeps,
      context: { ...f.context, judge: spyJudge },
    });

    // 1. Memory review OFF (interval === 0): `learn` question IS attached to `follow_through`.
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev summarize the deployment health across all services",
    });
    await drainOutbox(f.db, handlers);
    const offFollowThrough = judgeCalls.filter((c) => c.kind === "follow_through");
    expect(offFollowThrough.length).toBeGreaterThanOrEqual(1);
    expect(offFollowThrough.at(-1)?.questions.learn).toBeDefined();

    // 2. Memory review ON (interval > 0): `learn` question is OMITTED from `follow_through`.
    judgeCalls.length = 0;
    await setMemoryReviewSettings(f.db, f.owner.id, f.org.id, { interval: 10, skillLearning: "automatic" });
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev summarize the staging deployment health and report any anomalies",
    });
    await drainOutbox(f.db, handlers);
    const onFollowThrough = judgeCalls.filter((c) => c.kind === "follow_through");
    expect(onFollowThrough.length).toBeGreaterThanOrEqual(1);
    expect(onFollowThrough.at(-1)?.questions.learn).toBeUndefined();
  });
});
