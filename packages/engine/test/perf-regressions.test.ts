import { afterEach, describe, expect, test } from "bun:test";
import { createMemoryRateLimiter } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import type { ModelMessage, ToolSpec } from "@dougbot/providers";
import { z } from "zod";
import {
  buildAppsMcpServer,
  createArtifact,
  createHandOffToolSource,
  createHistoryToolSource,
  createReminder,
  createRoutine,
  createScheduleToolSource,
  executeRun,
  keepMcpFiles,
  lastFiringSteps,
  loadCapturedWorkSteps,
  postPersonMessage,
  readConversationHistory,
  resolveConversationScope,
  setUsageCaps,
} from "../src";
import { listed } from "../src/apps/tools";
import { createClaudeCodeBrain } from "../src/brains/claude-code";
import { CodexBrain } from "../src/brains/codex";
import { ModelBrain } from "../src/brains/model";
import { tolerantMcpFetch } from "../src/connectors/mcp";
import { takesFileUrl } from "../src/connectors/mcp-files";
import { recallRank } from "../src/context/second-brain";
import { catalogEntryOf, type DataCatalog } from "../src/data-catalog";
import { pgSafeJson } from "../src/format";
import { holdAsk } from "../src/hand-off";
import { formatRunWorkSteps } from "../src/history/work-steps";
import { prefixHashes } from "../src/prompt-prefix";
import { presentTools, rankTools } from "../src/tools/directory";
import { validateJson } from "../src/tools/json-schema";
import type { ToolDefinition } from "../src/tools/types";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  if (f) {
    await f.close();
    f = undefined;
  }
});

describe("Item 1: MCP memoization, directory LRU, tolerantMcpFetch, parallel keepMcpFiles", () => {
  test("takesFileUrl WeakMap parity and directory rankTools LRU isolation", () => {
    const fileSchema = {
      type: "object",
      properties: { attachment_url: { type: "string", description: "Public URL of the file to upload" } },
    };
    const plainSchema = {
      type: "object",
      properties: { query: { type: "string", description: "Search string" } },
    };
    expect(takesFileUrl(fileSchema)).toBe(true);
    expect(takesFileUrl(fileSchema)).toBe(true);
    expect(takesFileUrl(plainSchema)).toBe(false);
    expect(takesFileUrl(plainSchema)).toBe(false);

    const makeTool = (name: string, description: string): ToolDefinition => ({
      name,
      description,
      inputSchema: { type: "object", properties: { id: { type: "string" } } },
      scope: "custom:c1:read",
      connectionId: "c1",
      connectorLabel: "CRM",
      toolPrefix: "crm",
      execute: async () => ({ content: "ok" }),
    });
    const t1 = makeTool("crm_list_invoices", "List customer invoices");
    const t2 = makeTool("crm_create_ticket", "Create support ticket");
    const all = [t1, t2];

    const first = rankTools(all, "crm", "invoices");
    const second = rankTools(all, "crm", "invoices");
    expect(first.map((t) => t.name)).toEqual(second.map((t) => t.name));
    expect(first[0]?.name).toBe("crm_list_invoices");

    // Subset omitting t1 must never leak t1 from cache.
    const subset = [t2];
    expect(rankTools(subset, "crm", "invoices").map((t) => t.name)).not.toContain("crm_list_invoices");

    // In-place description mutation invalidates cached document/index.
    t2.description = "Manage customer invoices and billing";
    const afterMut = rankTools([t2], "crm", "invoices");
    expect(afterMut[0]?.name).toBe("crm_create_ticket");

    expect(presentTools(all).length).toBeGreaterThan(0);
  });

  test("tolerantMcpFetch passes clean SSE untouched and synthesizes ConnectionClosed when unanswered", async () => {
    const cleanPayload = '{"jsonrpc":"2.0","id":7,"result":{"ok":true,"raw":1.00}}';
    const cleanSse = `event: message\ndata: ${cleanPayload}\n\n`;
    const fetcher = tolerantMcpFetch(
      async () =>
        new Response(cleanSse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const res = await fetcher("https://mcp.test", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" }),
    });
    const text = await res.text();
    // Exact numeric formatting `1.00` proves no JSON.stringify round-trip on clean lines.
    expect(text).toContain(cleanPayload);

    const unansweredFetcher = tolerantMcpFetch(
      async () =>
        new Response('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const res2 = await unansweredFetcher("https://mcp.test", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call" }),
    });
    const text2 = await res2.text();
    expect(text2).toContain('"id":9');
    expect(text2).toContain("-32000");
  });

  test("keepMcpFiles persists sibling files concurrently while preserving order", async () => {
    f = await setup();
    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: `@${f.agent.handle} files`,
    });
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    const ctx = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: run!.id,
      channelId: f.general.id,
      triggerMessageId: msg.id,
      threadRootId: msg.id,
      loadedGroups: null,
    };
    const files = Array.from({ length: 6 }, (_, i) => ({
      name: `file_${i}.png`,
      contentType: "image/png",
      base64: Buffer.from(`png-payload-${i}-${"x".repeat(120)}`).toString("base64"),
    }));
    const saved = await keepMcpFiles(f.artifactDeps, ctx, { content: "ok", isError: false, files }, "Srv");
    expect(typeof saved).toBe("string");
    const rows = await f.db
      .select({ title: schema.artifacts.title })
      .from(schema.artifacts)
      .where(eq(schema.artifacts.orgId, f.org.id));
    expect(rows.length).toBe(6);
    const lines = saved.split("\n").slice(1);
    expect(lines.length).toBe(6);
    for (let i = 0; i < 6; i++) {
      expect(lines[i]).toContain(`file_${i}.png`);
    }
  });
});

describe("Item 2: pgSafeJson fast path, validateJson enum, DataCatalog Map", () => {
  test("pgSafeJson returns same reference when clean and sanitizes dirty values", () => {
    const clean = { a: 1, b: "ok", c: [true, null, { d: "fine" }] };
    expect(pgSafeJson(clean)).toBe(clean);

    const dirty = { nul: "a\u0000b", surr: "x\ud800y", undef: undefined, negZero: -0, dt: new Date(0) };
    const sanitized = pgSafeJson(dirty) as Record<string, unknown>;
    expect(sanitized).not.toBe(dirty);
    expect(sanitized.nul).toBe("ab");
    expect(sanitized.surr).toBe("xy");
    expect("undef" in sanitized).toBe(false);
    expect(Object.is(sanitized.negZero, 0)).toBe(true);
    expect(sanitized.dt).toBe("1970-01-01T00:00:00.000Z");
  });

  test("validateJson handles primitive and object/array enums identically", () => {
    const s = {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["a", "b", "c"] },
        code: { type: "integer", enum: [1, 2, 3] },
        tuple: { enum: [{ x: 1 }, [2, 3]] },
      },
      required: ["kind", "code", "tuple"],
    };
    expect(validateJson(s, { kind: "b", code: 2, tuple: { x: 1 } })).toEqual([]);
    expect(validateJson(s, { kind: "b", code: 2, tuple: [2, 3] })).toEqual([]);
    expect(validateJson(s, { kind: "z", code: 2, tuple: { x: 1 } }).length).toBe(1);
    expect(validateJson(s, { kind: "b", code: 2, tuple: { x: 2 } }).length).toBe(1);
  });

  test("catalogEntryOf lazy index matches entries across 500 items", () => {
    const catalog: DataCatalog = {
      entries: Array.from({ length: 500 }, (_, i) => ({
        kind: "connection" as const,
        sourceId: `src-${i}`,
        domain: "Sales",
        ownerUserId: null,
        classification: "interna" as const,
        description: "",
        dictionary: [],
        retentionDays: null,
        updatedAt: "2026-01-01T00:00:00Z",
        updatedByUserId: null,
      })),
    };
    expect(catalogEntryOf(catalog, "src-0")?.sourceId).toBe("src-0");
    expect(catalogEntryOf(catalog, "src-499")?.sourceId).toBe("src-499");
    expect(catalogEntryOf(catalog, "src-missing")).toBeNull();
  });
});

describe("Item 3: ModelGateway parallel holdCaps + reserve zero-leak rollback", () => {
  test("releases budget reservation if usage cap rejects concurrently with reserve", async () => {
    f = await setup({ budgetNanoUsd: 1_000_000_000 });
    await setUsageCaps(f.db, f.owner.id, f.org.id, { stops: "everything", workspace: { dailyTokens: 1 } });

    // First call spends >= 1 token so the workspace daily token cap is already reached.
    await f.gateway.stream({
      orgId: f.org.id,
      agentId: f.agent.id,
      personId: f.owner.id,
      personWaiting: true,
      system: "sys",
      messages: [{ role: "user", content: "hello world" }],
      maxTokens: 100,
      onDelta: () => {},
    });

    // Second call runs `holdCaps` and `reserve` in parallel: `holdCaps` rejects, `reserve` must roll back cleanly.
    await expect(
      f.gateway.stream({
        orgId: f.org.id,
        agentId: f.agent.id,
        personId: f.owner.id,
        personWaiting: true,
        system: "sys",
        messages: [{ role: "user", content: "second call" }],
        maxTokens: 100,
        onDelta: () => {},
      }),
    ).rejects.toThrow();

    expect(await f.db.select().from(schema.budgetReservations)).toHaveLength(0);
  });
});

describe("Item 4: apps/tools listed() memoization & narrow runFor TOAST avoidance", () => {
  test("listed() memoizes per target and wait_for_reply reads outage without transcript TOAST", async () => {
    const s = z.object({ a: z.string(), b: z.number().optional() }).strict();
    const l1 = listed(s)["~standard"].jsonSchema.input({ target: "draft-2020-12" });
    const l2 = listed(s)["~standard"].jsonSchema.input({ target: "draft-2020-12" });
    const l3 = listed(s)["~standard"].jsonSchema.input({ target: "draft-7" });
    expect(l1).toBe(l2);
    expect(l3).toBeDefined();

    f = await setup();
    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: `@${f.agent.handle} wait`,
    });
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    await f.db
      .update(schema.agentRuns)
      .set({
        status: "waiting_input",
        transcript: { outage: { at: new Date().toISOString() }, padding: "P".repeat(200_000) },
      })
      .where(eq(schema.agentRuns.id, run!.id));

    const server = buildAppsMcpServer(
      {
        db: f.db,
        pubsub: f.pubsub,
        rateLimiter: createMemoryRateLimiter(),
        publicUrl: "https://app.example.com",
      },
      {
        grantId: "g1",
        orgId: f.org.id,
        orgName: f.org.name,
        userId: f.owner.id,
        personName: f.owner.name,
        scopes: ["read", "write"],
        app: { id: "app1", name: "App", brand: null, host: null },
      } as never,
      "1.0.0",
    );
    const toolsMap = (server as unknown as { _registeredTools: Record<string, { handler: Function }> })
      ._registeredTools;
    const out = await toolsMap.wait_for_reply!.handler(
      { task_id: msg.id, timeout_seconds: 1 },
      { mcpReq: { signal: AbortSignal.abort() } },
    );
    expect(JSON.stringify(out)).toContain("still_running");
    expect(JSON.stringify(out)).toContain("waiting_provider");
  });
});

describe("Item 5: QMD / second-brain LRU isolation, eviction & CJK parity", () => {
  test("isolates distinct tenants, respects custom lex, evicts >16 corpora cleanly, and matches CJK", () => {
    const orgA = [{ id: "shared-id", title: "Alpha billing", body: "Alpha secret roadmap invoice 999" }];
    const orgB = [{ id: "shared-id", title: "Beta support", body: "Beta customer onboarding checklist" }];

    const hitA = recallRank(orgA, "Alpha roadmap invoice 999");
    expect(hitA).toEqual(["shared-id"]);
    const hitB = recallRank(orgB, "Alpha roadmap invoice 999");
    expect(hitB).toEqual([]);

    // Repeated call parity.
    const hitA2 = recallRank(orgA, "Alpha roadmap invoice 999");
    expect(hitA2).toEqual(hitA);

    // Custom lex override bypasses default FTS cache.
    let customCalled = false;
    const custom = recallRank(orgB, "Beta onboarding", [], () => {
      customCalled = true;
      return [[{ file: "shared-id", title: "Beta support", score: 0.99 }], []];
    });
    expect(customCalled).toBe(true);
    expect(custom).toEqual(["shared-id"]);

    // >16 distinct corpora exercise LRU eviction and SQLite close without errors.
    for (let i = 0; i < 20; i++) {
      const corpus = [{ id: `doc-${i}`, title: `Topic ${i}`, body: `Unique keyword token_${i} content` }];
      const res = recallRank(corpus, `token_${i}`);
      expect(res).toEqual([`doc-${i}`]);
    }

    // CJK bigram normalization parity.
    const cjkDocs = [{ id: "cjk-1", title: "日本語テスト", body: "請求書の確認手順" }];
    expect(recallRank(cjkDocs, "請求書")).toEqual(["cjk-1"]);
  });
});

describe("Item 7: executor closeWorkNow narrow select", () => {
  test("closes active work cleanly on run completion with large transcript", async () => {
    f = await setup();
    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: `@${f.agent.handle} finish work`,
    });
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    await f.db
      .update(schema.agentRuns)
      .set({
        transcript: {
          system: [{ text: "sys" }],
          messages: [{ role: "user", content: "hi" }],
          padding: "W".repeat(150_000),
        },
      })
      .where(eq(schema.agentRuns.id, run!.id));
    await executeRun(f.jobDeps, run!.id, { finalAttempt: true });
    const [after] = await f.db
      .select({ status: schema.agentRuns.status })
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, run!.id));
    expect(after?.status).toBe("done");
  });
});

describe("Item 8: prefixHashes caching & O(1) brain event queues", () => {
  test("prefixHashes returns identical hashes across calls and detects tool mutations", () => {
    const tools: ToolSpec[] = [
      { name: "b_tool", description: "B", inputSchema: { type: "object", properties: {} } },
      { name: "a_tool", description: "A", inputSchema: { type: "object", properties: {} }, stable: true },
    ];
    const system = [{ text: "Org", cache: true }, { text: "Agent" }];
    const messages: ModelMessage[] = [
      { role: "user", content: "first" },
      { role: "assistant", content: "second" },
    ];
    const h1 = prefixHashes({ model: "claude-sonnet-5-5", system, messages, tools, notes: { at: 1, text: "note1" } });
    const h2 = prefixHashes({ model: "claude-sonnet-5-5", system, messages, tools, notes: { at: 1, text: "note2" } });
    expect(h1).toEqual(h2);

    // notes.at === 0 attaches to messages[0], so changing notes.text changes `first` only.
    const h0a = prefixHashes({ model: "claude-sonnet-5-5", system, messages, tools, notes: { at: 0, text: "noteA" } });
    const h0b = prefixHashes({ model: "claude-sonnet-5-5", system, messages, tools, notes: { at: 0, text: "noteB" } });
    expect(h0a.first).not.toBe(h0b.first);
    expect(h0a.tools).toBe(h0b.tools);
    expect(h0a.system).toBe(h0b.system);

    // Mutated tool array detects change.
    tools[0] = { ...tools[0]!, description: "B changed" };
    const h3 = prefixHashes({ model: "claude-sonnet-5-5", system, messages, tools, notes: { at: 0, text: "note2" } });
    expect(h3.tools).not.toBe(h1.tools);
  });

  test("all three brain queues preserve strict FIFO ordering past 1024 compaction threshold", async () => {
    const N = 2500;
    // ModelBrain
    const modelBrain = new ModelBrain({
      gateway: {
        stream: async (call: { onDelta: (t: string) => void }) => {
          for (let i = 0; i < N; i++) call.onDelta(String(i));
          return {
            text: "done",
            content: [{ type: "text", text: "done" }],
            model: "claude-sonnet-5-5",
            stopReason: "end_turn",
            usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
            usageRecordId: "u1",
            costNanoUsd: 0,
            maxTokens: 100,
          };
        },
      } as never,
      agent: { id: "a1", orgId: "o1", model: "claude-sonnet-5-5" } as never,
      maxOutputTokens: 100,
      conversation: () => ({ system: [], messages: [{ role: "user", content: "hi" }] }),
    });
    const mSeen: string[] = [];
    for await (const ev of modelBrain.run(
      { orgId: "o1", agentId: "a1", runId: "r1", tools: [], system: "", prompt: "", conversation: "" } as never,
      { signal: new AbortController().signal } as never,
    )) {
      if (ev.type === "text_delta") mSeen.push(ev.text);
    }
    expect(mSeen.length).toBe(N);
    expect(mSeen[0]).toBe("0");
    expect(mSeen[1500]).toBe("1500");
    expect(mSeen[N - 1]).toBe(String(N - 1));

    // ClaudeCodeBrain
    let sub: ((e: unknown) => void) | undefined;
    const ccBrain = createClaudeCodeBrain({
      hub: {
        status: async () =>
          ({
            online: true,
            execAllowed: true,
            protocol: 90,
            name: "m",
            executors: { claude: { version: "1", loggedIn: true } },
          }) as never,
        call: async () => {
          for (let i = 0; i < N; i++) {
            sub?.({ machineId: "m1", type: "brain.event", event: { type: "text_delta", text: String(i) } });
          }
          sub?.({ machineId: "m1", type: "brain.event", event: { type: "done", text: "ok" } });
          sub?.({ machineId: "m1", type: "brain.done" });
          return { final: { type: "done", text: "ok" } } as never;
        },
      },
      pubsub: {
        subscribe: (_topic: string, fn: (e: unknown) => void) => {
          sub = fn;
          return () => {};
        },
      } as never,
      agentScope: async () => ({ id: "a1", handle: "bot" }),
    });
    const ccSeen: string[] = [];
    for await (const ev of ccBrain.run(
      {
        orgId: "o1",
        agentId: "a1",
        runId: "r1",
        tools: [],
        system: "",
        prompt: "",
        conversation: "",
        trigger: "hi",
        messages: [],
        session: { id: "s1", machineId: "m1", resume: false },
      } as never,
      { signal: new AbortController().signal } as never,
    )) {
      if (ev.type === "text_delta") ccSeen.push(ev.text);
    }
    expect(ccSeen.length).toBe(N);
    expect(ccSeen[0]).toBe("0");
    expect(ccSeen[N - 1]).toBe(String(N - 1));

    // CodexBrain
    const cxBrain = new CodexBrain({
      link: {
        status: async () => ({
          online: true,
          execAllowed: true,
          protocol: 90,
          os: "linux",
          executors: { codex: { version: "1" } },
        }),
        turn: async (_m, _req, { onEvent }) => {
          for (let i = 0; i < N; i++) onEvent({ type: "text_delta", text: String(i) });
          onEvent({ type: "done", text: "ok" });
        },
      },
      mcp: async () => ({ token: "t" }),
    });
    const cxSeen: string[] = [];
    for await (const ev of cxBrain.run(
      {
        orgId: "o1",
        agentId: "a1",
        runId: "r1",
        tools: [],
        system: "",
        prompt: "",
        conversation: "",
        trigger: "hi",
        messages: [],
        session: { id: "s1", machineId: "m1", resume: false },
      } as never,
      { signal: new AbortController().signal } as never,
    )) {
      if (ev.type === "text_delta") cxSeen.push(ev.text);
    }
    expect(cxSeen.length).toBe(N);
    expect(cxSeen[0]).toBe("0");
    expect(cxSeen[N - 1]).toBe(String(N - 1));
  });
});

describe("Items 10, 11, 12: history SQL projection, hand-off TOAST/proposals, schedule-tools batching", () => {
  test("loadCapturedWorkSteps SQL JSONB projection is 100% byte-for-byte identical to raw formatRunWorkSteps", async () => {
    f = await setup();
    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: `@${f.agent.handle} steps`,
    });
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    const rawSteps: { seq: number; kind: "tool_call" | "tool_result" | "error"; data: Record<string, unknown> }[] = [
      {
        seq: 1,
        kind: "tool_call",
        data: {
          toolUseId: "tu1",
          name: "run_code",
          input: { language: "python", code: "print(42)", giant: "G".repeat(10_000) },
        },
      },
      {
        seq: 2,
        kind: "tool_result",
        data: { toolUseId: "tu1", name: "run_code", isError: false, content: "42\n" + "X".repeat(30_000) },
      },
      {
        seq: 3,
        kind: "tool_call",
        data: { toolUseId: "tu2", name: "Bash", input: { command: "ls -la /tmp" } },
      },
      {
        seq: 4,
        kind: "tool_result",
        data: {
          toolUseId: "tu2",
          name: "Bash",
          isError: true,
          shownContent: "   \n  \nPermission denied\nstack line 2",
          content: "ignored fallback",
        },
      },
      {
        seq: 5,
        kind: "tool_call",
        data: { toolUseId: "tu3", name: "web_fetch", input: { url: "https://docs.example.com/guide?token=secret123" } },
      },
      {
        seq: 6,
        kind: "tool_result",
        data: {
          toolUseId: "tu3",
          name: "web_fetch",
          isError: true,
          shownContent: "   \n  ",
          content: "should not fall through",
        },
      },
      {
        seq: 7,
        kind: "tool_call",
        data: { toolUseId: "tu4", name: "permission_prompt", input: { request_id: "poll-1" } },
      },
      {
        seq: 8,
        kind: "tool_call",
        data: {
          toolUseId: "tu5",
          name: "permission_prompt",
          input: { tool_name: "Bash", input: { command: "git status" } },
        },
      },
      {
        seq: 9,
        kind: "tool_result",
        data: {
          toolUseId: "tu5",
          name: "permission_prompt",
          isError: true,
          data: { outside: true },
          content: "hidden outside error",
        },
      },
      {
        seq: 10,
        kind: "error",
        data: { reason: "timeout", message: "\n\nRequest timed out after 30s\nmore" },
      },
    ];
    await f.db
      .insert(schema.agentRunSteps)
      .values(rawSteps.map((s) => ({ orgId: f!.org.id, runId: run!.id, seq: s.seq, kind: s.kind, data: s.data })));

    for (const withCode of [false, true]) {
      const expected = formatRunWorkSteps(
        rawSteps.map((s) => ({ runId: run!.id, ...s })),
        { withCode },
      );
      const projected = await loadCapturedWorkSteps(
        f.db,
        { orgId: f.org.id, channelId: f.general.id, runIds: [run!.id] },
        { withCode },
      );
      expect(projected.get(run!.id) ?? null).toBe(expected);
    }
  });

  test("lastFiringSteps uses routine_runs fast-path and falls back when absent", async () => {
    f = await setup();
    const routine = await createRoutine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
      agentId: f.agent.id,
      name: "Fallback test",
      prompt: "Check",
      trigger: { type: "schedule", phrase: "0 9 * * *" },
      target: { type: "channel", channelId: f.general.id },
    });
    const m1 = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "run 1",
      meta: { routine: { id: routine.id } },
    });
    const m2 = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "run 2",
      meta: { routine: { id: routine.id } },
    });
    const [r1] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        triggerMessageId: m1.id,
        trigger: "mention",
        hop: 0,
        threadRootId: m1.id,
        status: "done",
        background: true,
      })
      .returning();
    const [r2] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        triggerMessageId: m2.id,
        trigger: "mention",
        hop: 0,
        threadRootId: m2.id,
        status: "running",
        background: true,
      })
      .returning();
    await f.db.insert(schema.agentRunSteps).values({
      orgId: f.org.id,
      runId: r1!.id,
      seq: 1,
      kind: "tool_call",
      data: { toolUseId: "tu1", name: "Bash", input: { command: "echo hello" } },
    });

    // Without routine_runs row -> fallback still finds r1.
    const viaFallback = await lastFiringSteps(f.db, {
      id: r2!.id,
      orgId: f.org.id,
      agentId: f.agent.id,
      triggerMessageId: m2.id,
    });
    expect(viaFallback).toContain("echo hello");

    // With routine_runs row -> fast path finds r1 identically.
    await f.db.insert(schema.routineRuns).values({
      orgId: f.org.id,
      routineId: routine.id,
      at: new Date(),
      trigger: "schedule",
      agentRunId: r1!.id,
      status: "reported",
    });
    const viaFastPath = await lastFiringSteps(f.db, {
      id: r2!.id,
      orgId: f.org.id,
      agentId: f.agent.id,
      triggerMessageId: m2.id,
    });
    expect(viaFastPath).toBe(viaFallback);
  });

  test("readConversationHistory loads currentVersion + explicit historical version and history_read/search batch blocks", async () => {
    f = await setup();
    const art = await createArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Report",
      channelId: f.general.id,
      content: { kind: "block", spec: { parts: [{ type: "text", text: "v1" }] } },
    });
    await f.db.insert(schema.artifactVersions).values([
      {
        orgId: f.org.id,
        artifactId: art.id,
        version: 2,
        contentType: "application/json",
        size: 222,
        fileName: "v2.json",
        blobKey: `k/${art.id}/2`,
        sha256: "0".repeat(64),
        authorType: "person",
        authorId: f.owner.id,
      },
      {
        orgId: f.org.id,
        artifactId: art.id,
        version: 3,
        contentType: "application/json",
        size: 333,
        fileName: "v3.json",
        blobKey: `k/${art.id}/3`,
        sha256: "1".repeat(64),
        authorType: "person",
        authorId: f.owner.id,
      },
    ]);
    await f.db.update(schema.artifacts).set({ currentVersion: 3 }).where(eq(schema.artifacts.id, art.id));
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "Pinned version two keyword_hit",
      meta: { artifacts: [{ id: art.id, version: 2 }] },
    });
    const trigger = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: `@${f.agent.handle} latest keyword_hit`,
      meta: { artifacts: [{ id: art.id }] },
    });
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, trigger.id));

    const scope = await resolveConversationScope(f.db, {
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      runId: run!.id,
    });
    const page = await readConversationHistory(f.db, scope, { limit: 10 });
    const latestRow = page.messages.find((m) => m.body.includes("latest"));
    const pinnedRow = page.messages.find((m) => m.body.includes("Pinned"));
    expect(latestRow?.attachments[0]?.size).toBe(333);
    expect(pinnedRow?.attachments[0]?.size).toBe(222);

    const hSource = createHistoryToolSource({ blobs: f.artifactDeps.blobs });
    const ctx = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: run!.id,
      channelId: f.general.id,
      triggerMessageId: trigger.id,
      threadRootId: trigger.id,
      loadedGroups: null,
    };
    const hTools = await hSource.tools(ctx);
    const searchOut = await hTools.find((t) => t.name === "history_search")!.execute({ query: "keyword_hit" }, ctx);
    expect(searchOut.isError).toBeUndefined();
    const parsed = JSON.parse(searchOut.content) as { messages: { page?: string }[] };
    expect(parsed.messages.length).toBe(2);
    expect(parsed.messages[0]?.page).toContain("Report");
  });

  test("holdAsk, hand_off proposals ordering/blockActions, list_routines, and cancel_reminder order preservation", async () => {
    f = await setup({ scheduleTools: true });
    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: `@${f.agent.handle} work`,
    });
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    await f.db
      .update(schema.agentRuns)
      .set({ status: "running", transcript: { request: "work", big: "Z".repeat(200_000) } })
      .where(eq(schema.agentRuns.id, run!.id));
    const ctx = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: run!.id,
      channelId: f.general.id,
      triggerMessageId: msg.id,
      threadRootId: msg.id,
      loadedGroups: null,
    };

    // Item 11: holdAsk on huge transcript
    const held = await holdAsk({ conductJudges: false }, ctx, "Please paste your API key");
    expect(held).toContain("secret");

    // Item 11: hand_off with 4 proposals preserves exact order and creates 8 block_actions
    const routine = await createRoutine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
      agentId: f.agent.id,
      name: "Prop routine",
      prompt: "Check",
      trigger: { type: "schedule", phrase: "0 9 * * *" },
      target: { type: "channel", channelId: f.general.id },
      report: "always",
    });
    const rrId = crypto.randomUUID();
    const trig = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "trigger",
      meta: {
        routineBrief: {
          routineId: routine.id,
          routineRunId: rrId,
          name: routine.name,
          deliverTo: { channelId: f.general.id, threadId: null },
          report: "always",
          trigger: "schedule",
          creatorUserId: f.owner.id,
        },
      },
    });
    const [bgRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        triggerMessageId: trig.id,
        trigger: "mention",
        hop: 0,
        threadRootId: trig.id,
        status: "running",
        background: true,
        transcript: { big: "T".repeat(200_000) },
      })
      .returning();
    await f.db.insert(schema.routineRuns).values({
      id: rrId,
      orgId: f.org.id,
      routineId: routine.id,
      at: new Date(),
      trigger: "schedule",
      agentRunId: bgRun!.id,
      status: "started",
    });
    const handOffTools = await createHandOffToolSource({
      pubsub: f.pubsub,
      artifacts: f.artifactDeps,
      conductJudges: false,
    }).tools({ ...ctx, runId: bgRun!.id, triggerMessageId: trig.id, threadRootId: trig.id, background: true });
    const hOut = await handOffTools[0]!.execute(
      {
        message: "Here are 4 proposals.",
        proposals: [
          { kind: "action", title: "P1", instruction: "Do 1" },
          { kind: "action", title: "P2", instruction: "Do 2" },
          { kind: "action", title: "P3", instruction: "Do 3" },
          { kind: "action", title: "P4", instruction: "Do 4" },
        ],
      },
      { ...ctx, runId: bgRun!.id, triggerMessageId: trig.id, threadRootId: trig.id, background: true },
    );
    expect(hOut.isError).toBeUndefined();
    const postedId = (hOut.data as { handedOff: { messageId: string } }).handedOff.messageId;
    const [postedMsg] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, postedId));
    const attached = (postedMsg?.meta.artifacts as { title: string }[]) ?? [];
    expect(attached.map((a) => a.title)).toEqual(["P1", "P2", "P3", "P4"]);
    const actions = await f.db.select().from(schema.blockActions).where(eq(schema.blockActions.orgId, f.org.id));
    expect(actions.length).toBe(8);

    // Item 12: list_routines + cancel_reminder bounded concurrency preserves exact order of done & missing
    const [otherCh] = await f.db
      .insert(schema.channels)
      .values({ orgId: f.org.id, name: "ops-alerts", kind: "channel", visibility: "public" })
      .returning();
    await f.db.insert(schema.channelMembers).values([
      { orgId: f.org.id, channelId: otherCh!.id, userId: f.owner.id },
      { orgId: f.org.id, channelId: otherCh!.id, agentId: f.agent.id },
    ]);
    await createRoutine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
      agentId: f.agent.id,
      name: "Ops check",
      prompt: "Inspect ops",
      trigger: { type: "schedule", phrase: "0 10 * * *" },
      target: { type: "channel", channelId: otherCh!.id },
    });
    const schedTools = await createScheduleToolSource({ pubsub: f.pubsub }).tools(ctx);
    const listOut = await schedTools.find((t) => t.name === "list_routines")!.execute({}, ctx);
    expect(listOut.content).toContain("reports in this conversation");
    expect(listOut.content).toContain("reports in #ops-alerts");

    const remIds: string[] = [];
    for (let i = 0; i < 10; i++) {
      const rem = await createReminder({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
        agentId: f.agent.id,
        channelId: f.general.id,
        threadId: null,
        timezone: "UTC",
        description: `in ${i + 1}h`,
        message: `Task #${i}`,
        at: new Date(Date.now() + (i + 1) * 3600_000),
      });
      remIds.push(rem.id);
    }
    const missing1 = crypto.randomUUID();
    const missing2 = crypto.randomUUID();
    const mixedIds = [remIds[0]!, missing1, ...remIds.slice(1, 5), missing2, ...remIds.slice(5)];
    const cancelOut = await schedTools
      .find((t) => t.name === "cancel_reminder")!
      .execute({ ids: mixedIds, labels: mixedIds.map(() => "rem") }, ctx);
    expect(cancelOut.isError).toBeUndefined();
    const lines = cancelOut.content.split("\n");
    expect(lines[0]).toBe("Cancelled 10 reminders:");
    for (let i = 0; i < 10; i++) {
      expect(lines[i + 1]).toContain(`Task #${i}`);
    }
    expect(lines.at(-1)).toBe(`Not found (already done or not theirs): ${missing1}, ${missing2}`);
  });
});
