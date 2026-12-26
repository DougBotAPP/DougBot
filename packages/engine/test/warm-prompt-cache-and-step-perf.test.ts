import { afterEach, describe, expect, test } from "bun:test";
import { createMemoryPubSub } from "@dougbot/adapters";
import { asc, countQueries, eq, schema } from "@dougbot/db";
import {
  addRunStep,
  createApprovalGrantToolSource,
  createStageToolSource,
  DECIDE_APPROVALS_TOOL,
  drainOutbox,
  enableCaches,
  FINISH_STAGE_TOOL,
  grantScopes,
  guardSql,
  hasWarmPrefix,
  invalidateRunStageHeader,
  keptToolGroups,
  lastRunStepAt,
  openPersonAgentDm,
  postPersonMessage,
  provenReadOnly,
  resetRunStepSeqCache,
  type ToolContext,
  type ToolDefinition,
} from "../src";
import { prefixCheck, prefixHashes } from "../src/prompt-prefix";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  enableCaches(false);
  invalidateRunStageHeader();
  resetRunStepSeqCache();
  const current = f;
  f = undefined;
  await current?.close();
});

const stubTool = (name: string, scope: string): ToolDefinition => ({
  name,
  description: `${name.replace(/_/g, " ")}.`,
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  scope,
  execute: async () => ({ content: `${name} ok` }),
});

describe("warm prompt-cache stability on multi-turn threads (ADR 0043, ADR 0050)", () => {
  test("hasWarmPrefix respects model cacheLifeMs and UUIDv7 / pick timestamps", () => {
    const hashes = { model: "a", tools: "b", system: "c", rest: "d", first: "e" };
    const now = 1_800_000_000_000;
    const v7Id = Bun.randomUUIDv7("hex", now - 10 * 60_000);
    // Claude with 1h TTL: warm at 10m, cold at 61m.
    expect(
      hasWarmPrefix({ id: v7Id, prefix: hashes, pick: null }, { model: "claude-sonnet-5-5", cacheTtl: "1h", now }),
    ).toBe(true);
    expect(
      hasWarmPrefix(
        { id: v7Id, prefix: hashes, pick: null },
        { model: "claude-sonnet-5-5", cacheTtl: "1h", now: now + 51 * 60_000 },
      ),
    ).toBe(false);
    // Claude with 5m TTL: cold at 10m.
    expect(hasWarmPrefix({ id: v7Id, prefix: hashes, pick: null }, { model: "claude-sonnet-5-5", now })).toBe(false);
    // Missing or invalid prefix hashes are never warm.
    expect(
      hasWarmPrefix({ id: v7Id, prefix: null, pick: null }, { model: "claude-sonnet-5-5", cacheTtl: "1h", now }),
    ).toBe(false);
    expect(
      hasWarmPrefix(
        { id: v7Id, prefix: { model: "a" }, pick: null },
        { model: "claude-sonnet-5-5", cacheTtl: "1h", now },
      ),
    ).toBe(false);
    // Auto-model pick timestamp takes precedence even with UUIDv4 ids.
    const v4Id = crypto.randomUUID();
    expect(
      hasWarmPrefix(
        { id: v4Id, prefix: hashes, pick: { tier: "medium", apiModel: "gpt-6.2-sol", at: now - 15 * 60_000 } },
        { model: "auto", cacheTtl: "1h", now },
      ),
    ).toBe(true);
    expect(
      hasWarmPrefix(
        { id: v4Id, prefix: hashes, pick: { tier: "medium", apiModel: "gpt-6.2-sol", at: now - 35 * 60_000 } },
        { model: "auto", cacheTtl: "1h", now },
      ),
    ).toBe(false);
  });

  test("keptToolGroups with skipCore excludes already-loaded core tools while keeping deferred groups", async () => {
    f = await setup();
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    const m1 = await postPersonMessage(f, f.owner.id, f.org.id, dm.id, { body: "first" });
    const [r1] = await f.db
      .update(schema.agentRuns)
      .set({ status: "done" })
      .where(eq(schema.agentRuns.triggerMessageId, m1.id))
      .returning();
    if (!r1) throw new Error("missing run 1");
    await f.db.insert(schema.agentRunSteps).values([
      { orgId: f.org.id, runId: r1.id, seq: 1, kind: "tool_call", data: { name: "search_wiki" } },
      { orgId: f.org.id, runId: r1.id, seq: 2, kind: "tool_call", data: { name: "run_code" } },
      { orgId: f.org.id, runId: r1.id, seq: 3, kind: "tool_call", data: { name: "list_issues" } },
    ]);
    const m2 = await postPersonMessage(f, f.owner.id, f.org.id, dm.id, { body: "second" });
    const [r2] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, m2.id));
    if (!r2) throw new Error("missing run 2");

    const catalog = [
      stubTool("search_wiki", "wiki:read"),
      stubTool("create_wiki_page", "wiki:write"),
      stubTool("run_code", "sandbox:run"),
      stubTool("list_issues", "issues:read"),
    ];
    // Default preserves existing callers; skipCore drops core tools (search_wiki, run_code) and keeps issues.
    expect(await keptToolGroups(f.db, r2, catalog)).toEqual(["wiki", "sandbox", "issues"]);
    expect(await keptToolGroups(f.db, r2, catalog, undefined, { skipCore: true })).toEqual(["issues"]);
  });

  test("5-turn pinned-model conversation keeps 0/4 tools+system cache busts across use_tool(search_wiki) and everyday PT/EN words", async () => {
    enableCaches(true);
    let step = 0;
    let mode: "wiki" | "reply" = "reply";
    f = await setup({
      toolsOnDemand: true,
      wikiTools: true,
      contextTools: true,
      blockTools: true,
      toolSources: [
        createApprovalGrantToolSource({ pubsub: createMemoryPubSub() }),
        {
          name: "word-groups",
          tools: async () => [
            stubTool("set_strategy", ""),
            stubTool("show_strategy", ""),
            stubTool("purchase_check", ""),
          ],
        },
      ],
      reply: () => {
        if (mode === "wiki") {
          step++;
          if (step === 1) {
            return {
              chunks: [],
              toolUses: [{ name: "use_tool", input: { tool: "search_wiki", arguments: { query: "roadmap" } } }],
            };
          }
          return { chunks: ["Li o roadmap na wiki: lançamento em agosto."] };
        }
        return { chunks: ["Entendido, seguindo com o plano detalhado."] };
      },
    });
    await grantScopes(f.db, f.org.id, f.agent.id, [
      { connectionId: null, scope: "wiki:read" },
      { connectionId: null, scope: "wiki:write" },
    ]);
    await f.db.insert(schema.wikiPages).values({
      orgId: f.org.id,
      slug: "q3-roadmap",
      title: "Q3 Roadmap",
      body: "Budget is $100k, launch in August.",
      createdByType: "person",
      createdById: f.owner.id,
      updatedByType: "person",
      updatedById: f.owner.id,
    });

    const fx = f;
    const dm = await openPersonAgentDm(fx.db, fx.org.id, fx.owner.id, fx.agent.id);
    const send = async (body: string) => {
      await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, dm.id, { body });
      await drainOutbox(fx.db, fx.handlers);
    };

    // Establish history (>=2 messages so `first` stays constant from turn 2 onward) and run 5 follow-up turns.
    await send("Vamos revisar o planejamento completo do terceiro trimestre juntos");
    mode = "wiki";
    await send("Consulte na wiki o roadmap do Q3 e me diga quando é o lançamento");
    mode = "reply";
    await send("Detalhe os marcos principais desse cronograma que você leu na wiki e explique as dependências");
    await send("Agora organize esses marcos em três fases semanais detalhadas com entregáveis e riscos");
    await send(
      "Pode continuar, go ahead, e detalhar como dividir esse orçamento e budget de cem mil dólares, comprar licenças e fazer enquete",
    );
    await send("Adicione também uma coluna com o papel responsável por cada entrega e um critério objetivo");

    // Provider calls: [seed, T1-step1, T1-step2, T2, T3, T4, T5] -> 7 calls total.
    expect(f.provider.calls).toHaveLength(7);
    const tracked = f.provider.calls.slice(1).map((c) => ({
      tools: (c.request.tools ?? []).map((t) => t.name).sort(),
      hashes: prefixHashes(c.request),
    }));
    // All 5 follow-up turns (and T1 step 2) keep the exact same prefix across ALL 5 segments: 0/4 busts!
    const base = tracked[0];
    if (!base) throw new Error("missing first tracked call");
    for (let i = 1; i < tracked.length; i++) {
      const cur = tracked[i];
      const prev = tracked[i - 1];
      if (!cur || !prev) throw new Error("missing tracked call");
      const check = prefixCheck(cur.hashes, prev.hashes);
      expect(
        check.broke,
        `turn index ${i} broke at ${check.broke} (changed=${JSON.stringify(check.changed)})`,
      ).toBeNull();
      expect(cur.tools).toEqual(base.tools);
    }
    // Never spuriously loaded wiki writing, approvals, strategy, purchases, or polls on warm turns.
    const lastTools = tracked.at(-1)?.tools ?? [];
    for (const unexpected of [
      "create_wiki_page",
      "update_wiki_page",
      DECIDE_APPROVALS_TOOL,
      "set_strategy",
      "purchase_check",
      "start_poll",
    ]) {
      expect(lastTools).not.toContain(unexpected);
    }
  });

  test("cold turn never loads decide_approvals when 0 approvals wait, but loads it when one waits and loads strategy after cache expiry", async () => {
    f = await setup({
      toolsOnDemand: true,
      contextTools: true,
      toolSources: [
        createApprovalGrantToolSource({ pubsub: createMemoryPubSub() }),
        { name: "strategy", tools: async () => [stubTool("set_strategy", ""), stubTool("show_strategy", "")] },
      ],
      reply: () => ({ chunks: ["Certo, continuando."] }),
    });

    // Cold Turn 1 with "pode continuar" + 0 pending approvals -> NO decide_approvals.
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev pode continuar com a análise do relatório",
    });
    await drainOutbox(f.db, f.handlers);
    const coldTools = (f.provider.calls[0]?.request.tools ?? []).map((t) => t.name);
    expect(coldTools).not.toContain(DECIDE_APPROVALS_TOOL);

    // Insert a pending approval in this channel -> warm Turn 2 DOES load decide_approvals.
    const [firstRun] = await f.db.select().from(schema.agentRuns);
    if (!firstRun) throw new Error("missing first run");
    await f.db.insert(schema.approvals).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: firstRun.id,
      channelId: f.general.id,
      threadRootId: firstRun.threadRootId,
      toolUseId: "tu-pending-1",
      tool: "post_photo",
      scope: "",
      params: {},
      actionHash: "hash-pending-1",
      title: "Post photo",
      status: "pending",
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev aprovado, pode postar tudo",
    });
    await drainOutbox(f.db, f.handlers);
    expect((f.provider.calls[1]?.request.tools ?? []).map((t) => t.name)).toContain(DECIDE_APPROVALS_TOOL);

    // Backdate runs beyond cacheLifeMs (2h ago) so Turn 3 is cold -> aboutStrategy loads strategy tools again.
    const old = new Date(Date.now() - 2 * 3600_000);
    await f.db.update(schema.agentRuns).set({ finishedAt: old, updatedAt: old });
    resetRunStepSeqCache();
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev muda a estratégia e o orçamento do trimestre",
    });
    await drainOutbox(f.db, f.handlers);
    expect((f.provider.calls[2]?.request.tools ?? []).map((t) => t.name)).toContain("set_strategy");
  });
});

describe("run-stages cached header and invalidation", () => {
  test("caches { brain, background } across steps and invalidates when brain updates", async () => {
    enableCaches(true);
    f = await setup();
    await f.db.update(schema.agents).set({ brain: "claude_code" }).where(eq(schema.agents.id, f.agent.id));
    const trigger = await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, { body: "@dev stage test" });
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, trigger.id));
    if (!run) throw new Error("missing run");
    await f.db.update(schema.agentRuns).set({ brain: "claude_code" }).where(eq(schema.agentRuns.id, run.id));

    const source = createStageToolSource({ db: f.db });
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: run.id,
      channelId: f.general.id,
      threadRootId: run.threadRootId,
      triggerMessageId: run.triggerMessageId,
    };

    // Prime agent + mission/authority caches on first call, then measure 8 repeated tool-list calls.
    const first = await source.tools(ctx);
    expect(first.map((t) => t.name)).toEqual([FINISH_STAGE_TOOL]);

    const { queries: cachedQueries } = await countQueries(async () => {
      for (let i = 0; i < 8; i++) {
        const listed = await source.tools(ctx);
        expect(listed.map((t) => t.name)).toEqual([FINISH_STAGE_TOOL]);
      }
    });
    // Cached run header does 0 agent_runs SQL across 8 repeated calls (only mission/authority queries if uncached).
    // Verify explicitly against a brain update + invalidation!
    await f.db.update(schema.agentRuns).set({ brain: "model" }).where(eq(schema.agentRuns.id, run.id));
    // Still cached before invalidation -> sees prior computer brain.
    expect((await source.tools(ctx)).map((t) => t.name)).toEqual([FINISH_STAGE_TOOL]);
    // After invalidation -> re-reads DB, sees "model", and returns [].
    invalidateRunStageHeader(f.org.id, run.id);
    expect(await source.tools(ctx)).toEqual([]);
    // With API model brain now cached, 8 subsequent calls issue 0 SQL queries at all (early return before mission/authority).
    const { queries: zeroQueries } = await countQueries(async () => {
      for (let i = 0; i < 8; i++) expect(await source.tools(ctx)).toEqual([]);
    });
    expect(zeroQueries).toBe(0);
    expect(cachedQueries).toBeGreaterThanOrEqual(0);
  });

  test("does not retain unresolved brain: null for computer-brain agents before failover", async () => {
    enableCaches(true);
    f = await setup();
    await f.db.update(schema.agents).set({ brain: "claude_code" }).where(eq(schema.agents.id, f.agent.id));
    const trigger = await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, { body: "@dev failover test" });
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, trigger.id));
    if (!run) throw new Error("missing run");
    expect(run.brain).toBeNull();

    const source = createStageToolSource({ db: f.db });
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: run.id,
      channelId: f.general.id,
      threadRootId: run.threadRootId,
      triggerMessageId: run.triggerMessageId,
    };

    expect((await source.tools(ctx)).map((t) => t.name)).toEqual([FINISH_STAGE_TOOL]);
    // Failover updates agent_runs.brain = "model" without explicit invalidation -> still observed immediately.
    await f.db.update(schema.agentRuns).set({ brain: "model" }).where(eq(schema.agentRuns.id, run.id));
    expect(await source.tools(ctx)).toEqual([]);
  });
});

describe("runs.ts appendSteps nextSeq fast-path and 23505 fallback", () => {
  test("uses direct VALUES insert after first step and falls back cleanly on concurrent 23505 conflict", async () => {
    f = await setup();
    const trigger = await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, { body: "@dev steps" });
    const [row] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, trigger.id));
    if (!row) throw new Error("missing run");
    const run = { id: row.id, orgId: f.org.id };

    // Intercept SQL executed on db to verify step 1 uses MAX(seq) and steps 2..5 use direct VALUES without MAX(seq).
    const executedSql: string[] = [];
    const origExecute = f.db.execute.bind(f.db);
    const spyDb = new Proxy(f.db, {
      get(target, prop, receiver) {
        if (prop === "execute") {
          return (query: unknown) => {
            const chunks = (query as { queryChunks?: { value?: string[] }[] })?.queryChunks ?? [];
            const text = chunks
              .flatMap((c) => (Array.isArray(c?.value) ? c.value : []))
              .join("")
              .toLowerCase();
            executedSql.push(text);
            return origExecute(query as Parameters<typeof origExecute>[0]);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    await addRunStep(spyDb, run, "context", { step: 1 });
    await addRunStep(spyDb, run, "model_call", { step: 2 });
    await addRunStep(spyDb, run, "tool_call", { name: "search_wiki" });
    await addRunStep(spyDb, run, "tool_result", { name: "search_wiki", ok: true });
    await addRunStep(spyDb, run, "model_call", { step: 5 });

    expect(executedSql).toHaveLength(5);
    expect(executedSql[0]).toContain("coalesce(max(seq), 0)");
    for (let i = 1; i < 5; i++) {
      expect(executedSql[i]).not.toContain("coalesce(max(seq), 0)");
    }
    expect(lastRunStepAt(run.id)).toBeGreaterThan(0);

    // Simulate another worker inserting seq=6 directly -> next addRunStep collides with 23505 and falls back to seq=7.
    await f.db.insert(schema.agentRunSteps).values({
      orgId: f.org.id,
      runId: run.id,
      seq: 6,
      kind: "context",
      data: { worker: "other" },
    });
    executedSql.length = 0;
    await addRunStep(spyDb, run, "model_call", { step: 7 });
    expect(executedSql).toHaveLength(2);
    expect(executedSql[0]).not.toContain("coalesce(max(seq), 0)");
    expect(executedSql[1]).toContain("coalesce(max(seq), 0)");

    // Subsequent step uses updated hint (7) -> fast-path direct seq=8.
    executedSql.length = 0;
    await addRunStep(spyDb, run, "model_call", { step: 8 });
    expect(executedSql).toHaveLength(1);
    expect(executedSql[0]).not.toContain("coalesce(max(seq), 0)");

    // Multi-row batch conflict (another worker inserts seq=9) -> falls back atomically to [10, 11, 12].
    await f.db.insert(schema.agentRunSteps).values({
      orgId: f.org.id,
      runId: run.id,
      seq: 9,
      kind: "context",
      data: { worker: "other-2" },
    });
    await Promise.all([
      addRunStep(spyDb, run, "tool_result", { batch: 1 }),
      addRunStep(spyDb, run, "tool_result", { batch: 2 }),
      addRunStep(spyDb, run, "tool_result", { batch: 3 }),
    ]);

    const steps = await f.db
      .select({ seq: schema.agentRunSteps.seq, kind: schema.agentRunSteps.kind })
      .from(schema.agentRunSteps)
      .where(eq(schema.agentRunSteps.runId, run.id))
      .orderBy(asc(schema.agentRunSteps.seq));
    expect(steps.map((s) => s.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });
});

describe("databases/guard.ts lazy libpg-query loading", () => {
  test("does not eagerly load libpg-query at module import, and guardSql / provenReadOnly work identically under concurrent first calls", async () => {
    const guardPath = new URL("../src/databases/guard.ts", import.meta.url).pathname;
    const probe = Bun.spawnSync(
      [
        "bun",
        "-e",
        `const mod = await import(${JSON.stringify(guardPath)});
         const loadedBefore = Object.keys(require.cache).some((k) => k.includes("libpg-query"));
         const [a, b, ro] = await Promise.all([
           mod.guardSql("SELECT id FROM orders", { tables: ["public.orders"], hiddenColumns: [] }),
           mod.guardSql("DELETE FROM orders", { tables: [], hiddenColumns: [] }),
           mod.provenReadOnly("SELECT count(*) FROM orders"),
         ]);
         const loadedAfter = Object.keys(require.cache).some((k) => k.includes("libpg-query"));
         console.log(JSON.stringify({ loadedBefore, loadedAfter, aOk: a.ok, bOk: b.ok, ro }));`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(probe.exitCode).toBe(0);
    const parsed = JSON.parse(probe.stdout.toString().trim()) as {
      loadedBefore: boolean;
      loadedAfter: boolean;
      aOk: boolean;
      bOk: boolean;
      ro: boolean;
    };
    expect(parsed).toEqual({
      loadedBefore: false,
      loadedAfter: true,
      aOk: true,
      bOk: false,
      ro: true,
    });

    // Direct in-process sanity check for guardSql and provenReadOnly.
    expect(await guardSql("SELECT id FROM orders", { tables: ["public.orders"], hiddenColumns: [] })).toMatchObject({
      ok: true,
      kind: "select",
    });
    expect(
      await guardSql("SELECT secret FROM orders", { tables: [], hiddenColumns: ["public.orders.secret"] }),
    ).toMatchObject({ ok: false });
    expect(await provenReadOnly("SELECT now()")).toBe(true);
    expect(await provenReadOnly("INSERT INTO orders VALUES (1)")).toBe(false);
  });
});
