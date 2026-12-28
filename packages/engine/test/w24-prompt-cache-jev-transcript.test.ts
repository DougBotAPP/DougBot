import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { AUTO_MODEL, laidOut, type ModelMessage, type ModelRequest, type ToolImage } from "@dougbot/providers";
import {
  aboutPortal,
  buildRunContext,
  CORE_GROUPS,
  type ContextBlock,
  choosePreTurnJudges,
  createFakeJudge,
  createFileArtifact,
  createJobHandlers,
  createVaultItem,
  describeCapabilities,
  drainOutbox,
  grantScopes,
  hydrateTranscriptImages,
  isStableTool,
  MEDIA_GEN_TOOLS,
  MEETINGS_TOOLS,
  PORTAL_TOOLS,
  postPersonMessage,
  presentTools,
  RARE_TOOLS,
  resolveCall,
  type StoredToolImage,
  stripArtifactImageData,
  type ToolContext,
  type ToolDefinition,
  toolGroupKey,
  turnNotes,
  updateAgent,
  type VaultDeps,
} from "../src";
import { continuationVerdict } from "../src/continuation";
import { createBrandToolSource } from "../src/doug-team/brand-tool";
import { prefixCheck, prefixHashes } from "../src/prompt-prefix";
import { createVideoAudioBankToolSource } from "../src/video-audio-bank";
import { createWebToolSource } from "../src/web-tools";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

const stubTool = (name: string, scope = "", extra: Partial<ToolDefinition> = {}): ToolDefinition => ({
  name,
  description: `Run ${name} for the workspace.`,
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
  scope,
  execute: async () => ({ content: `${name} ok` }),
  ...extra,
});

describe("1. Ungrouped tool grouping (portal, meetings, media, rare) and wire-byte reduction", () => {
  const ALL_23_TARGETS = [
    "portal_board",
    "portal_card",
    "send_for_approval",
    "send_new_version",
    "edit_portal_post",
    "delete_portal_post",
    "portal_client_file",
    "portal_archive",
    "portal_work",
    "portal_clients",
    "portal_plan",
    "meeting_join",
    "meeting_speak",
    "meeting_share_screen",
    "meeting_stop_screen",
    "meeting_read_live",
    "meeting_leave",
    "meeting_status",
    "search_audio_bank",
    "phone_call",
    "save_brand",
    "web_map",
    "web_crawl",
  ] as const;

  test("none of the 23 target tools belong to CORE_GROUPS or isStableTool, and all stay 1-hop callable", async () => {
    const core = [
      stubTool("ask_user"),
      stubTool("remember"),
      stubTool("search_context"),
      stubTool("web_search"),
      stubTool("web_fetch"),
    ];
    const targetTools = ALL_23_TARGETS.map((name) => stubTool(name, ""));
    const catalog = [...core, ...targetTools];

    for (const tool of targetTools) {
      const group = toolGroupKey(tool);
      expect(CORE_GROUPS.has(group), tool.name).toBe(false);
      expect(isStableTool(tool), tool.name).toBe(false);
    }
    expect(PORTAL_TOOLS.size).toBe(11);
    expect(MEETINGS_TOOLS.size).toBe(7);
    expect(MEDIA_GEN_TOOLS.size).toBe(1);
    for (const name of ["phone_call", "save_brand", "web_map", "web_crawl"]) {
      expect(RARE_TOOLS.has(name), name).toBe(true);
    }

    const shown = presentTools(catalog, undefined, []);
    const shownNames = shown.map((t) => t.name);
    for (const name of ALL_23_TARGETS) {
      expect(shownNames).not.toContain(name);
    }
    expect(shownNames).toContain("find_tools");
    expect(shownNames).toContain("use_tool");

    // Capabilities still advertise the new groups cleanly.
    const caps = describeCapabilities(shown);
    expect(caps).toContain("Approval portal & Gestão de projetos (11)");
    expect(caps).toContain("Live meetings (7)");
    expect(caps).toContain("Media and audio generation (1)");

    // Every deferred tool remains searchable via find_tools and 1-hop callable via use_tool.
    const find = shown.find((t) => t.name === "find_tools");
    const allByName = new Map(catalog.map((t) => [t.name, t]));
    const portalHit = (await find?.execute({ query: "portal board approval" }, {} as ToolContext))?.content ?? "";
    expect(portalHit).toContain("portal_board");
    for (const name of ALL_23_TARGETS) {
      const resolved = resolveCall(shown, allByName, {
        name: "use_tool",
        input: { tool: name, arguments: { q: "x" } },
      });
      expect("call" in resolved && resolved.call.name).toBe(name);
    }

    // Loading portal, meetings or media explicitly restores their tools.
    expect(presentTools(catalog, undefined, ["portal"]).map((t) => t.name)).toContain("portal_board");
    expect(presentTools(catalog, undefined, ["meetings"]).map((t) => t.name)).toContain("meeting_join");
    expect(presentTools(catalog, undefined, ["media"]).map((t) => t.name)).toContain("search_audio_bank");
  });

  test("real tool sources defer save_brand, search_audio_bank, web_map and web_crawl out of core", async () => {
    f = await setup({ toolsOnDemand: true, contextTools: true, rightHand: true });
    const [doug] = await f.db
      .select()
      .from(schema.agents)
      .where(eq(schema.agents.orgId, f.org.id))
      .then((rows) => rows.filter((a) => a.handle === "doug"));
    const ctx = {
      db: f.db,
      orgId: f.org.id,
      agentId: doug?.id ?? f.agent.id,
      channelId: f.general.id,
      threadRootId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      triggerMessageId: crypto.randomUUID(),
      background: false,
    } as unknown as ToolContext;
    const realTools: ToolDefinition[] = [
      ...(await createBrandToolSource().tools(ctx)),
      ...(await createVideoAudioBankToolSource({
        offerToAll: true,
        dir: "/tmp",
      }).tools(ctx)),
      ...(await createWebToolSource({ firecrawl: { key: "test-key" } }).tools(ctx)),
    ];
    expect(realTools.map((t) => t.name)).toEqual(expect.arrayContaining(["search_audio_bank", "web_map", "web_crawl"]));
    const coreShown = presentTools(realTools, undefined, []);
    for (const name of ["save_brand", "search_audio_bank", "web_map", "web_crawl"]) {
      expect(
        coreShown.some((t) => t.name === name),
        name,
      ).toBe(false);
    }
    expect(coreShown.some((t) => t.name === "web_search")).toBe(true);
    expect(coreShown.some((t) => t.name === "web_fetch")).toBe(true);
  });

  test("contextual auto-keep loads portal tools on portal words and meetings tools on meeting call URL", async () => {
    expect(aboutPortal("Abra o portal de aprovação do cliente")).toBe(true);
    expect(aboutPortal("Atualize o cronograma da pauta ?card=abc")).toBe(true);
    expect(aboutPortal("Qual o saldo da conta?")).toBe(false);

    f = await setup({
      toolsOnDemand: true,
      contextTools: true,
      toolSources: [
        {
          name: "portal-and-meetings",
          tools: async () => [stubTool("portal_board", ""), stubTool("meeting_join", ""), stubTool("web_crawl", "")],
        },
      ],
      judge: () => 0,
      reply: () => ({ chunks: ["Feito."] }),
    });

    await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, {
      body: "@dev Confira o portal de aprovação para este cliente.",
    });
    await drainOutbox(f.db, f.handlers);
    const turn0Names = f.provider.calls[0]?.request.tools?.map((t) => t.name) ?? [];
    expect(turn0Names).toContain("portal_board");
    expect(turn0Names).not.toContain("meeting_join");
    expect(turn0Names).not.toContain("web_crawl");

    await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, {
      body: "@dev Entre nesta reunião agora: https://meet.google.com/abc-defg-hij",
    });
    await drainOutbox(f.db, f.handlers);
    const turn1Names = f.provider.calls[1]?.request.tools?.map((t) => t.name) ?? [];
    expect(turn1Names).toContain("meeting_join");
    expect(turn1Names).not.toContain("web_crawl");
  });
});

describe("2. find_tools catalogHint connectionId exclusion + warm-turn prefix stability", () => {
  test("find_tools.description stays byte-identical as MCP/connector tools appear or change", async () => {
    const base = [stubTool("ask_user"), stubTool("list_issues", "issues:read"), stubTool("portal_board", "")];
    const mcpA = [
      stubTool("linear_list_issues", "linear:read", { connectionId: "conn-linear", connectorLabel: "Linear" }),
    ];
    const mcpB = [
      ...mcpA,
      stubTool("notion_search_pages", "notion:read", { connectionId: "conn-notion", connectorLabel: "Notion" }),
      stubTool("slack_post_message", "slack:write", { connectionId: "conn-slack", connectorLabel: "Slack" }),
    ];

    const desc0 = presentTools(base, undefined, [], undefined, false, true).find(
      (t) => t.name === "find_tools",
    )?.description;
    const descA = presentTools([...base, ...mcpA], undefined, [], undefined, false, true).find(
      (t) => t.name === "find_tools",
    )?.description;
    const shownB = presentTools([...base, ...mcpB], undefined, [], undefined, false, true);
    const findB = shownB.find((t) => t.name === "find_tools");
    const descB = findB?.description;

    expect(desc0).toBeDefined();
    expect(descA).toBe(desc0);
    expect(descB).toBe(desc0);
    expect(descB).not.toContain("linear_list_issues");
    expect(descB).not.toContain("notion_search_pages");
    expect(descB).toContain("list_issues");
    expect(descB).toContain("portal_board");

    // Connector tools remain fully searchable by find_tools.
    const found = (await findB?.execute({ query: "notion pages" }, {} as ToolContext))?.content ?? "";
    expect(found).toContain("notion_search_pages");
  });

  test("warm API follow-up preserves previously loaded tool groups, skips tool_groups Jev and keeps prefix hashes identical", async () => {
    const connId = "01955555-5555-7555-8555-555555555555";
    let warmBrowserCalls = 0;
    f = await setup({
      toolsOnDemand: true,
      contextTools: true,
      issueTools: true,
      toolSources: [
        {
          name: "connectors-and-browser",
          tools: async () => [
            stubTool("sentry_search_issues", "sentry:read", { connectionId: connId, connectorLabel: "Sentry" }),
            stubTool("browser_open", "browser:use"),
          ],
        },
      ],
      judge: (kind, _id, _state, q) => {
        if (kind === "tool_groups" && JSON.stringify(q.instructions).includes("Browser")) return 0.9;
        if (kind === "tool_groups" && JSON.stringify(q.instructions).includes("Issues")) return 0.9;
        return 0;
      },
      reply: () => ({ chunks: ["Tudo verificado."] }),
    });
    await grantScopes(f.db, f.org.id, f.agent.id, [
      { connectionId: connId, scope: "sentry:read" },
      { connectionId: null, scope: "issues:read" },
      { connectionId: null, scope: "browser:use" },
    ]);
    const handlers = createJobHandlers({
      ...f.jobDeps,
      warmBrowser: () => {
        warmBrowserCalls++;
      },
    });
    const judge = f.context.judge as ReturnType<typeof createFakeJudge>;

    const m1 = await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, {
      body: "@dev Abra o navegador e verifique as issues abertas do projeto.",
    });
    await drainOutbox(f.db, handlers);
    expect(judge.calls.filter((c) => c.kind === "tool_groups")).toHaveLength(1);
    expect(warmBrowserCalls).toBe(1);

    // Warm follow-up inside the same thread immediately after: preserves tools[], skips tool_groups Jev and skips warmBrowser.
    await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, {
      body: "@dev Agora confira os detalhes do segundo item dessa lista.",
      threadId: m1.id,
    });
    await drainOutbox(f.db, handlers);
    expect(judge.calls.filter((c) => c.kind === "tool_groups")).toHaveLength(1);
    expect(warmBrowserCalls).toBe(1);

    // Turn 3 warm follow-up: freezes messages[0] cleanly without notes.
    await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, {
      body: "@dev Agora confira os detalhes do terceiro item dessa lista.",
      threadId: m1.id,
    });
    await drainOutbox(f.db, handlers);
    expect(judge.calls.filter((c) => c.kind === "tool_groups")).toHaveLength(1);
    expect(warmBrowserCalls).toBe(1);

    // Turn 4 warm follow-up: history anchor (messages[0]) is identical across Turn 3 -> Turn 4 (`broke === null`).
    await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, {
      body: "@dev Agora confira os detalhes do quarto item dessa lista.",
      threadId: m1.id,
    });
    await drainOutbox(f.db, handlers);
    expect(judge.calls.filter((c) => c.kind === "tool_groups")).toHaveLength(1);
    expect(warmBrowserCalls).toBe(1);

    const [firstReq, secondReq, thirdReq, fourthReq] = f.provider.calls.map((c) => c.request);
    if (!firstReq || !secondReq || !thirdReq || !fourthReq) throw new Error("expected four provider calls");
    const firstHash = prefixHashes(firstReq);
    const secondHash = prefixHashes(secondReq);
    const thirdHash = prefixHashes(thirdReq);
    const fourthHash = prefixHashes(fourthReq);
    expect(secondHash.tools).toBe(firstHash.tools);
    expect(secondHash.system).toBe(firstHash.system);
    expect(secondHash.rest).toBe(firstHash.rest);
    expect(prefixCheck(fourthHash, thirdHash).broke).toBeNull();
    expect(secondReq.tools?.map((t) => t.name)).toEqual(firstReq.tools?.map((t) => t.name));
    expect(thirdReq.tools?.map((t) => t.name)).toEqual(firstReq.tools?.map((t) => t.name));
    expect(fourthReq.tools?.map((t) => t.name)).toEqual(firstReq.tools?.map((t) => t.name));
  });
});

describe("3. apiSplit moves live-mutable blocks after cached conversation history", () => {
  test("turnNotes omits apiSplit(system='') blocks from wire system[] while injecting updated notes into # This turn", () => {
    const buildReq = (liveIssueText: string, liveVaultText: string, strategyText: string): ModelRequest => {
      const blocks: ContextBlock[] = [
        { text: "# Conduct\nAnswer directly." },
        { text: "# About the organization\nAcme.", cache: true },
        { text: "# What you can do\nCore tools.", cache: true },
        {
          text: liveIssueText,
          apiSplit: { system: "", notes: liveIssueText },
        },
        {
          text: liveVaultText,
          apiSplit: { system: "", notes: liveVaultText },
        },
        {
          text: strategyText,
          apiSplit: { system: "", notes: strategyText },
        },
        { text: "# Now\nMon, Dec 28, 2026.", turn: true },
      ];
      const messages: ModelMessage[] = [
        { role: "user", content: "[ana]: Turn 1 question" },
        { role: "assistant", content: "Turn 1 answer" },
        { role: "user", content: "[ana]: Turn 2 question" },
      ];
      const { system, notes } = turnNotes(blocks, messages.length - 1);
      return { model: "claude-sonnet-5-6", system, messages, notes, maxTokens: 500 };
    };

    const req1 = buildReq(
      "# Issue in progress\nStatus: open (v1)",
      "# Saved in Vault\nstripe_key",
      "# Strategies in force\nBudget: R$ 10k",
    );
    const req2 = buildReq(
      "# Issue in progress\nStatus: in_review (v2) — 3 new comments",
      "# Saved in Vault\nstripe_key, github_token",
      "# Strategies in force\nBudget: R$ 25k",
    );

    const h1 = prefixHashes(req1);
    const h2 = prefixHashes(req2);
    expect(prefixCheck(h2, h1).broke).toBeNull();
    expect(h2).toEqual(h1);

    const out2 = laidOut(req2);
    const wireSystem = (out2.system as { text: string }[]).map((b) => b.text).join("\n");
    expect(wireSystem).not.toContain("Issue in progress");
    expect(wireSystem).not.toContain("Saved in Vault");
    expect(wireSystem).not.toContain("Strategies in force");

    const lastMsg = JSON.stringify(out2.messages.at(-1));
    expect(lastMsg).toContain("Status: in_review (v2)");
    expect(lastMsg).toContain("github_token");
    expect(lastMsg).toContain("Budget: R$ 25k");
  });

  test("buildRunContext marks vaultSecrets with apiSplit so adding a Vault entry never busts API prefixHashes", async () => {
    f = await setup({ toolsOnDemand: true, contextTools: true });
    const vaultDeps: VaultDeps = {
      db: f.db,
      keyWrapper: f.keyWrapper,
      keyWrappers: [f.keyWrapper],
      pubsub: f.pubsub,
      sources: {},
    };
    const devAccess = { everyone: true, roleIds: [], userIds: [], allAgents: false, agentIds: [f.agent.id] };
    await createVaultItem(vaultDeps, f.owner.id, f.org.id, {
      kind: "key",
      scope: "team",
      title: "Stripe API",
      keyName: "STRIPE_KEY",
      secret: "sk-stripe-1234567890",
      access: devAccess,
    });
    const m1 = await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, { body: "@dev Conferindo o cofre." });
    const [r1] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, m1.id));
    if (!r1) throw new Error("missing run 1");
    const ctx1 = await buildRunContext(f.db, r1, f.agent, { maxMessages: 30, toolsAvailable: true });
    const req1: ModelRequest = {
      model: "claude-sonnet-5-6",
      ...turnNotes(ctx1.system, ctx1.messages.length - 1),
      messages: ctx1.messages,
      maxTokens: 500,
    };

    // Add a second Vault entry before the next run.
    await createVaultItem(vaultDeps, f.owner.id, f.org.id, {
      kind: "key",
      scope: "team",
      title: "GitHub Token",
      keyName: "GITHUB_TOKEN",
      secret: "ghp-token-1234567890",
      access: devAccess,
    });
    const ctx2 = await buildRunContext(f.db, r1, f.agent, { maxMessages: 30, toolsAvailable: true });
    const req2: ModelRequest = {
      model: "claude-sonnet-5-6",
      ...turnNotes(ctx2.system, ctx2.messages.length - 1),
      messages: ctx2.messages,
      maxTokens: 500,
    };

    const h1 = prefixHashes(req1);
    const h2 = prefixHashes(req2);
    expect(h2.system).toBe(h1.system);
    expect(h2.rest).toBe(h1.rest);
    const out2 = laidOut(req2);
    expect((out2.system as { text: string }[]).map((b) => b.text).join("\n")).not.toContain("GITHUB_TOKEN");
    expect(JSON.stringify(out2.messages.at(-1))).toContain("GITHUB_TOKEN");
  });
});

describe("4. Pre-turn & post-turn Jev coalescing", () => {
  test("choosePreTurnJudges coalesces auto_model + tool_groups into 1 calibrated Jev call and falls back cleanly on error", async () => {
    const tools = [stubTool("ask_user"), stubTool("list_issues", "issues:read"), stubTool("portal_board", "")];
    const autoInput = {
      orgId: "org-1",
      agentId: "agent-1",
      runId: "run-1",
      agent: { name: "Dev", role: "Developer", instructions: "Ship clean code." },
      message: "Liste as issues abertas e atualize o portal.",
      recent: ["person: Bom dia"],
      routine: false,
      mission: false,
      computer: false,
      tools: true,
      floor: "medium" as const,
    };

    const jev = createFakeJudge((kind, id) => {
      if (kind !== "tool_groups") return undefined;
      if (id === "tier")
        return { choice: "large", probabilities: { small: 0.05, medium: 0.15, large: 0.8 } as Record<string, number> };
      if (id === "effort")
        return { choice: "high", probabilities: { low: 0.05, medium: 0.15, high: 0.8 } as Record<string, number> };
      return 0.85;
    });

    const combined = await choosePreTurnJudges(jev, { auto: autoInput, tools });
    expect(jev.calls).toHaveLength(1);
    expect(jev.calls[0]?.kind).toBe("tool_groups");
    expect(jev.calls[0]?.calibrated).toBe(true);
    expect(Object.keys(jev.calls[0]?.questions ?? {})).toContain("tier");
    expect(Object.keys(jev.calls[0]?.questions ?? {})).toContain("effort");
    expect(Object.keys(jev.calls[0]?.keys ?? {})).not.toContain("tier");
    expect(combined.auto).toMatchObject({ tier: "large", effort: "high", source: "judge" });
    expect(combined.toolGroups.source).toBe("judge");
    expect(combined.toolGroups.groups).toContain("issues");
    expect(combined.toolGroups.groups).toContain("portal");

    // Non-calibrated judge keeps standalone auto_model without asking calibrated tool_groups.
    const llmOnly = createFakeJudge((kind, id) =>
      kind === "auto_model" ? (id === "tier" ? "medium" : "medium") : undefined,
    );
    llmOnly.calibrated = false;
    const nonCal = await choosePreTurnJudges(llmOnly, { auto: autoInput, tools });
    expect(llmOnly.calls.map((c) => c.kind)).toEqual(["auto_model"]);
    expect(nonCal.auto).toMatchObject({ tier: "medium", effort: "medium", source: "judge" });
    expect(nonCal.toolGroups.source).toBe("none");

    // Jev outage on calibrated call falls back cleanly to standalone chooseAutoModel while keeping toolGroups safe.
    const failingJev = createFakeJudge((kind, id) => {
      if (kind === "tool_groups") throw new Error("jev 503");
      return id === "tier" ? "large" : "medium";
    });
    const recovered = await choosePreTurnJudges(failingJev, { auto: autoInput, tools });
    expect(failingJev.calls.map((c) => c.kind)).toEqual(["tool_groups", "auto_model"]);
    expect(recovered.auto).toMatchObject({ tier: "large", effort: "medium", source: "judge" });
    expect(recovered.toolGroups.source).toBe("error");
  });

  test("post-turn continuationVerdict piggybacks ask_check onto follow_through in 1 Jev call (0 extra ask_check RTT)", async () => {
    const judge = createFakeJudge((kind, id) => {
      if (kind === "follow_through" && id === "verdict") return "done";
      if (kind === "follow_through" && id === "ask_check") return "findable";
      return undefined;
    });
    let piggybacked: string | null = null;
    const verdict = await continuationVerdict(judge, {
      orgId: "org-1",
      agentId: "agent-1",
      runId: "run-1",
      request: "Qual é a URL do repositório?",
      reply: "Você pode me passar a URL do repositório?",
      means: [],
      tried: [],
      runKind: "conversation",
      onAsk: (v) => {
        piggybacked = v;
      },
    });
    expect(verdict).toBe("done");
    expect(piggybacked === "findable").toBe(true);
    expect(judge.calls).toHaveLength(1);
    expect(judge.calls[0]?.kind).toBe("follow_through");
    expect(Object.keys(judge.calls[0]?.questions ?? {})).toContain("ask_check");

    // End-to-end engine run: pre-turn coalesced into 1 call, post-turn follow_through+ask_check coalesced into 1 call
    // even when verdict is `ask` (which otherwise makes a second serial `ask_check` judge RTT).
    f = await setup({
      toolsOnDemand: true,
      contextTools: true,
      issueTools: true,
      conductJudges: true,
      judge: (kind, id) => {
        if (kind === "tool_groups") {
          if (id === "tier") return "medium";
          if (id === "effort") return "medium";
          return 0.9;
        }
        if (kind === "follow_through" && id === "verdict") return "ask";
        if (kind === "follow_through" && id === "ask_check") return "person";
        return undefined;
      },
      reply: () => ({ chunks: ["Prefere o relatório em PDF ou CSV?"] }),
    });
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "issues:read" }]);
    await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: AUTO_MODEL });
    const runJudge = f.context.judge as ReturnType<typeof createFakeJudge>;

    await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, {
      body: "@dev Prepare o relatório das issues abertas desta semana.",
    });
    await drainOutbox(f.db, f.handlers);

    const kinds = runJudge.calls.map((c) => c.kind);
    const followThroughCalls = runJudge.calls.filter((c) => c.kind === "follow_through");
    expect(kinds.filter((k) => k === "tool_groups")).toHaveLength(1);
    expect(kinds.filter((k) => k === "auto_model")).toHaveLength(0);
    expect(followThroughCalls.length).toBeGreaterThanOrEqual(1);
    expect(followThroughCalls.every((c) => "ask_check" in c.questions)).toBe(true);
    expect(kinds.filter((k) => k === "ask_check")).toHaveLength(0);
  });
});

describe("5. Transcript base64 stripping (O(S²) elimination) & cold-resume hydration", () => {
  test("stripArtifactImageData eliminates >99% serialized bytes across a 12-step loop with a 2 MB PDF while preserving in-memory data and ephemeral screenshots", () => {
    const twoMbBase64 = "A".repeat(Math.ceil((2 * 1024 * 1024 * 4) / 3));
    const screenshotBase64 = "B".repeat(4096);
    const pdfImg: StoredToolImage = {
      mediaType: "application/pdf",
      data: twoMbBase64,
      name: "report.pdf",
      pages: 12,
      artifactId: "art-pdf-1",
      artifactVersion: 1,
    };
    const ephemeralImg: ToolImage = {
      mediaType: "image/png",
      data: screenshotBase64,
      name: "browser-shot.png",
    };

    const messages: ModelMessage[] = [
      { role: "user", content: "[ana]: Analise este PDF." },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "c0", name: "read_artifact", input: { id: "art-pdf-1" } }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolUseId: "c0",
            content: "Loaded report.pdf",
            images: [pdfImg as ToolImage, ephemeralImg],
          },
        ],
      },
    ];

    let beforeCumulativeBytes = 0;
    let afterCumulativeBytes = 0;
    for (let step = 1; step <= 12; step++) {
      messages.push({
        role: "assistant",
        content: [{ type: "tool_use", id: `c${step}`, name: "search_context", input: { query: `step ${step}` } }],
      });
      messages.push({
        role: "user",
        content: [{ type: "tool_result", toolUseId: `c${step}`, content: `step ${step} result` }],
      });
      const transcript = { messages, step };
      beforeCumulativeBytes += Buffer.byteLength(JSON.stringify(transcript));
      const compact = stripArtifactImageData(transcript);
      afterCumulativeBytes += Buffer.byteLength(JSON.stringify(compact));
    }

    // In-memory transcript was NEVER mutated.
    expect(pdfImg.data).toBe(twoMbBase64);
    // Ephemeral screenshot without artifactId stays inline; PDF base64 is stripped.
    const compactFinal = stripArtifactImageData({ messages });
    const storedImgs =
      (compactFinal.messages[2]?.content as { images?: StoredToolImage[] }[] | undefined)?.[0]?.images ?? [];
    expect(storedImgs[0] as unknown as Record<string, unknown>).toEqual({
      mediaType: "application/pdf",
      name: "report.pdf",
      pages: 12,
      artifactId: "art-pdf-1",
      artifactVersion: 1,
    });
    expect(storedImgs[0]?.data).toBeUndefined();
    expect(storedImgs[1]?.data).toBe(screenshotBase64);

    // 12-step cumulative write drops from ~33.6 MB to < 100 KB (>99.7% reduction).
    expect(beforeCumulativeBytes).toBeGreaterThan(30_000_000);
    expect(afterCumulativeBytes).toBeLessThan(100_000);
  });

  test("hydrateTranscriptImages re-hydrates stripped artifact images on cold resume and falls back cleanly if blob is missing", async () => {
    const rawData = Buffer.from("fake-png-bytes").toString("base64");
    const transcript = stripArtifactImageData({
      messages: [
        {
          role: "user" as const,
          content: [
            {
              type: "tool_result" as const,
              toolUseId: "c1",
              content: "Read design.png",
              images: [
                {
                  mediaType: "image/png" as const,
                  data: rawData,
                  name: "design.png",
                  artifactId: "art-1",
                  artifactVersion: 2,
                },
              ],
            },
            {
              type: "tool_result" as const,
              toolUseId: "c2",
              content: "Read deleted.png",
              images: [
                {
                  mediaType: "image/png" as const,
                  data: rawData,
                  name: "deleted.png",
                  artifactId: "art-missing",
                },
              ],
            },
          ],
        },
      ],
    });

    const loads: string[] = [];
    const hydrated = await hydrateTranscriptImages(transcript as never, async (id, version) => {
      loads.push(`${id}:${version ?? ""}`);
      if (id === "art-1") return [{ mediaType: "image/png", data: rawData, name: "design.png" }];
      return null;
    });

    expect(hydrated).toBe(true);
    expect(loads).toEqual(["art-1:2", "art-missing:"]);
    const blocks = transcript.messages[0]?.content as { content: string; images?: StoredToolImage[] }[];
    expect(blocks[0]?.images?.[0]?.data).toBe(rawData);
    expect(blocks[0]?.images?.[0]?.artifactId).toBe("art-1");
    expect(blocks[1]?.images).toBeUndefined();
    expect(blocks[1]?.content).toContain("could not be reloaded");
  });

  test("end-to-end read_artifact persists artifactId without inline base64 data while delivering bytes to the model", async () => {
    let artifactId = "";
    f = await setup({
      toolsOnDemand: true,
      contextTools: true,
      artifactTools: true,
      reply: (req) => {
        const last = JSON.stringify(req.messages.at(-1)?.content ?? "");
        if (last.includes("tool_result")) return { chunks: ["Vi a imagem pixel.png."] };
        return {
          chunks: [],
          toolUses: [{ name: "use_tool", input: { tool: "read_artifact", arguments: { artifact_id: artifactId } } }],
        };
      },
    });
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "drive:read" }]);
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
      "base64",
    );
    const artifact = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "pixel.png",
      name: "pixel.png",
      contentType: "image/png",
      channelId: f.general.id,
      bytes: pngBytes,
    });
    artifactId = artifact.id;

    const posted = await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, {
      body: `@dev Leia o arquivo ${artifact.id}`,
    });
    await drainOutbox(f.db, f.handlers);

    // Live model call #2 received the full base64 image in-memory.
    const secondCall = f.provider.calls[1]?.request;
    const liveToolResult = JSON.stringify(secondCall?.messages ?? []);
    expect(liveToolResult).toContain(pngBytes.toString("base64"));

    // Persisted agent_runs.transcript stripped inline base64 data and kept artifactId metadata.
    const [runRow] = await f.db
      .select({ transcript: schema.agentRuns.transcript })
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.triggerMessageId, posted.id));
    const storedJson = JSON.stringify(runRow?.transcript ?? {});
    expect(storedJson).toContain(artifact.id);
    expect(storedJson).not.toContain(pngBytes.toString("base64"));
  });
});
