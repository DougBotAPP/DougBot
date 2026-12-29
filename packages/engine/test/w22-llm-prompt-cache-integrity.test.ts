import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import {
  createAnthropicProvider,
  createOpenRouterProvider,
  type ModelRequest,
  parseOpenRouterModels,
  setOpenRouterModels,
} from "@dougbot/providers";
import openRouterFixture from "../../providers/test/fixtures/openrouter-models.json";
import {
  createAgent,
  describeCapabilities,
  drainOutbox,
  grantScopes,
  openPersonAgentDm,
  postPersonMessage,
  presentTools,
  RIGHT_HAND,
  rightHandPrompt,
} from "../src";
import { markOrgResource } from "../src/cache";
import { turnNotes } from "../src/context";
import { cacheLifeMs } from "../src/prompt-cache-ttl";
import { prefixHashes } from "../src/prompt-prefix";
import { rightHandPromptParts } from "../src/right-hand-prompt";
import { isCore, isStableTool, toolGroupKey, WHATSAPP_GROUP, WHATSAPP_TOOLS } from "../src/tools/directory";
import type { ToolDefinition } from "../src/tools/types";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  setOpenRouterModels({}, 0);
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const dummyTool = (name: string, extra: Partial<ToolDefinition> = {}): ToolDefinition => ({
  name,
  description: `Tool ${name}.`,
  scope: "",
  inputSchema: { type: "object", properties: {} },
  execute: async () => ({ content: "ok" }),
  ...extra,
});

async function captureAnthropicBody(request: ModelRequest, session?: string): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> = {};
  const fetcher = (async (_url: unknown, init?: RequestInit) => {
    body = JSON.parse(String(init?.body ?? "{}"));
    throw new Error("captured");
  }) as unknown as typeof fetch;
  await createAnthropicProvider({ fetch: fetcher, maxRetries: 0 })
    .stream(request, { apiKey: "k", session, onDelta: () => {} })
    .catch(() => {});
  return body;
}

async function captureOpenRouterBody(request: ModelRequest, session?: string): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> = {};
  const fetcher = (async (_url: unknown, init?: RequestInit) => {
    body = JSON.parse(String(init?.body ?? "{}"));
    throw new Error("captured");
  }) as unknown as typeof fetch;
  await createOpenRouterProvider({ fetch: fetcher, maxRetries: 0 })
    .stream(request, { apiKey: "or-k", session, onDelta: () => {} })
    .catch(() => {});
  return body;
}

function countOpenRouterBreakpoints(body: Record<string, unknown>): number {
  let count = body.cache_control ? 1 : 0;
  for (const t of (body.tools as Record<string, unknown>[] | undefined) ?? []) {
    if (t.cache_control) count += 1;
  }
  for (const m of (body.messages as { content?: unknown }[] | undefined) ?? []) {
    if (!Array.isArray(m.content)) continue;
    for (const part of m.content as Record<string, unknown>[]) {
      if (part.cache_control) count += 1;
    }
  }
  return count;
}

describe("1. rightHandPrompt volatile/stable split & API prefix cache integrity", () => {
  test("rightHandPromptParts separates static standing rules from live/volatile snapshot while rightHandPrompt stays full", async () => {
    f = await setup({ rightHand: true, reply: () => ({ chunks: ["ok"] }) });
    const [rh] = await f.db
      .select()
      .from(schema.agents)
      .where(and(eq(schema.agents.orgId, f.org.id), eq(schema.agents.builtin, RIGHT_HAND)));
    if (!rh) throw new Error("expected right hand agent");

    const input = {
      orgId: f.org.id,
      agent: { id: rh.id, name: rh.name, handle: rh.handle },
      personId: f.owner.id,
      inDm: true,
    };

    const parts = await rightHandPromptParts({ db: f.db }, input);
    const full = await rightHandPrompt({ db: f.db }, input);
    expect([parts.standing, ...parts.turn].filter(Boolean).join("\n\n")).toBe(full);

    // Standing prompt carries permanent identity/rules only; never volatile live state or per-speaker lines.
    expect(parts.standing).toContain("# Your cards");
    expect(parts.standing).toContain(`You are ${rh.name} (@${rh.handle})`);
    expect(parts.standing).not.toContain("# Who you talk to");
    expect(parts.standing).not.toContain("# The team now");
    expect(parts.standing).not.toContain("# Not set up yet");
    expect(parts.standing).not.toContain("# Where you are");

    // Volatile sections live in `turn` so they sit after the cached prefix.
    const turnJoined = parts.turn.join("\n\n");
    expect(turnJoined).toContain("# Who you talk to");
    expect(turnJoined).toContain("# The team now");
    expect(turnJoined).toContain("# Where you are");

    // `skipLiveSnapshot` skips live team/portal snapshot DB reads while preserving standing instructions.
    const skipped = await rightHandPromptParts({ db: f.db }, { ...input, skipLiveSnapshot: true });
    expect(skipped.standing).toBe(parts.standing);
    expect(skipped.turn.join("\n\n")).not.toContain("# The team now");
  });

  test("1% budget tick keeps Right Hand system[2], standingPrompt, and API prefixHashes byte-identical while updating # This turn", async () => {
    f = await setup({ rightHand: true, reply: () => ({ chunks: ["ok"] }) });
    const [rh] = await f.db
      .select()
      .from(schema.agents)
      .where(and(eq(schema.agents.orgId, f.org.id), eq(schema.agents.builtin, RIGHT_HAND)));
    if (!rh) throw new Error("expected right hand agent");

    // Give teammate agent a $100 monthly budget so "# The team now" renders a live % spent figure.
    await f.db
      .update(schema.agents)
      .set({ monthlyBudgetNanoUsd: 100 * 1_000_000_000 })
      .where(eq(schema.agents.id, f.agent.id));

    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, rh.id);

    const recordSpend = async (usd: number) => {
      await f.db.insert(schema.usageRecords).values({
        orgId: f.org.id,
        agentId: f.agent.id,
        kind: "agent",
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        requestedModel: "claude-sonnet-5-5",
        inputTokens: 1000,
        outputTokens: 500,
        costNanoUsd: Math.round(usd * 1_000_000_000),
      });
    };

    // Turn 1: 12% of monthly budget spent ($12 / $100).
    await recordSpend(12);
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, dm.id, {
      body: "oi doug, tudo bem?",
    });
    await drainOutbox(f.db, f.handlers);

    // Turn 2: budget ticks by +1% to 13% ($13 / $100).
    await recordSpend(1);
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, dm.id, {
      body: "como está o time agora?",
    });
    await drainOutbox(f.db, f.handlers);

    expect(f.provider.calls.length).toBeGreaterThanOrEqual(2);
    const req1 = f.provider.calls[0]?.request;
    const req2 = f.provider.calls[1]?.request;
    if (!req1 || !req2) throw new Error("expected two model requests");

    // Prefix hashes up to system & rest MUST be 100% byte-identical across the 1% budget tick.
    const h1 = prefixHashes(req1);
    const h2 = prefixHashes(req2);
    expect(h2.system).toBe(h1.system);
    expect(h2.rest).toBe(h1.rest);

    // Neither cached system block contains live budget percentages or volatile per-speaker headers.
    const sys1 = (req1.system as { text: string; after?: boolean }[])
      .filter((b) => !b.after)
      .map((b) => b.text)
      .join("\n\n");
    expect(sys1).toContain("# Your cards");
    expect(sys1).not.toContain("# The team now");
    expect(sys1).not.toContain("# Who you talk to");
    expect(sys1).not.toContain("12%");
    expect(sys1).not.toContain("13%");

    // The volatile live data IS still delivered in `# This turn` (`notes.text`) with the exact updated percentage!
    expect(req1.notes?.text).toContain("The team now");
    expect(req1.notes?.text).toContain("12%");
    expect(req2.notes?.text).toContain("The team now");
    expect(req2.notes?.text).toContain("13%");
  });
});

describe("2. Anthropic & OpenRouter oneShot, cacheLifeMs & OpenRouter tool breakpoint", () => {
  test("Anthropic omits top-level cache_control on one-shot calls while preserving system/tool caching and prewarm", async () => {
    const baseReq: ModelRequest = {
      model: "claude-sonnet-5-5",
      system: [{ text: "rules", cache: true }],
      messages: [{ role: "user", content: "classify this once" }],
      tools: [{ name: "a_core", description: "core", inputSchema: { type: "object" }, stable: true }],
      maxTokens: 100,
    };

    // One-shot (no session, 1 message): omit top-level cache_control so unique user payloads don't pay +25% write surcharge.
    const shot = await captureAnthropicBody(baseReq, undefined);
    expect(shot.cache_control).toBeUndefined();
    expect((shot.system as Record<string, unknown>[])[0]?.cache_control).toEqual({ type: "ephemeral" });
    expect((shot.tools as Record<string, unknown>[])[0]?.cache_control).toEqual({ type: "ephemeral" });

    // Prewarm (maxTokens: 0, no session): keep top-level cache_control.
    const prewarm = await captureAnthropicBody({ ...baseReq, maxTokens: 0 }, undefined);
    expect(prewarm.cache_control).toEqual({ type: "ephemeral" });

    // Session call (conversation): keep top-level cache_control.
    const convo = await captureAnthropicBody(baseReq, "conv-1");
    expect(convo.cache_control).toEqual({ type: "ephemeral" });

    // Multi-message call without session: keep top-level cache_control.
    const multi = await captureAnthropicBody(
      {
        ...baseReq,
        messages: [
          { role: "user", content: "one" },
          { role: "assistant", content: "two" },
          { role: "user", content: "three" },
        ],
      },
      undefined,
    );
    expect(multi.cache_control).toEqual({ type: "ephemeral" });
  });

  test("OpenRouter Claude honors oneShot, places 1 stable-tool breakpoint, and respects the 4-breakpoint cap", async () => {
    setOpenRouterModels(parseOpenRouterModels(openRouterFixture));
    const tools = [
      { name: "z_dynamic", description: "dyn", inputSchema: { type: "object" } },
      { name: "b_core", description: "core b", inputSchema: { type: "object" }, stable: true },
      { name: "a_core", description: "core a", inputSchema: { type: "object" }, stable: true },
    ];
    const system = [
      { text: "org", cache: true },
      { text: "agent", cache: true },
      { text: "settled", cache: true },
      { text: "turn" },
    ];

    // 1. One-shot (no session, 1 message): no top-level cache_control; tool breakpoint + up to 3 system breakpoints (<= 4 total).
    const shot = await captureOpenRouterBody(
      {
        model: "~anthropic/claude-sonnet-latest",
        system,
        messages: [{ role: "user", content: "summarize this" }],
        tools,
        cacheTtl: "1h",
        maxTokens: 100,
      },
      undefined,
    );
    expect(shot.cache_control).toBeUndefined();
    const shotTools = shot.tools as { function: { name: string }; cache_control?: unknown }[];
    expect(shotTools.map((t) => t.function.name)).toEqual(["a_core", "b_core", "z_dynamic"]);
    expect(shotTools[0]?.cache_control).toBeUndefined();
    expect(shotTools[1]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(shotTools[2]?.cache_control).toBeUndefined();
    expect(countOpenRouterBreakpoints(shot)).toBe(4);

    // 2. Conversation with session + history breakpoint: auto + tool + history + 1 system = 4 breakpoints max!
    const convo = await captureOpenRouterBody(
      {
        model: "~anthropic/claude-sonnet-latest",
        system,
        messages: [
          { role: "user", content: "first" },
          { role: "assistant", content: "reply" },
          { role: "user", content: "second" },
        ],
        notes: { at: 2, text: "# This turn\nNow" },
        tools,
        cacheTtl: "1h",
        maxTokens: 100,
      },
      "conv-1",
    );
    expect(convo.cache_control).toEqual({ type: "ephemeral" });
    const convoTools = convo.tools as { function: { name: string }; cache_control?: unknown }[];
    expect(convoTools[1]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(countOpenRouterBreakpoints(convo)).toBeLessThanOrEqual(4);
    expect(countOpenRouterBreakpoints(convo)).toBe(4);

    // 3. Prewarm (maxTokens: 0) keeps top-level cache_control even without session.
    const prewarm = await captureOpenRouterBody(
      {
        model: "~anthropic/claude-sonnet-latest",
        system: [{ text: "org", cache: true }],
        messages: [{ role: "user", content: "warm" }],
        maxTokens: 0,
      },
      undefined,
    );
    expect(prewarm.cache_control).toEqual({ type: "ephemeral" });

    // 4. Non-Claude OpenRouter model gets no cache_control anywhere while stable tools still sort first.
    const nonClaude = await captureOpenRouterBody(
      {
        model: "~openai/gpt-luna-latest",
        system: [{ text: "org", cache: true }],
        messages: [{ role: "user", content: "hi" }],
        tools,
        cacheTtl: "1h",
        maxTokens: 100,
      },
      "conv-1",
    );
    expect(nonClaude.cache_control).toBeUndefined();
    expect(countOpenRouterBreakpoints(nonClaude)).toBe(0);
    expect((nonClaude.tools as { function: { name: string } }[]).map((t) => t.function.name)).toEqual([
      "a_core",
      "b_core",
      "z_dynamic",
    ]);
  });

  test("cacheLifeMs classifies OpenRouter Anthropic Claude (1h/5m) and OpenRouter GPT-5.6+ (30m) accurately", () => {
    expect(cacheLifeMs("anthropic/claude-sonnet-5.5", "1h")).toBe(3_600_000);
    expect(cacheLifeMs("~anthropic/claude-sonnet-latest", "1h")).toBe(3_600_000);
    expect(cacheLifeMs("anthropic/claude-sonnet-5.5", undefined)).toBe(300_000);
    expect(cacheLifeMs("~anthropic/claude-opus-latest", undefined)).toBe(300_000);

    expect(cacheLifeMs("openai/gpt-5.6", undefined)).toBe(1_800_000);
    expect(cacheLifeMs("~openai/gpt-6.2-sol", undefined)).toBe(1_800_000);
    expect(cacheLifeMs("openai/gpt-5.5", undefined)).toBe(300_000);
    expect(cacheLifeMs("openai/gpt-4o", undefined)).toBe(300_000);
    expect(cacheLifeMs("z-ai/glm-5.3", "1h")).toBe(300_000);
  });
});

describe("3. All 14 whatsapp_* tools grouped in directory.ts", () => {
  const expected14 = [
    "whatsapp_conversations",
    "whatsapp_read",
    "whatsapp_search",
    "whatsapp_ad_leads",
    "whatsapp_open_file",
    "whatsapp_suggest",
    "whatsapp_group_info",
    "whatsapp_agent",
    "whatsapp_send",
    "whatsapp_send_poll",
    "whatsapp_link_me",
    "whatsapp_contact_member",
    "whatsapp_number_rules",
    "whatsapp_group_rules",
  ];

  test("every whatsapp_* tool maps to the whatsapp group and is neither core nor stable", () => {
    expect(WHATSAPP_TOOLS.size).toBe(14);
    for (const name of expected14) {
      expect(WHATSAPP_TOOLS.has(name)).toBe(true);
      const t = dummyTool(name, { scope: "" });
      expect(toolGroupKey(t)).toBe(WHATSAPP_GROUP);
      expect(isCore(t)).toBe(false);
      expect(isStableTool(t)).toBe(false);
    }
  });

  test("presentTools defers whatsapp_* behind find_tools/use_tool so alternating speakers share an identical stable tool prefix", () => {
    const core = [dummyTool("ask_user"), dummyTool("remember"), dummyTool("search_context")];
    const allWa = expected14.map((name) => dummyTool(name));
    const twoWa = [dummyTool("whatsapp_conversations"), dummyTool("whatsapp_read")];

    const adminShown = presentTools([...core, ...allWa], undefined, []);
    const memberShown = presentTools([...core, ...twoWa], undefined, []);
    const noWaShown = presentTools([...core], undefined, []);

    // None of the 14 whatsapp_* tools leak into the default unloaded tool list.
    for (const name of expected14) {
      expect(adminShown.map((t) => t.name)).not.toContain(name);
    }
    expect(adminShown.map((t) => t.name)).toContain("find_tools");
    expect(adminShown.map((t) => t.name)).toContain("use_tool");

    // Stable tool prefix is 100% identical across alternating speakers (14 vs 2 vs 0 WhatsApp tools).
    const stableNames = (list: ToolDefinition[]) => list.filter(isStableTool).map((t) => t.name);
    expect(stableNames(adminShown)).toEqual(stableNames(memberShown));
    expect(stableNames(memberShown)).toEqual(stableNames(noWaShown));

    // When loaded explicitly, describeCapabilities groups them under WhatsApp without demoting Conversation.
    const cap = describeCapabilities([...core, ...twoWa]);
    expect(cap).toContain("- Your tools for: Conversation");
    expect(cap).toContain("- WhatsApp: `whatsapp_conversations`, `whatsapp_read`");
  });
});

describe("4. capabilities.ts & context.ts API prompt cache stability", () => {
  test("describeCapabilities(compact: false) is byte-identical across warm connectors, 40ms cold loading, personalApps and tool-count changes", () => {
    const own = dummyTool("web_search", { scope: "" });
    const app = (id: string, label: string, count: number, sensitive = false): ToolDefinition[] =>
      Array.from({ length: count }, (_, i) =>
        dummyTool(`${id}_tool_${i}`, {
          description: `A ${label} tool.`,
          scope: `custom:${id}:read`,
          connectionId: id,
          connectorLabel: label,
          sensitive,
        }),
      );
    const waiting = (label: string) => ({ label, reason: "its tools didn't load just now", loading: true as const });
    const missing = { label: "Sentry", reason: "not enabled for you" };
    const apps = {
      slack: app("slack", "Slack", 3, true),
      asana: app("asana", "Asana", 45), // triggers big-connector directory (> 40 tools)
      mine: app("m", "My CRM", 2),
    };

    for (const answering of [false, true]) {
      const say = (tools: ToolDefinition[], loading: string[], personalApps: string[] = []) =>
        describeCapabilities(presentTools([own, ...tools]), [...loading.map(waiting), missing], false, {
          compact: false,
          answering,
          personalApps,
        });
      const warm = say([...apps.slack, ...apps.asana, ...apps.mine], []);
      expect(warm).toContain("- Connected apps: Asana, My CRM, Slack");
      expect(warm).toContain("Sentry: not enabled for you");
      expect(warm).not.toContain("its tools didn't load just now");
      // One app cold (40ms timeout -> loading: true)
      expect(say([...apps.asana, ...apps.mine], ["Slack"])).toBe(warm);
      // All org apps cold + personal app cold
      expect(say([], ["Asana", "Slack"], ["My CRM"])).toBe(warm);
      // App server returns a different tool count
      expect(say([...apps.asana.slice(10), ...apps.mine, ...apps.slack.slice(1)], [])).toBe(warm);
    }

    // Agent with ONLY connected apps (0 built-in tools) keeps warm === cold and never claims "no tools".
    const onlyWarm = describeCapabilities(apps.slack, [], false, { compact: false });
    const onlyCold = describeCapabilities([], [waiting("Slack")], false, { compact: false });
    expect(onlyCold).toBe(onlyWarm);
    expect(onlyWarm).toContain("- Connected apps: Slack");
    expect(onlyWarm).not.toContain("you have no tools");
  });

  test("context.ts orders static skillsBlock BEFORE capBlock/teamBlock and isolates activeMeetingLine as a turn block", async () => {
    f = await setup({ askAgent: true, issueTools: true, skillTools: true, reply: () => ({ chunks: ["ok"] }) });
    // Add a teammate outside this channel so `# Your team` is emitted, and grant tools so `# What you can do` is emitted.
    await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      {
        name: "Designer",
        handle: "designer",
        role: "Product designer",
        instructions: "Design things.",
      },
      { model: "claude-sonnet-5-5" },
    );
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "issues:read" }]);

    // Attach an agent-owned skill so `# Your skills` is emitted.
    const [skill] = await f.db
      .insert(schema.skills)
      .values({
        orgId: f.org.id,
        slug: "pr-review-checklist",
        name: "PR review checklist",
        description: "Checklist for reviewing pull requests.",
        body: "Always verify tests and types.",
        source: "manual",
      })
      .returning();
    if (!skill) throw new Error("failed to create skill");
    await f.db.insert(schema.agentSkills).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      skillId: skill.id,
    });

    // Run 1: no active meeting.
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev oi",
    });
    await drainOutbox(f.db, f.handlers);
    const reqNoMeeting = f.provider.calls.at(-1)?.request;
    if (!reqNoMeeting) throw new Error("expected first call");

    const sysBlocks = (reqNoMeeting.system as { text: string; cache?: boolean; after?: boolean }[]).filter(
      (b) => !b.after,
    );
    const skillsIdx = sysBlocks.findIndex((b) => b.text.includes("# Available skills"));
    const capIdx = sysBlocks.findIndex((b) => b.text.includes("# What you can do"));
    const teamIdx = sysBlocks.findIndex((b) => b.text.includes("# Your team"));
    expect(skillsIdx).toBeGreaterThan(-1);
    expect(capIdx).toBeGreaterThan(skillsIdx);
    expect(teamIdx).toBeGreaterThan(capIdx);
    // Settled cache breakpoint sits on the last settled block (teamBlock).
    expect(sysBlocks[teamIdx]?.cache).toBe(true);

    // Run 2: insert an active meeting in the workspace — cached system prefix MUST remain byte-identical!
    await f.db.insert(schema.meetingSessions).values({
      id: Bun.randomUUIDv7(),
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      requestedByUserId: f.owner.id,
      title: "Weekly sync",
      platform: "google_meet",
      urlHash: "hash-weekly-sync",
      urlCiphertext: "cipher",
      urlWrappedDataKey: "wrapped",
      urlKekId: "kek-1",
      urlLabel: "meet.google.com/abc-defg-hij",
      status: "in_call",
      sessionCode: "SYNC1",
    });
    markOrgResource(f.org.id, "meetings");
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev ainda por aí?",
    });
    await drainOutbox(f.db, f.handlers);
    const reqWithMeeting = f.provider.calls.at(-1)?.request;
    if (!reqWithMeeting) throw new Error("expected second call");

    // Prefix hashes of system & rest stay identical when a meeting starts!
    expect(prefixHashes(reqWithMeeting).system).toBe(prefixHashes(reqNoMeeting).system);
    expect(prefixHashes(reqWithMeeting).rest).toBe(prefixHashes(reqNoMeeting).rest);
    // And the active meeting line is delivered in `# This turn` (`notes.text`) via turnNotes.
    expect(reqWithMeeting.notes?.text).toContain("Weekly sync");
    const directNotes = turnNotes(reqWithMeeting.system as { text: string }[], 0, [{ role: "user", content: "hi" }]);
    expect(directNotes.system.every((b) => !(b.text.includes("Weekly sync") && !b.after))).toBe(true);
  });
});
