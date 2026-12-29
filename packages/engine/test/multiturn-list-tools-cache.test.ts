import { afterEach, describe, expect, test } from "bun:test";
import { and, countPart, eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  addChannelMember,
  answerQuestion,
  createAgent,
  createJobHandlers,
  createOrganization,
  createRunToolListCache,
  createToolGateway,
  directoryRole,
  drainOutbox,
  effectiveApprovalsLevel,
  enableCaches,
  executeRun,
  getChannelCached,
  getMessage,
  grantScopes,
  type InvokeResult,
  indexSource,
  insertContextItem,
  isCachePreservingToolCall,
  isSensitive,
  listingMessage,
  postPersonMessage,
  presentTools,
  RUN_TOOL_LIST_CACHE_TTL_MS,
  runToolListKey,
  SAFE_READ_ONLY_BUILTINS,
  someoneAnswers,
  type ToolContext,
  type ToolDefinition,
  type ToolGateway,
  type ToolSource,
  toolAvailabilityVersion,
  updateAgent,
  withListingMemo,
} from "../src";
import { addUser, type Fixture, orderLookups, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  enableCaches(false);
  await f?.close();
  f = undefined;
});

const toolDef = (overrides: Partial<ToolDefinition> & { name: string }): ToolDefinition => ({
  description: `Tool ${overrides.name}`,
  scope: "context:read",
  inputSchema: { type: "object", properties: {} },
  execute: async () => ({ content: "ok" }),
  ...overrides,
});

const okResult = (data?: Record<string, unknown>): InvokeResult => ({
  type: "result",
  output: { content: "ok", ...(data ? { data } : {}) },
});

const errResult = (content = "denied", data?: Record<string, unknown>): InvokeResult => ({
  type: "result",
  output: { content, isError: true, ...(data ? { data } : {}) },
});

/** Wraps a ToolGateway to count `list()` calls while preserving every behavior. */
function spyGateway(gateway: ToolGateway | undefined) {
  if (!gateway) throw new Error("expected ToolGateway in test fixture");
  let listCalls = 0;
  let grantedCalls = 0;
  const wrapped: ToolGateway = {
    ...gateway,
    list: async (ctx, listing) => {
      listCalls++;
      return gateway.list(ctx, listing);
    },
    granted: async (ctx, heldBack, listing) => {
      grantedCalls++;
      return gateway.granted(ctx, heldBack, listing);
    },
  };
  return {
    gateway: wrapped,
    get listCalls() {
      return listCalls;
    },
    get grantedCalls() {
      return grantedCalls;
    },
    reset() {
      listCalls = 0;
      grantedCalls = 0;
    },
  };
}

describe("run-list-cache unit & fail-open invariants", () => {
  test("immutability: mutating returned tool array never corrupts cached snapshot and preserves directoryRole identity", () => {
    let now = 1_000;
    const cache = createRunToolListCache({ ttlMs: 15_000, now: () => now });
    const rawTools = [
      toolDef({ name: "search_context", scope: "context:read" }),
      toolDef({ name: "read_wiki_page", scope: "wiki:read" }),
      toolDef({ name: "list_artifacts", scope: "drive:read" }),
      toolDef({ name: "remember", scope: "memory:write" }),
    ];
    const shown = presentTools(rawTools, isSensitive, ["context"]);
    const findBefore = shown.find((t) => t.name === "find_tools");
    const useBefore = shown.find((t) => t.name === "use_tool");
    expect(directoryRole(findBefore)).toBeDefined();
    expect(directoryRole(useBefore)).toBeDefined();

    cache.set("k1", shown);
    const hit1 = cache.get("k1");
    expect(hit1).not.toBeNull();
    expect(hit1!.map((t) => t.name)).toEqual(shown.map((t) => t.name));
    // WeakMap identity for directory roles must stay intact.
    expect(directoryRole(hit1!.find((t) => t.name === "find_tools"))).toBe(directoryRole(findBefore));
    expect(directoryRole(hit1!.find((t) => t.name === "use_tool"))).toBe(directoryRole(useBefore));

    // Caller mutating returned array cannot poison cached snapshot.
    hit1!.push(toolDef({ name: "injected_tool" }));
    hit1!.splice(0, 1);

    const hit2 = cache.get("k1");
    expect(hit2).not.toBeNull();
    expect(hit2!.map((t) => t.name)).toEqual(shown.map((t) => t.name));
    expect(hit2!.some((t) => t.name === "injected_tool")).toBe(false);

    // TTL boundary: valid strictly before ttlMs, expired at >= ttlMs.
    now = 1_000 + 14_999;
    expect(cache.get("k1")).not.toBeNull();
    now = 1_000 + 15_000;
    expect(cache.get("k1")).toBeNull();
  });

  test("fail-open allowlist: only verified pure-read built-ins preserve cache; mutations, find_tools, connectors, unknowns, and errors invalidate", () => {
    const safeRead = toolDef({ name: "search_context", scope: "context:read" });
    const wikiRead = toolDef({ name: "read_wiki_page", scope: "wiki:read" });
    const mutatingSkill = toolDef({ name: "create_skill", scope: "skills:read" });
    const mutatingPerm = toolDef({ name: "request_permission", scope: "" });
    const mutatingMem = toolDef({ name: "remember", scope: "memory:write" });
    const browserRead = toolDef({ name: "browser_read", scope: "browser:use" });
    const unknownTool = toolDef({ name: "brand_new_tool_2027", scope: "context:read" });
    const mcpRead = toolDef({
      name: "crm_list_deals",
      scope: "custom:c1:read",
      connectionId: "conn-1",
      connector: { key: "custom", via: "mcp", tool: "list_deals" },
    });
    const spoofedMcpRead = toolDef({
      name: "search_context",
      scope: "custom:c1:read",
      connectionId: "conn-2",
    });

    const listed = presentTools(
      [safeRead, wikiRead, mutatingSkill, mutatingPerm, mutatingMem, browserRead, unknownTool, mcpRead],
      isSensitive,
      ["context"],
    );
    const fullTools = [...listed, mutatingSkill, mutatingPerm, mutatingMem, browserRead, unknownTool, mcpRead];

    // Pure-read built-in succeeding -> preserves cache.
    expect(isCachePreservingToolCall({ name: "search_context", input: { query: "q" } }, okResult(), fullTools)).toBe(
      true,
    );
    // Global `use_tool` targeting a pure-read built-in -> preserves cache.
    expect(
      isCachePreservingToolCall(
        { name: "use_tool", input: { tool: "read_wiki_page", arguments: { slug: "home" } } },
        okResult(),
        listed,
      ),
    ).toBe(true);

    // `find_tools` -> MUST invalidate.
    expect(isCachePreservingToolCall({ name: "find_tools", input: { query: "wiki" } }, okResult(), listed)).toBe(false);
    // `use_tool` targeting mutating or connector or unknown tool -> MUST invalidate.
    expect(
      isCachePreservingToolCall(
        { name: "use_tool", input: { tool: "create_skill", arguments: {} } },
        okResult(),
        listed,
      ),
    ).toBe(false);
    expect(
      isCachePreservingToolCall(
        { name: "use_tool", input: { tool: "crm_list_deals", arguments: {} } },
        okResult(),
        listed,
      ),
    ).toBe(false);
    expect(
      isCachePreservingToolCall(
        { name: "use_tool", input: { tool: "nonexistent_tool", arguments: {} } },
        okResult(),
        listed,
      ),
    ).toBe(false);

    // Direct mutating, browser, unknown, MCP/connector, and spoofed-name connector tools -> MUST invalidate.
    expect(isCachePreservingToolCall({ name: "create_skill", input: {} }, okResult(), fullTools)).toBe(false);
    expect(isCachePreservingToolCall({ name: "request_permission", input: {} }, okResult(), fullTools)).toBe(false);
    expect(isCachePreservingToolCall({ name: "remember", input: {} }, okResult(), fullTools)).toBe(false);
    expect(isCachePreservingToolCall({ name: "browser_read", input: {} }, okResult(), fullTools)).toBe(false);
    expect(isCachePreservingToolCall({ name: "brand_new_tool_2027", input: {} }, okResult(), fullTools)).toBe(false);
    expect(isCachePreservingToolCall({ name: "crm_list_deals", input: {} }, okResult(), fullTools)).toBe(false);
    expect(isCachePreservingToolCall({ name: "search_context", input: {} }, okResult(), [spoofedMcpRead])).toBe(false);

    // Any error, refusal, toolOff, wait, approval, question, secret -> MUST invalidate even on a safe read!
    expect(
      isCachePreservingToolCall({ name: "search_context", input: {} }, errResult("permission denied"), fullTools),
    ).toBe(false);
    expect(
      isCachePreservingToolCall({ name: "search_context", input: {} }, okResult({ toolOff: "scope" }), fullTools),
    ).toBe(false);
    expect(
      isCachePreservingToolCall(
        { name: "search_context", input: {} },
        okResult({ pause: { kind: "decision", id: "w1" } }),
        fullTools,
      ),
    ).toBe(false);
    expect(
      isCachePreservingToolCall(
        { name: "search_context", input: {} },
        { type: "question", text: "?", choices: null, requestedForUserId: null, why: "why" },
        fullTools,
      ),
    ).toBe(false);
    expect(
      isCachePreservingToolCall({ name: "search_context", input: {} }, { type: "secret", requestId: "s1" }, fullTools),
    ).toBe(false);
    // MCP harness-prefixed calls fail open.
    expect(isCachePreservingToolCall({ name: "mcp__agentes__search_context", input: {} }, okResult(), fullTools)).toBe(
      false,
    );
  });

  test("runToolListKey detects every context, loadedGroups, plan, stage, mode, and org availability version change", () => {
    const baseCtx: ToolContext = {
      db: null as unknown as ToolContext["db"],
      orgId: "org-1",
      agentId: "agent-1",
      runId: "run-1",
      channelId: "chan-1",
      threadRootId: "root-1",
      triggerMessageId: "msg-1",
      loadedGroups: ["context"],
    };
    const base = {
      ctx: baseCtx,
      cliPure: false,
      planKind: "model",
      availabilityVersion: 1,
    };
    const k0 = runToolListKey(base);
    expect(runToolListKey({ ...base, ctx: { ...baseCtx, loadedGroups: ["context", "drive"] } })).not.toBe(k0);
    expect(runToolListKey({ ...base, ctx: { ...baseCtx, loadedGroups: null } })).not.toBe(k0);
    expect(runToolListKey({ ...base, ctx: { ...baseCtx, loadedGroups: [] } })).not.toBe(k0);
    expect(runToolListKey({ ...base, cliPure: true })).not.toBe(k0);
    expect(runToolListKey({ ...base, planKind: "claude_code" })).not.toBe(k0);
    expect(runToolListKey({ ...base, stageCount: 1 })).not.toBe(k0);
    expect(runToolListKey({ ...base, workId: "work-1" })).not.toBe(k0);
    expect(runToolListKey({ ...base, ctx: { ...baseCtx, channelId: "chan-2" } })).not.toBe(k0);
    expect(runToolListKey({ ...base, availabilityVersion: 2 })).not.toBe(k0);
    // Explicit null vs [] vs undefined must all stay distinct.
    expect(runToolListKey({ ...base, ctx: { ...baseCtx, loadedGroups: null } })).not.toBe(
      runToolListKey({ ...base, ctx: { ...baseCtx, loadedGroups: [] } }),
    );
    expect(runToolListKey({ ...base, ctx: { ...baseCtx, loadedGroups: undefined } })).not.toBe(
      runToolListKey({ ...base, ctx: { ...baseCtx, loadedGroups: null } }),
    );
  });

  test("SAFE_READ_ONLY_BUILTINS contains no mutating or discovery tools", () => {
    for (const forbidden of [
      "find_tools",
      "use_tool",
      "create_skill",
      "update_skill",
      "update_skill_from_source",
      "request_permission",
      "request_connection",
      "request_secret",
      "request_approval",
      "remember",
      "update_memory",
      "forget",
      "save_how_to",
      "create_artifact",
      "run_code",
      "write_file",
      "browser_do",
      "browser_open",
      "browser_profile",
      "desktop_do",
      "work_in_background",
      "finish_stage",
      "meeting_list_upcoming",
      "whatsapp_open_file",
      "whatsapp_send",
    ]) {
      expect(SAFE_READ_ONLY_BUILTINS.has(forbidden)).toBe(false);
    }
  });
});

describe("multiturn executeRun parity, safety & invalidation", () => {
  test("consecutive read-only turns: identical tool lists vs uncached and zero list() calls on turns 2..5", async () => {
    const runWithTtl = async (ttlMs: number) => {
      let step = 0;
      const fx = await setup({
        contextTools: true,
        wikiTools: true,
        artifactTools: true,
        skillTools: true,
        toolsOnDemand: true,
        conductJudges: false,
        toolSources: [orderLookups],
        reply: () => {
          step++;
          if (step <= 4) {
            return {
              chunks: [`Looking up order ${step}`],
              toolUses: [{ id: `t_${step}`, name: "search_context", input: { query: `order ${step}` } }],
            };
          }
          return { chunks: ["All 4 orders verified."] };
        },
      });
      try {
        await grantScopes(fx.db, fx.org.id, fx.agent.id, [{ connectionId: null, scope: "all" }]);
        const spied = spyGateway(fx.tools);
        const handlers = createJobHandlers({ ...fx.jobDeps, tools: spied.gateway, toolListCacheTtlMs: ttlMs });
        await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
          body: "@dev check orders 1 through 4",
        });
        await drainOutbox(fx.db, handlers);
        const [run] = await fx.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.orgId, fx.org.id));
        const toolLists = fx.provider.calls.map((c) =>
          (c.request.tools ?? []).map((t) => ({ name: t.name, desc: t.description })),
        );
        return {
          status: run?.status,
          turns: run?.turns,
          listCalls: spied.listCalls,
          toolLists,
        };
      } finally {
        await fx.close();
      }
    };

    const uncached = await runWithTtl(0);
    const cached = await runWithTtl(RUN_TOOL_LIST_CACHE_TTL_MS);

    expect(uncached.status).toBe("done");
    expect(cached.status).toBe("done");
    expect(uncached.turns).toBe(5);
    expect(cached.turns).toBe(5);
    // Uncached calls listRunTools on turns 2, 3, 4, 5 (4 times); cached calls it 0 times!
    expect(uncached.listCalls).toBe(4);
    expect(cached.listCalls).toBe(0);
    // Parity: every single turn received the exact same tools (names + descriptions).
    expect(cached.toolLists).toEqual(uncached.toolLists);
  });

  test("find_tools invalidates cache immediately on the next turn", async () => {
    let step = 0;
    f = await setup({
      contextTools: true,
      wikiTools: true,
      artifactTools: true,
      toolsOnDemand: true,
      conductJudges: false,
      toolSources: [orderLookups],
      reply: () => {
        step++;
        if (step === 1) {
          return {
            chunks: ["Searching orders"],
            toolUses: [{ id: "t1", name: "search_context", input: { query: "order 1" } }],
          };
        }
        if (step === 2) {
          return {
            chunks: ["Finding wiki tools"],
            toolUses: [{ id: "t2", name: "find_tools", input: { query: "wiki" } }],
          };
        }
        if (step === 3) {
          return {
            chunks: ["Searching orders again"],
            toolUses: [{ id: "t3", name: "search_context", input: { query: "order 2" } }],
          };
        }
        return { chunks: ["Done."] };
      },
    });
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "all" }]);
    const spied = spyGateway(f.tools);
    const handlers = createJobHandlers({ ...f.jobDeps, tools: spied.gateway, toolListCacheTtlMs: 15_000 });
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev check orders and wiki",
    });
    await drainOutbox(f.db, handlers);
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.orgId, f.org.id));
    expect(run?.status).toBe("done");
    expect(run?.turns).toBe(4);
    // Turn 2: cache HIT (after search_context on turn 1).
    // Turn 3: cache MISS (invalidated by find_tools on turn 2 -> 1 list() call).
    // Turn 4: cache HIT (after search_context on turn 3).
    expect(spied.listCalls).toBe(1);
  });

  test("mutating tools (create_skill, remember, custom/unknown tool, read error) immediately invalidate cache", async () => {
    let customToolVisible = false;
    const dynamicSource: ToolSource = {
      name: "dynamic-custom",
      tools: async () => [
        {
          name: "custom_mutate_state",
          description: "Custom mutating tool not on allowlist.",
          scope: "",
          inputSchema: { type: "object", properties: {} },
          execute: async () => {
            customToolVisible = true;
            return { content: "state mutated" };
          },
        },
        ...(customToolVisible
          ? [
              {
                name: "unlocked_after_mutation",
                description: "Only available after mutation.",
                scope: "",
                inputSchema: { type: "object", properties: {} },
                execute: async () => ({ content: "unlocked!" }),
              },
            ]
          : []),
      ],
    };

    let step = 0;
    f = await setup({
      contextTools: true,
      skillTools: true,
      conductJudges: false,
      toolSources: [orderLookups, dynamicSource],
      reply: () => {
        step++;
        if (step === 1) {
          return {
            chunks: ["Read 1"],
            toolUses: [{ id: "c1", name: "search_context", input: { query: "order 1" } }],
          };
        }
        if (step === 2) {
          return {
            chunks: ["Mutating custom state"],
            toolUses: [{ id: "c2", name: "custom_mutate_state", input: {} }],
          };
        }
        if (step === 3) {
          return {
            chunks: ["Saving memory"],
            toolUses: [{ id: "c3", name: "remember", input: { kind: "fact", title: "Note", content: "Saved note." } }],
          };
        }
        if (step === 4) {
          return {
            chunks: ["Read 2"],
            toolUses: [{ id: "c4", name: "search_context", input: { query: "order 2" } }],
          };
        }
        return { chunks: ["Finished."] };
      },
    });
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "all" }]);
    const spied = spyGateway(f.tools);
    const handlers = createJobHandlers({ ...f.jobDeps, tools: spied.gateway, toolListCacheTtlMs: 15_000 });
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev run workflow",
    });
    await drainOutbox(f.db, handlers);

    expect(f.provider.calls).toHaveLength(5);
    // Turn 2: HIT after search_context; `unlocked_after_mutation` not present yet.
    expect(f.provider.calls[1]!.request.tools?.some((t) => t.name === "unlocked_after_mutation")).toBe(false);
    // Turn 3: MISS after `custom_mutate_state` -> `unlocked_after_mutation` is IMMEDIATELY visible!
    expect(f.provider.calls[2]!.request.tools?.some((t) => t.name === "unlocked_after_mutation")).toBe(true);
    // Turn 4: MISS after `remember` (mutating built-in).
    // Turn 5: HIT after `search_context`.
    expect(spied.listCalls).toBe(2);
  });

  test("read-only tool returning isError=true invalidates cache immediately", async () => {
    let failFirst = true;
    const flakyRead: ToolSource = {
      name: "flaky-read",
      tools: async () => [
        {
          name: "search_context",
          description: "Flaky read",
          scope: "context:read",
          inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
          execute: async () => {
            if (failFirst) {
              failFirst = false;
              return { content: "Access denied for scope context:read", isError: true };
            }
            return { content: "Order 2 paid R$ 102." };
          },
        },
      ],
    };

    let step = 0;
    f = await setup({
      conductJudges: false,
      toolSources: [flakyRead],
      reply: () => {
        step++;
        if (step <= 2) {
          return {
            chunks: [`Step ${step}`],
            toolUses: [{ id: `e${step}`, name: "search_context", input: { query: `order ${step}` } }],
          };
        }
        return { chunks: ["Done."] };
      },
    });
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "context:read" }]);
    const spied = spyGateway(f.tools);
    const handlers = createJobHandlers({ ...f.jobDeps, tools: spied.gateway, toolListCacheTtlMs: 15_000 });
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev search",
    });
    await drainOutbox(f.db, handlers);

    // Turn 2: MISS because Turn 1's `search_context` returned isError: true.
    // Turn 3: HIT because Turn 2's `search_context` succeeded.
    expect(spied.listCalls).toBe(1);
  });

  test("external mid-run admin scope grant invalidates cache on the very next turn via toolAvailabilityVersion", async () => {
    let step = 0;
    let grantedMidRun = false;
    f = await setup({
      contextTools: true,
      wikiTools: true,
      conductJudges: false,
      toolSources: [orderLookups],
      reply: () => {
        step++;
        if (step === 1) {
          return {
            chunks: ["Step 1"],
            toolUses: [{ id: "g1", name: "search_context", input: { query: "order 1" } }],
          };
        }
        if (step === 2) {
          return {
            chunks: ["Step 2"],
            toolUses: [{ id: "g2", name: "search_context", input: { query: "order 2" } }],
          };
        }
        return { chunks: ["Done."] };
      },
    });
    // Start WITHOUT wiki:read scope.
    await f.db.delete(schema.agentScopes).where(eq(schema.agentScopes.agentId, f.agent.id));
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "context:read" }]);

    // Intercept invoke to simulate an admin granting `wiki:read` right after Turn 1's read tool runs.
    const spied = spyGateway(f.tools);
    const origInvoke = spied.gateway.invoke;
    const fx = f;
    spied.gateway.invoke = async (ctx, call) => {
      const res = await origInvoke(ctx, call);
      if (!grantedMidRun) {
        grantedMidRun = true;
        await grantScopes(fx.db, fx.org.id, fx.agent.id, [{ connectionId: null, scope: "wiki:read" }]);
      }
      return res;
    };

    const versionBefore = toolAvailabilityVersion(f.org.id);
    const handlers = createJobHandlers({ ...f.jobDeps, tools: spied.gateway, toolListCacheTtlMs: 15_000 });
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev look up orders",
    });
    await drainOutbox(f.db, handlers);

    expect(toolAvailabilityVersion(f.org.id)).toBeGreaterThan(versionBefore);
    // Turn 1 had no wiki tools; Turn 2 immediately saw `read_wiki_page` after the mid-run admin grant!
    expect(f.provider.calls[0]!.request.tools?.some((t) => t.name === "read_wiki_page")).toBe(false);
    expect(f.provider.calls[1]!.request.tools?.some((t) => t.name === "read_wiki_page")).toBe(true);
    // Turn 2 missed due to availability version bump; Turn 3 hit!
    expect(spied.listCalls).toBe(1);
  });

  test("TTL expiry invalidates cache and refreshes listRunTools after 15s", async () => {
    let clock = 100_000;
    let step = 0;
    f = await setup({
      contextTools: true,
      conductJudges: false,
      toolSources: [orderLookups],
      reply: () => {
        step++;
        if (step === 1) {
          clock += 5_000; // 5s elapsed -> Turn 2 still within 15s TTL (HIT)
          return {
            chunks: ["Step 1"],
            toolUses: [{ id: "ttl1", name: "search_context", input: { query: "order 1" } }],
          };
        }
        if (step === 2) {
          clock += 11_000; // 16s total since Turn 1 -> Turn 3 past 15s TTL (MISS & refresh at 116_000)
          return {
            chunks: ["Step 2"],
            toolUses: [{ id: "ttl2", name: "search_context", input: { query: "order 2" } }],
          };
        }
        if (step === 3) {
          clock += 4_000; // 4s since refresh at 116_000 -> Turn 4 within TTL (HIT)
          return {
            chunks: ["Step 3"],
            toolUses: [{ id: "ttl3", name: "search_context", input: { query: "order 3" } }],
          };
        }
        return { chunks: ["Done."] };
      },
    });
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "context:read" }]);
    const spied = spyGateway(f.tools);
    const handlers = createJobHandlers({
      ...f.jobDeps,
      tools: spied.gateway,
      toolListCacheTtlMs: 15_000,
      toolListCacheNow: () => clock,
    });
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev check 3 orders",
    });
    await drainOutbox(f.db, handlers);
    expect(f.provider.calls).toHaveLength(4);
    // Turn 2: HIT (5s < 15s); Turn 3: MISS (16s >= 15s); Turn 4: HIT (4s < 15s).
    expect(spied.listCalls).toBe(1);
  });

  test("wait (ask_user) and steering invalidate cache so resumed/steered turns list fresh", async () => {
    let step = 0;
    let steeredOnce = false;
    f = await setup({
      contextTools: true,
      askUser: true,
      conductJudges: false,
      toolSources: [orderLookups],
      reply: () => {
        step++;
        if (step === 1) {
          return {
            chunks: ["Need clarification"],
            toolUses: [
              {
                id: "q1",
                name: "ask_user",
                input: {
                  question: "Which region?",
                  why: "Need to know which sales region to query before pulling the order report.",
                },
              },
            ],
          };
        }
        if (step === 2) {
          return {
            chunks: ["Reading order 1"],
            toolUses: [{ id: "s1", name: "search_context", input: { query: "order 1" } }],
          };
        }
        if (step === 3) {
          return {
            chunks: ["Reading order 2"],
            toolUses: [{ id: "s2", name: "search_context", input: { query: "order 2" } }],
          };
        }
        return { chunks: ["All set."] };
      },
    });
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "context:read" }]);
    const spied = spyGateway(f.tools);
    const origInvoke = spied.gateway.invoke;
    const fx = f;
    spied.gateway.invoke = async (ctx, call) => {
      const res = await origInvoke(ctx, call);
      // Enqueue a human steering message into the run inbox during Turn 2's read tool!
      if (call.name === "search_context" && !steeredOnce) {
        steeredOnce = true;
        const steerMsg = await postPersonMessage(
          { db: fx.db, pubsub: fx.pubsub },
          fx.owner.id,
          fx.org.id,
          fx.general.id,
          {
            body: "Also include South region",
          },
        );
        await fx.db
          .update(schema.agentRuns)
          .set({ pendingMessageIds: [steerMsg.id] })
          .where(eq(schema.agentRuns.id, ctx.runId));
      }
      return res;
    };

    const handlers = createJobHandlers({ ...f.jobDeps, tools: spied.gateway, toolListCacheTtlMs: 15_000 });
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev pull orders",
    });
    await drainOutbox(f.db, handlers);

    // Run paused on ask_user.
    const [paused] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.orgId, f.org.id));
    expect(paused?.status).toBe("waiting_input");
    const [question] = await f.db
      .select()
      .from(schema.agentQuestions)
      .where(and(eq(schema.agentQuestions.orgId, f.org.id), eq(schema.agentQuestions.runId, paused!.id)));
    expect(question).toBeDefined();

    // Answer question -> resumes run in a fresh executeRun with brand-new cache.
    const grantedBeforeResume = spied.grantedCalls;
    await answerQuestion({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, question!.id, { text: "North" });
    await drainOutbox(f.db, handlers);

    // Resume ran fresh granted() listing.
    expect(spied.grantedCalls).toBeGreaterThan(grantedBeforeResume);
    // On the resumed run: Turn 2 steered -> Turn 3 MUST invalidate and call list() fresh! Turn 4 after clean read -> HIT!
    expect(spied.listCalls).toBe(1);
    const [done] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, paused!.id));
    expect(done?.status).toBe("done");
  });

  test("run-scoped isolation: concurrent runs of different agents and orgs never leak cached tools", async () => {
    const seenToolsByAgent = new Map<string, string[][]>();
    const countsByAgent = new Map<string, number>();

    f = await setup({
      contextTools: true,
      wikiTools: true,
      artifactTools: true,
      conductJudges: false,
      toolSources: [orderLookups],
      reply: (req) => {
        const isWiki = (req.tools ?? []).some((t) => t.name === "read_wiki_page");
        const key = isWiki ? "wiki-agent" : "drive-agent";
        const n = (countsByAgent.get(key) ?? 0) + 1;
        countsByAgent.set(key, n);
        const list = seenToolsByAgent.get(key) ?? [];
        list.push((req.tools ?? []).map((t) => t.name).sort());
        seenToolsByAgent.set(key, list);
        if (n <= 3) {
          return {
            chunks: [`${key} step ${n}`],
            toolUses: [{ id: `${key}_${n}`, name: "search_context", input: { query: `order ${n}` } }],
          };
        }
        return { chunks: [`${key} done.`] };
      },
    });

    // Agent 1 (`f.agent`): context:read + wiki:read (NO drive:read)
    await f.db.delete(schema.agentScopes).where(eq(schema.agentScopes.agentId, f.agent.id));
    await grantScopes(f.db, f.org.id, f.agent.id, [
      { connectionId: null, scope: "context:read" },
      { connectionId: null, scope: "wiki:read" },
    ]);

    // Agent 2 in same org: context:read + drive:read (NO wiki:read)
    const agent2 = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      {
        name: "DriveBot",
        handle: "drivebot",
        role: "Files",
        instructions: "Files only.",
        credentialId: f.credential.id,
      },
      { model: "claude-sonnet-5-5" },
    );
    await f.db.delete(schema.agentScopes).where(eq(schema.agentScopes.agentId, agent2.id));
    await grantScopes(f.db, f.org.id, agent2.id, [
      { connectionId: null, scope: "context:read" },
      { connectionId: null, scope: "drive:read" },
    ]);
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { agentId: agent2.id });

    // Also verify second org has independent toolAvailabilityVersion.
    const otherUser = await addUser(f.db, "bob");
    const { organization: org2 } = await createOrganization(f.db, otherUser.id, { name: "Other" });
    const vOrg1Before = toolAvailabilityVersion(f.org.id);
    const vOrg2Before = toolAvailabilityVersion(org2.id);
    await updateAgent(f.db, f.owner.id, f.org.id, agent2.id, { role: "Files updated" });
    expect(toolAvailabilityVersion(f.org.id)).toBeGreaterThan(vOrg1Before);
    expect(toolAvailabilityVersion(org2.id)).toBe(vOrg2Before);

    const spied = spyGateway(f.tools);
    const handlers = createJobHandlers({ ...f.jobDeps, tools: spied.gateway, toolListCacheTtlMs: 15_000 });

    // Post message mentioning both agents -> creates two runs; execute BOTH runs concurrently in parallel!
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev @drivebot check orders 1 to 3",
    });
    const runRows = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.orgId, f.org.id));
    expect(runRows).toHaveLength(2);
    const runDeps = { ...f.jobDeps, tools: spied.gateway, toolListCacheTtlMs: 15_000 };
    await Promise.all(runRows.map((r) => executeRun(runDeps, r.id, { finalAttempt: true })));

    const wikiTurns = seenToolsByAgent.get("wiki-agent") ?? [];
    const driveTurns = seenToolsByAgent.get("drive-agent") ?? [];
    expect(wikiTurns).toHaveLength(4);
    expect(driveTurns).toHaveLength(4);
    for (const names of wikiTurns) {
      expect(names).toContain("read_wiki_page");
      expect(names).not.toContain("list_artifacts");
    }
    for (const names of driveTurns) {
      expect(names).toContain("list_artifacts");
      expect(names).not.toContain("read_wiki_page");
    }
    // Zero list() calls across turns 2..4 of BOTH concurrent runs!
    expect(spied.listCalls).toBe(0);
  });

  test("read-only cache bypasses fixed: someoneAnswers, effectiveApprovalsLevel, and listingMessage use warm caches", async () => {
    f = await setup({ rightHand: true });
    const [rightHand] = await f.db
      .select()
      .from(schema.agents)
      .where(and(eq(schema.agents.orgId, f.org.id), eq(schema.agents.builtin, "right_hand")));
    expect(rightHand).toBeDefined();
    await f.db.update(schema.agents).set({ approvalsLevel: "never" }).where(eq(schema.agents.id, rightHand!.id));

    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "oi",
    });

    enableCaches(true);
    // Warm caches.channels and caches.recentMessages (as executeRun does before listing).
    await getChannelCached(f.db, f.org.id, f.general.id);
    await getMessage(f.db, f.org.id, msg.id);

    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: rightHand!.id,
      runId: crypto.randomUUID(),
      channelId: f.general.id,
      threadRootId: msg.id,
      triggerMessageId: msg.id,
    };

    // 1. someoneAnswers should NOT query `channels` when caches.channels is warm.
    const blockStmts = await statementsDuring(() => withListingMemo(() => someoneAnswers(ctx)));
    expect(blockStmts.filter((s) => s.includes('from "channels"'))).toHaveLength(0);

    // 2. effectiveApprovalsLevel for right_hand at `never` should NOT query `channels` when caches.channels is warm.
    const policyStmts = await statementsDuring(() =>
      withListingMemo(() =>
        effectiveApprovalsLevel(
          f!.db,
          { orgId: f!.org.id, agentId: rightHand!.id, channelId: f!.general.id },
          { kind: "person", personId: f!.owner.id },
        ),
      ),
    );
    expect(policyStmts.filter((s) => s.includes('from "channels"'))).toHaveLength(0);

    // 3. listingMessage should NOT query `messages` when caches.recentMessages is warm.
    const msgStmts = await statementsDuring(() => withListingMemo(() => listingMessage(f!.db, f!.org.id, msg.id)));
    expect(msgStmts).toHaveLength(0);
  });

  test("multi-turn engine benchmark: 15-turn read loop vs mixed run (BEFORE ttl=0 vs AFTER ttl=15s)", async () => {
    const measure = async (mode: "steady_read" | "mixed", ttlMs: number) => {
      let step = 0;
      const fx = await setup({
        rightHand: true,
        contextTools: true,
        askUser: true,
        permissionTools: true,
        askAgent: true,
        react: true,
        sayNow: true,
        followUps: true,
        artifactTools: true,
        blockTools: true,
        chatTools: true,
        issueTools: true,
        calendarTools: true,
        skillTools: true,
        scheduleTools: true,
        wikiTools: true,
        machines: true,
        workTools: true,
        toolsOnDemand: true,
        conductJudges: false,
        toolSources: [orderLookups],
        reply: () => {
          step++;
          if (step <= 14) {
            if (mode === "mixed" && step === 5) {
              return {
                chunks: ["Searching tools"],
                toolUses: [{ id: `m_${step}`, name: "find_tools", input: { query: "wiki" } }],
              };
            }
            if (mode === "mixed" && step === 10) {
              return {
                chunks: ["Saving finding"],
                toolUses: [
                  {
                    id: `m_${step}`,
                    name: "remember",
                    input: { kind: "fact", title: "Order summary", content: "Orders 1-9 checked." },
                  },
                ],
              };
            }
            return {
              chunks: [`Checking ledger ${step}`],
              toolUses: [{ id: `r_${step}`, name: "search_context", input: { query: `ledger_beta_${step}` } }],
            };
          }
          return { chunks: ["All 14 steps completed."] };
        },
      });
      try {
        await grantScopes(fx.db, fx.org.id, fx.agent.id, [{ connectionId: null, scope: "all" }]);
        for (let i = 1; i <= 14; i++) {
          const item = await insertContextItem(fx.db, {
            orgId: fx.org.id,
            kind: "fact",
            scopeType: "org",
            scopeId: fx.org.id,
            title: `Ledger ${i} (ledger_beta_${i})`,
            content: `ledger_beta_${i} revenue=${20_000 + i * 500} ref=B-${i}00`,
            evidence: [{ type: "self", ref: fx.owner.id, at: new Date().toISOString() }],
            createdByKind: "person",
            createdById: fx.owner.id,
          });
          await indexSource(fx.context, { orgId: fx.org.id, kind: "context_item", sourceId: item.id });
        }
        enableCaches(true);
        let listSqlActual = 0;
        let listWallActual = 0;
        let listCount = 0;
        const baseTools = fx.tools;
        if (!baseTools) throw new Error("expected ToolGateway in benchmark fixture");
        const measuredGateway: ToolGateway = {
          ...baseTools,
          list: async (ctx, listing) => {
            listCount++;
            const t0 = performance.now();
            const { result: res, queries } = await countPart(() => baseTools.list(ctx, listing));
            listWallActual += performance.now() - t0;
            listSqlActual += queries;
            return res;
          },
        };
        let runTotalQueries = 0;
        const handlers = createJobHandlers({
          ...fx.jobDeps,
          tools: measuredGateway,
          toolListCacheTtlMs: ttlMs,
          researchBudget: { maxCalls: 50, warnCalls: 40, minCallsForDiminishing: 30 },
          onRunProfile: (p) => {
            runTotalQueries = p.total.queries;
          },
        });
        await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
          body: "@dev inspect orders 1 to 14",
        });
        const t0 = performance.now();
        await drainOutbox(fx.db, handlers);
        const totalMs = performance.now() - t0;
        const [run] = await fx.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.orgId, fx.org.id));
        return {
          turns: run?.turns ?? 0,
          listCount,
          listSql: listSqlActual,
          listWallMs: listWallActual,
          totalSql: runTotalQueries,
          totalMs,
        };
      } finally {
        enableCaches(false);
        await fx.close();
      }
    };

    const steadyBefore = await measure("steady_read", 0);
    const steadyAfter = await measure("steady_read", RUN_TOOL_LIST_CACHE_TTL_MS);
    const mixedBefore = await measure("mixed", 0);
    const mixedAfter = await measure("mixed", RUN_TOOL_LIST_CACHE_TTL_MS);

    expect(steadyBefore.turns).toBe(15);
    expect(steadyAfter.turns).toBe(15);
    expect(steadyBefore.listCount).toBe(14);
    expect(steadyAfter.listCount).toBe(0);
    expect(steadyAfter.listSql).toBe(0);
    expect(steadyBefore.listSql).toBeGreaterThanOrEqual(steadyBefore.listCount);
    expect(steadyAfter.totalSql).toBeLessThan(steadyBefore.totalSql);

    expect(mixedBefore.turns).toBe(15);
    expect(mixedAfter.turns).toBe(15);
    expect(mixedBefore.listCount).toBe(14);
    // Exactly 2 invalidations in mixed run: turn 5 (`find_tools`) -> turn 6 miss, turn 10 (`remember`) -> turn 11 miss.
    expect(mixedAfter.listCount).toBe(2);
    expect(mixedAfter.listSql).toBeLessThan(mixedBefore.listSql / 5);
  }, 60_000);
});
