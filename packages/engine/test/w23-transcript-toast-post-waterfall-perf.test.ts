import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema, sql } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  createToolGateway,
  drainOutbox,
  invokeToolForRun,
  isParallelReadCall,
  postPersonMessage,
  SAY_NOW_TOOL,
  type StageTiming,
  type ToolDefinition,
  type ToolSource,
} from "../src";
import { countComputerTurn, storedTranscript, takeBridgeResult } from "../src/run-tools";
import { presentTools } from "../src/tools/directory";
import { isParallelSafeReadTool, PARALLEL_SAFE_LOOKS_ONLY, toolPolicy } from "../src/tools/run-policy";
import { ensureRunBridgeCols, readRunActiveMs, writeRunActiveMs } from "../src/w23-run-bridge-cols";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

describe("lightweight agent_runs bridge & active_ms columns", () => {
  test("ensureRunBridgeCols is cached per DB and writeRunActiveMs/readRunActiveMs avoid touching transcript", async () => {
    f = await setup();
    const { db, pubsub, owner, org, general, agent } = f;
    const trigger = await postPersonMessage({ db, pubsub }, owner.id, org.id, general.id, { body: "active ms test" });
    const largeTranscript = {
      messages: [{ role: "user", content: "payload ".repeat(20_000) }],
      activeMs: 4_200,
    };
    const [run] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "running",
        transcript: largeTranscript,
      })
      .returning();
    if (!run) throw new Error("missing run");

    await ensureRunBridgeCols(db);
    // Second call hits the WeakMap cache and issues zero SQL statements.
    const cachedStatements = await statementsDuring(() => ensureRunBridgeCols(db));
    expect(cachedStatements).toHaveLength(0);

    // Null scalar column falls back to legacy `transcript.activeMs`.
    expect(await readRunActiveMs(db, run.id, 4_200)).toBe(4_200);

    // Writing active_ms updates only the scalar column and never touches `transcript`.
    const writeSql = await statementsDuring(() => writeRunActiveMs(db, run.id, 18_750));
    expect(writeSql).toHaveLength(1);
    for (const stmt of writeSql) {
      expect(stmt.toLowerCase()).not.toContain("transcript");
      expect(stmt.toLowerCase()).not.toContain("jsonb_set");
    }
    expect(await readRunActiveMs(db, run.id, 4_200)).toBe(18_750);

    // Stored transcript remains completely untouched.
    const [row] = await db
      .select({ transcript: schema.agentRuns.transcript })
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, run.id));
    expect(row?.transcript).toEqual(largeTranscript);
  });

  test("bridged tool calls never rewrite TOASTed transcript and preserve legacy fallback parity", async () => {
    f = await setup();
    const { db, pubsub, owner, org, general, agent } = f;
    const trigger = await postPersonMessage({ db, pubsub }, owner.id, org.id, general.id, { body: "bridge perf" });
    const largeTranscript = {
      messages: [{ role: "user", content: "history-chunk ".repeat(20_000) }],
      usageGrant: { by: owner.id },
      toolGroups: [],
    };
    const [run] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "running",
        transcript: largeTranscript,
      })
      .returning();
    if (!run) throw new Error("missing run");

    const tools = createToolGateway({
      sources: [
        {
          name: "bridge-bench",
          tools: async () => [
            {
              name: "check_item",
              scope: "",
              description: "Inspect an item.",
              inputSchema: { type: "object", properties: { id: { type: "string" } } },
              execute: async ({ id }) => ({
                content: `item:${String(id)}`,
                ...(String(id).startsWith("art_")
                  ? { data: { artifact: { id: String(id), title: `${String(id)}.md`, version: 1 } } }
                  : {}),
              }),
            },
          ],
        },
      ],
    });
    const identity = { orgId: org.id, agentId: agent.id, runId: run.id, machineId: "" };
    const invoke = (id: string) =>
      invokeToolForRun({ db, tools }, identity, { id: crypto.randomUUID(), name: "check_item", input: { id } });

    await ensureRunBridgeCols(db);
    const batchIds = ["s1", "s2", "s3", "art_1", "s4", "s5", "art_2", "s6", "s7", "s8"];
    const bridgeSql = await statementsDuring(async () => {
      await Promise.all(batchIds.map((id) => invoke(id)));
    });
    for (const stmt of bridgeSql) {
      // No bridge tool call may rewrite the TOASTed `transcript` column.
      expect(stmt.toLowerCase()).not.toMatch(/set\s+"?transcript"?\s*=/);
      expect(stmt.toLowerCase()).not.toContain("transcript ||");
    }

    const taken = await takeBridgeResult(db, run.id);
    expect(taken.calls).toBe(batchIds.length);
    expect(taken.effects?.artifacts?.map((a) => a.id).sort()).toEqual(["art_1", "art_2"]);

    // Mixed legacy + column rollout parity: both legacy transcript keys and new column values merge cleanly.
    const legacyArt = { id: "legacy_art", title: "legacy.md", version: 1 };
    await db
      .update(schema.agentRuns)
      .set({
        transcript: {
          ...largeTranscript,
          bridgeCalls: 2,
          bridgeEffects: { artifacts: [legacyArt] },
        },
      })
      .where(eq(schema.agentRuns.id, run.id));
    await invoke("art_3");

    const countSql = await statementsDuring(async () => {
      const counted = await countComputerTurn(db, run.id);
      expect(counted?.bridge.calls).toBe(3);
      expect(counted?.bridge.effects?.artifacts?.map((a) => a.id).sort()).toEqual(["art_3", "legacy_art"]);
    });
    expect(countSql).toHaveLength(1);

    // Legacy keys are stripped after collection and a subsequent take sees zero pending receipts.
    expect(await takeBridgeResult(db, run.id)).toEqual({ effects: null, calls: 0 });
    const [afterRow] = await db
      .select({ transcript: schema.agentRuns.transcript })
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, run.id));
    expect(afterRow?.transcript).toEqual(largeTranscript);
  });

  test("storedTranscript skips old-transcript TOAST reads when bridge lives in columns and preserves usageGrant when needed", async () => {
    f = await setup();
    const { db, pubsub, owner, org, general, agent } = f;
    const trigger = await postPersonMessage({ db, pubsub }, owner.id, org.id, general.id, {
      body: "stored transcript",
    });
    const [run] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "running",
        transcript: {
          messages: [{ role: "user", content: "x".repeat(30_000) }],
          usageGrant: { by: owner.id, at: "2026-12-01T00:00:00.000Z" },
        },
      })
      .returning();
    if (!run) throw new Error("missing run");

    // Fast path: zero `transcript ->` de-TOAST merge in SQL.
    const fastSql = await statementsDuring(async () => {
      await db
        .update(schema.agentRuns)
        .set({
          transcript: storedTranscript(
            { messages: [{ role: "user", content: "next" }], bridgeCalls: 99, bridgeEffects: { reacted: true } },
            { preserveLegacyBridge: false, preserveUsageGrant: false },
          ),
        })
        .where(eq(schema.agentRuns.id, run.id));
    });
    expect(fastSql).toHaveLength(1);
    expect(fastSql[0]).not.toContain("->");
    expect(fastSql[0]).not.toContain("jsonb_strip_nulls");

    const [afterFast] = await db
      .select({ transcript: schema.agentRuns.transcript })
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, run.id));
    expect(afterFast?.transcript).toEqual({ messages: [{ role: "user", content: "next" }] });

    // `preserveUsageGrant: true` keeps a concurrent `usageGrant` without touching legacy bridge keys.
    await db
      .update(schema.agentRuns)
      .set({
        transcript: sql`${schema.agentRuns.transcript} || jsonb_build_object('usageGrant', ${JSON.stringify({ by: owner.id, at: "2026-12-01T00:00:00.000Z" })}::jsonb)`,
      })
      .where(eq(schema.agentRuns.id, run.id));
    const grantSql = await statementsDuring(async () => {
      await db
        .update(schema.agentRuns)
        .set({
          transcript: storedTranscript(
            { messages: [{ role: "user", content: "after-grant" }] },
            { preserveLegacyBridge: false, preserveUsageGrant: true },
          ),
        })
        .where(eq(schema.agentRuns.id, run.id));
    });
    expect(grantSql).toHaveLength(1);
    expect(grantSql[0]).not.toContain("bridgeEffects");
    expect(grantSql[0]).not.toContain("bridgeCalls");

    const [afterGrant] = await db
      .select({ transcript: schema.agentRuns.transcript })
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, run.id));
    expect((afterGrant?.transcript as { usageGrant?: { by: string } } | null)?.usageGrant?.by).toBe(owner.id);
  });
});

describe("post-LLM transaction waterfall collapse & single terminal transcript write", () => {
  test("clean run folds profile into finishWithTranscript with zero finally jsonb_set TOAST rewrites", async () => {
    f = await setup({
      judge: (kind) => (kind === "follow_through" ? "done" : undefined),
      reply: () => ({ chunks: ["All good."] }),
    });
    const fx = f;
    const statements = await statementsDuring(async () => {
      await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
        body: "@dev quick check",
      });
      await drainOutbox(fx.db, fx.handlers);
    });

    const [run] = await fx.db.select().from(schema.agentRuns);
    expect(run?.status).toBe("done");

    // `finally` must NOT run a second full-transcript `jsonb_set(..., '{profiles}', ...)` rewrite on clean completion.
    const profileJsonbSets = statements.filter(
      (s) => s.toLowerCase().includes("jsonb_set") && s.includes("'{profiles}'"),
    );
    expect(profileJsonbSets).toHaveLength(0);

    // Stage profile is still persisted inside the terminal `finishWithTranscript` write for work-analytics.
    const kept = (run?.transcript as { profiles?: { stages: StageTiming[] }[] } | null)?.profiles;
    expect(kept).toHaveLength(1);
    const stageNames = kept?.[0]?.stages.map((s) => s.stage) ?? [];
    expect(stageNames).toContain("claim");
    expect(stageNames).toContain("persist");
    expect(stageNames).toContain("events");
  });

  test("post() hoists read enrichments outside db.transaction and flushes openTurnThread pubsub post-commit", async () => {
    const toolSource: ToolSource = {
      name: "lookup",
      tools: async () => [
        {
          name: "fetch_metric",
          description: "Reads a metric.",
          scope: "",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          execute: async () => ({ content: "mrr=42000" }),
        },
      ],
    };
    f = await setup({
      sayNow: true,
      toolSources: [toolSource],
      judge: (kind) => (kind === "follow_through" ? "done" : undefined),
      reply: (_req, call) =>
        call === 1
          ? {
              chunks: [],
              toolUses: [
                { id: "toolu_say", name: SAY_NOW_TOOL, input: { text: "Checking the metric now." } },
                { id: "toolu_metric", name: "fetch_metric", input: {} },
              ],
            }
          : { chunks: ["MRR is 42,000. cc @outside_person"] },
    });
    const fx = f;
    const events = fx.listen(fx.general.id);

    // Observe SQL statements and channel events occurring strictly inside each `db.transaction()`.
    const txRecords: { statements: string[]; txEvents: { type: string }[] }[] = [];
    const origTransaction = fx.db.transaction.bind(fx.db);
    fx.db.transaction = (async <T>(
      callback: (tx: Parameters<Parameters<typeof origTransaction>[0]>[0]) => Promise<T>,
      config?: Parameters<typeof origTransaction>[1],
    ): Promise<T> => {
      const beforeEvents = events.length;
      return origTransaction(async (tx) => {
        let txResult: T | undefined;
        const captured = await statementsDuring(async () => {
          txResult = await callback(tx);
        });
        const txEvents = events.slice(beforeEvents).map((e) => e as unknown as { type: string });
        txRecords.push({ statements: captured, txEvents });
        return txResult as T;
      }, config);
    }) as typeof fx.db.transaction;

    await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
      body: "@dev check the metric",
    });
    await drainOutbox(fx.db, fx.handlers);

    const [run] = await fx.db.select().from(schema.agentRuns);
    expect(run?.status).toBe("done");

    // Verify `openTurnThread` pubsub events still fire post-commit in exact order before `run.finished`.
    const live = events
      .map((e) => e as unknown as { type: string; threadId?: string | null; runId?: string })
      .filter((e) => e.runId === run?.id);
    const movedAt = live.findIndex((e) => e.type === "agent.thinking" && e.threadId != null);
    const finishedAt = live.findIndex((e) => e.type === "run.finished");
    expect(movedAt).toBeGreaterThan(0);
    expect(live.slice(0, movedAt).some((e) => e.type === "agent.idle" && e.threadId === null)).toBe(true);
    expect(finishedAt).toBeGreaterThan(movedAt);

    // Inspect the final commit transaction (PGlite statement capture).
    if (!process.env.TEST_DATABASE_URL) {
      const finalTx = txRecords.find((r) =>
        r.statements.some(
          (s) => s.toLowerCase().includes('update "agent_runs"') && s.toLowerCase().includes('"finished_at"'),
        ),
      );
      expect(finalTx).toBeDefined();
      const txSql = finalTx?.statements ?? [];
      // `openTurnThread` pubsub emissions (`agent.idle` / `agent.thinking`) are deferred post-commit.
      expect(finalTx?.txEvents.some((e) => e.type === "agent.idle" || e.type === "agent.thinking")).toBe(false);
      // Read-only enrichments (`runChecksForReply`, `agentRunSteps GROUP BY`, `unreachedPeople`, `runProof`) hoisted out.
      // (`insertMessage` still resolves handles/mentions in its write path, so check `unreachedPeople`'s query.)
      expect(txSql.some((s) => s.toLowerCase().includes('from "team_action_checks"'))).toBe(false);
      expect(txSql.some((s) => s.toLowerCase().includes("group by"))).toBe(false);
      expect(txSql.some((s) => s.toLowerCase().includes('select om.handle from "organization_members"'))).toBe(false);
      expect(txSql.some((s) => s.toLowerCase().includes('from "team_actions"'))).toBe(false);
      // Terminal `finishWithTranscript` skips the old 3x TOAST `jsonb_strip_nulls` merge on `agent_runs`.
      expect(
        txSql.some(
          (s) => s.toLowerCase().includes('update "agent_runs"') && s.toLowerCase().includes("jsonb_strip_nulls"),
        ),
      ).toBe(false);
    }
  });
});

describe("parallel read allowlist for stateless LOOKS_ONLY inspection tools", () => {
  const mkTool = (name: string, scope: string, extra: Partial<ToolDefinition> = {}): ToolDefinition => ({
    name,
    description: `Tool ${name}`,
    scope,
    inputSchema: { type: "object", properties: {} },
    execute: async () => ({ content: `${name}: ok` }),
    ...extra,
  });

  test("classifies all 9 stateless inspection tools as parallel reads while keeping stateful, mutating, sensitive, and connected collisions serial", () => {
    const allowlisted = [
      mkTool("team_status", ""),
      mkTool("inspect_ai", "setup:write"),
      mkTool("apps_list", "desktop:use"),
      mkTool("apps_read", "desktop:use"),
      mkTool("t3_status", "sandbox:run"),
      mkTool("t3_capabilities", "sandbox:run"),
      mkTool("t3_read_thread", "sandbox:run"),
      mkTool("read_app", "apps:write"),
      mkTool("query_app_data", "apps:write"),
    ];
    expect(PARALLEL_SAFE_LOOKS_ONLY.size).toBe(allowlisted.length);
    for (const tool of allowlisted) {
      expect(isParallelSafeReadTool(tool)).toBe(true);
      expect(isParallelReadCall([tool], { name: tool.name, input: {} })).toBe(true);
      // Sensitive, asking, or connected-app collisions stay serial.
      expect(isParallelReadCall([{ ...tool, sensitive: true }], { name: tool.name, input: {} })).toBe(false);
      expect(isParallelReadCall([{ ...tool, whyAsks: true }], { name: tool.name, input: {} })).toBe(false);
      expect(
        isParallelReadCall([{ ...tool, connectionId: "conn_1", scope: "custom:write" }], {
          name: tool.name,
          input: {},
        }),
      ).toBe(false);
      // Also works when routed through `use_tool`.
      const shown = presentTools([tool], undefined, [], undefined, true);
      expect(isParallelReadCall(shown, { name: "use_tool", input: { tool: tool.name, arguments: {} } })).toBe(true);
    }

    // Stateful screen/browser tools and mutating tools remain strictly serial.
    for (const tool of [
      mkTool("browser_open", "browser:use"),
      mkTool("browser_scroll", "browser:use"),
      mkTool("browser_read", "browser:use"),
      mkTool("desktop_read", "desktop:use"),
      mkTool("desktop_screenshot", "desktop:use"),
      mkTool("apps_act", "desktop:use"),
      mkTool("write_app_data", "apps:write"),
      mkTool("create_issue", "issues:write"),
    ]) {
      expect(isParallelSafeReadTool(tool)).toBe(false);
      expect(isParallelReadCall([tool], { name: tool.name, input: {} })).toBe(false);
    }

    // Routine authorization policy for `team_status` / `inspect_ai` is completely unchanged.
    const routineAuthority = { kind: "routine" as const, personId: null, brief: null };
    expect(toolPolicy(routineAuthority, { name: "team_status", scope: "", connectionId: null }).action).toBe("refuse");
    expect(toolPolicy(routineAuthority, { name: "inspect_ai", scope: "setup:write", connectionId: null }).action).toBe(
      "refuse",
    );
  });

  test("executes multiple stateless LOOKS_ONLY inspection tools concurrently in one turn and preserves result order", async () => {
    let active = 0;
    let maxActive = 0;
    let started = 0;
    const allStarted = Promise.withResolvers<void>();
    const names = ["team_status", "inspect_ai", "apps_list", "t3_status"] as const;
    const scopes: Record<(typeof names)[number], string> = {
      team_status: "",
      inspect_ai: "setup:write",
      apps_list: "desktop:use",
      t3_status: "sandbox:run",
    };

    const source: ToolSource = {
      name: "stateless-inspect",
      tools: async () =>
        names.map((name) => ({
          name,
          description: `Inspect ${name}`,
          scope: scopes[name],
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          execute: async () => {
            active++;
            maxActive = Math.max(maxActive, active);
            started++;
            if (started === names.length) allStarted.resolve();
            await Promise.race([allStarted.promise, Bun.sleep(2_000)]);
            active--;
            return { content: `${name}:ok` };
          },
        })),
    };

    f = await setup({
      toolSources: [source],
      judge: (kind) => (kind === "follow_through" ? "done" : undefined),
      reply: (_req, call) =>
        call === 1
          ? { chunks: [], toolUses: names.map((name) => ({ name, input: {} })) }
          : { chunks: ["All 4 inspections done."] },
    });
    // `setup()` strips `desktop:use` and `sandbox:run` by default; restore them so all 4 stateless tools are exposed.
    await f.db
      .insert(schema.agentScopes)
      .values([
        { orgId: f.org.id, agentId: f.agent.id, scope: "desktop:use" },
        { orgId: f.org.id, agentId: f.agent.id, scope: "sandbox:run" },
      ])
      .onConflictDoNothing();
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev inspect everything",
    });
    await drainOutbox(f.db, f.handlers);

    // Barrier only resolves when all 4 run concurrently; serial execution would keep maxActive at 1.
    expect(maxActive).toBe(names.length);
    const results =
      f.provider.calls
        .at(-1)
        ?.request.messages.flatMap((m) =>
          typeof m.content === "string" ? [] : m.content.flatMap((b) => (b.type === "tool_result" ? [b.content] : [])),
        ) ?? [];
    expect(results).toEqual(names.map((name) => `${name}:ok`));
  });
});
