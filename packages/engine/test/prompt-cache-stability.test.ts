import { afterEach, describe, expect, test } from "bun:test";
import { and, arrayContained, asc, desc, eq, inArray, isNull, or, schema, sql } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { AUTO_MODEL, createAnthropicProvider, type ModelRequest, systemText } from "@dougbot/providers";
import {
  buildRunContext,
  DIRECTORY_MAX_TOOLS,
  drainOutbox,
  grantScopes,
  openDm,
  postPersonMessage,
  retrieveForRun,
  type ToolSource,
  updateAgent,
} from "../src";
import {
  accessSql,
  accessSubject,
  type ContextItem,
  howToSql,
  howToSubject,
  teamMemorySql,
  teamWideSql,
} from "../src/context/items";
import { injectableChannels } from "../src/search";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

async function anthropicBody(request: ModelRequest): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> = {};
  const fetcher = (async (_url: unknown, init?: RequestInit) => {
    body = JSON.parse(String(init?.body ?? "{}"));
    throw new Error("captured");
  }) as unknown as typeof fetch;
  await createAnthropicProvider({ fetch: fetcher, maxRetries: 0 })
    .stream(request, { apiKey: "k", onDelta: () => {} })
    .catch(() => {});
  return body;
}

function stripCacheControl<T>(obj: T): T {
  if (Array.isArray(obj)) return obj.map(stripCacheControl) as unknown as T;
  if (obj && typeof obj === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === "cache_control") continue;
      out[k] = stripCacheControl(v);
    }
    return out as T;
  }
  return obj;
}

function wireParts(body: Record<string, unknown>) {
  const tools = ((body.tools as Record<string, unknown>[]) ?? []).map((t) => ({
    raw: JSON.stringify(stripCacheControl(t)),
    bp: Boolean(t.cache_control),
  }));
  const system = ((body.system as Record<string, unknown>[]) ?? []).map((s) => ({
    raw: JSON.stringify(stripCacheControl(s)),
    bp: Boolean(s.cache_control),
  }));
  const messages: { raw: string; bp: boolean }[] = [];
  for (const m of (body.messages as { role: string; content: unknown }[]) ?? []) {
    const blocks: Record<string, unknown>[] =
      typeof m.content === "string"
        ? [{ type: "text", text: m.content }]
        : Array.isArray(m.content)
          ? (m.content as Record<string, unknown>[])
          : [];
    for (let i = 0; i < blocks.length; i++) {
      const blk = blocks[i];
      if (!blk) continue;
      messages.push({
        raw: JSON.stringify({ role: m.role, idx: i, blk: stripCacheControl(blk) }),
        bp: Boolean(blk.cache_control),
      });
    }
  }
  const all = [...tools, ...system, ...messages];
  const tail = all.at(-1);
  if (body.cache_control && tail) tail.bp = true;
  return all;
}

function cacheHitPct(prevBody: Record<string, unknown>, currBody: Record<string, unknown>): number {
  if (prevBody.model !== currBody.model) return 0;
  const prev = wireParts(prevBody);
  const curr = wireParts(currBody);
  const total = curr.reduce((n, x) => n + x.raw.length, 0);
  let matched = 0;
  let lastBp = 0;
  const len = Math.min(prev.length, curr.length);
  for (let i = 0; i < len; i++) {
    if (prev[i]?.raw !== curr[i]?.raw) break;
    matched += curr[i]?.raw.length ?? 0;
    if (prev[i]?.bp || curr[i]?.bp) lastBp = matched;
  }
  return total > 0 ? (lastBp / total) * 100 : 0;
}

function largeCatalogSource(): ToolSource {
  return {
    name: "large",
    tools: async () =>
      Array.from({ length: DIRECTORY_MAX_TOOLS + 2 }, (_, i) => ({
        name: `extra_tool_${i}`,
        scope: `extra_${i}:read`,
        description: `Extra tool ${i}.`,
        inputSchema: { type: "object", properties: { id: { type: "string" } } },
        execute: async () => ({ content: "ok" }),
      })),
  };
}

describe("API warm-prefix cache stability under toolsOnDemand", () => {
  test("warm alternating Work / Short-Q preserves byte-identical system, tools, and history prefix (>90% hit); cold Short-Q stays compact with old messages cut", async () => {
    f = await setup({
      toolsOnDemand: true,
      contextTools: true,
      askUser: true,
      askAgent: true,
      react: true,
      followUps: true,
      toolSources: [largeCatalogSource()],
      judge: () => 0,
      reply: () => ({ chunks: ["Ajustado conforme combinado."] }),
    });
    await grantScopes(
      f.db,
      f.org.id,
      f.agent.id,
      Array.from({ length: DIRECTORY_MAX_TOOLS + 2 }, (_, i) => ({ connectionId: null, scope: `extra_${i}:read` })),
    );

    const root = await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, {
      body: "Vamos estruturar a entrega do módulo de faturamento desta semana.",
    });
    await f.db.update(schema.agentRuns).set({ status: "done" });
    const baseTime = Date.now() - 30_000;
    for (let i = 0; i < 12; i++) {
      const body =
        i < 3
          ? `Relatório técnico ${i}: ${"detalhes de arquitetura e latência. ".repeat(70)}`
          : `Contexto ${i} sobre a entrega.`;
      await f.db.insert(schema.messages).values({
        id: `00000000-0000-7000-8000-${(100 + i * 7919).toString(16).padStart(12, "0")}`,
        orgId: f.org.id,
        channelId: f.general.id,
        threadId: root.id,
        authorType: i % 2 === 0 ? "person" : "agent",
        authorUserId: i % 2 === 0 ? f.owner.id : null,
        authorAgentId: i % 2 === 1 ? f.agent.id : null,
        body,
        createdAt: new Date(baseTime + i * 1000),
      });
    }

    const prompts = [
      "@dev prepara o checklist final do deploy da versão 2.4 para quinta às 15h.",
      "@dev qual foi o prazo combinado?",
      "@dev atualiza a seção de rollback do checklist com o plano B.",
      "@dev quem ficou responsável pela validação?",
    ];
    const reqs: ModelRequest[] = [];
    const bodies: Record<string, unknown>[] = [];
    for (const body of prompts) {
      const before = f.provider.calls.length;
      await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, { body, threadId: root.id });
      await drainOutbox(f.db, f.handlers);
      const req = f.provider.calls
        .slice(before)
        .find((c) => (c.request.tools?.length ?? 0) > 0 && c.request.maxTokens > 0)?.request;
      if (!req) throw new Error("expected agent model call");
      reqs.push(req);
      bodies.push(await anthropicBody(req));
    }

    const [t1, t2, t3, t4] = bodies;
    if (!t1 || !t2 || !t3 || !t4) throw new Error("expected 4 turns");

    // Warm follow-ups keep identical tools, system blocks, and >90% prefix cache hit,
    // while still carrying answer-precision reminders in per-turn notes after the cached prefix.
    expect(reqs[1]?.notes?.text ?? "").toContain("A weekday alone gives no calendar date");
    for (const [prev, curr] of [
      [t1, t2],
      [t2, t3],
      [t3, t4],
    ] as const) {
      expect(JSON.stringify(stripCacheControl(curr.tools))).toBe(JSON.stringify(stripCacheControl(prev.tools)));
      expect(JSON.stringify(stripCacheControl(curr.system))).toBe(JSON.stringify(stripCacheControl(prev.system)));
      expect(cacheHitPct(prev, curr)).toBeGreaterThan(90);
    }

    // Expired cache (>1h): next short question returns to compact path without un-truncating old messages.
    await f.db
      .update(schema.agentRuns)
      .set({ finishedAt: new Date(Date.now() - 2 * 60 * 60_000), updatedAt: new Date(Date.now() - 2 * 60 * 60_000) });
    const beforeExpired = f.provider.calls.length;
    await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, {
      body: "@dev qual foi o prazo?",
      threadId: root.id,
    });
    await drainOutbox(f.db, f.handlers);
    const expiredReq = f.provider.calls
      .slice(beforeExpired)
      .find((c) => (c.request.tools?.length ?? 0) > 0 && c.request.maxTokens > 0)?.request;
    if (!expiredReq) throw new Error("expected expired model call");
    const expiredWire = await anthropicBody(expiredReq);
    expect((expiredWire.tools as unknown[]).length).toBeLessThan((t1.tools as unknown[]).length);
    const sys0Expired = String(((expiredWire.system as { text?: string }[]) ?? [])[0]?.text ?? "");
    const sys0Full = String(((t1.system as { text?: string }[]) ?? [])[0]?.text ?? "");
    expect(sys0Expired.length).toBeLessThan(sys0Full.length * 0.4);
    // Even on a cold/expired compact turn, old >1,500-char messages stay truncated (`expand` gated on `granted`).
    expect(JSON.stringify(expiredWire.messages)).toContain("reopens it");
  });

  test("warm DM keeps full cached prefix on short follow-ups; standalone top-level channel question stays compact", async () => {
    f = await setup({
      toolsOnDemand: true,
      contextTools: true,
      askUser: true,
      askAgent: true,
      react: true,
      followUps: true,
      toolSources: [largeCatalogSource()],
      judge: () => 0,
      reply: () => ({ chunks: ["Quinta às 15h."] }),
    });
    await grantScopes(
      f.db,
      f.org.id,
      f.agent.id,
      Array.from({ length: DIRECTORY_MAX_TOOLS + 2 }, (_, i) => ({ connectionId: null, scope: `extra_${i}:read` })),
    );

    const capture = async (channelId: string, body: string) => {
      const before = f.provider.calls.length;
      await postPersonMessage(f, f.owner.id, f.org.id, channelId, { body });
      await drainOutbox(f.db, f.handlers);
      const req = f.provider.calls
        .slice(before)
        .find((c) => (c.request.tools?.length ?? 0) > 0 && c.request.maxTokens > 0)?.request;
      if (!req) throw new Error("expected agent model call");
      return { req, wire: await anthropicBody(req) };
    };

    // DM is a focused 1:1 conversation: a short follow-up after work keeps the warm full prefix (>90% cache hit).
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    const dmWork = await capture(dm.id, "Prepara o cronograma do piloto para quinta às 15h.");
    const dmQuestion = await capture(dm.id, "Qual o prazo? Só o dia e a hora.");
    expect(JSON.stringify(stripCacheControl(dmQuestion.wire.tools))).toBe(
      JSON.stringify(stripCacheControl(dmWork.wire.tools)),
    );
    expect(JSON.stringify(stripCacheControl(dmQuestion.wire.system))).toBe(
      JSON.stringify(stripCacheControl(dmWork.wire.system)),
    );
    expect(cacheHitPct(dmWork.wire, dmQuestion.wire)).toBeGreaterThan(90);
    expect(dmQuestion.req.notes?.text ?? "").toContain("A weekday alone gives no calendar date");

    // Shared channel main timeline: a standalone top-level short question stays compact even right after a full run.
    const chWork = await capture(f.general.id, "@dev Correção do prazo: quinta às 15h.");
    const chQuestion = await capture(f.general.id, "@dev Qual o prazo? Só o dia e a hora.");
    expect((chQuestion.wire.tools as unknown[]).length).toBeLessThan((chWork.wire.tools as unknown[]).length);
    const chSysQ = String(((chQuestion.wire.system as { text?: string }[]) ?? [])[0]?.text ?? "");
    const chSysWork = String(((chWork.wire.system as { text?: string }[]) ?? [])[0]?.text ?? "");
    expect(chSysQ.length).toBeLessThan(chSysWork.length * 0.4);
    expect(chQuestion.req.notes?.text ?? "").toContain("A weekday alone gives no calendar date");
  });

  test("Automático keeps warm medium model on short follow-ups while cold short questions still take small tier", async () => {
    f = await setup({
      toolsOnDemand: true,
      contextTools: true,
      askUser: true,
      react: true,
      toolSources: [largeCatalogSource()],
      judge: (kind, id) => (kind === "auto_model" ? (id === "tier" ? "medium" : "medium") : 0),
      reply: () => ({ chunks: ["Ok."] }),
    });
    await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: AUTO_MODEL });
    await grantScopes(
      f.db,
      f.org.id,
      f.agent.id,
      Array.from({ length: DIRECTORY_MAX_TOOLS + 2 }, (_, i) => ({ connectionId: null, scope: `extra_${i}:read` })),
    );

    // Cold short question in thread A: fast small tier + compact prompt.
    const coldThread = await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, {
      body: "Thread fria para pergunta simples.",
    });
    await f.db.update(schema.agentRuns).set({ status: "done" });
    await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, {
      body: "@dev qual é a capital da França?",
      threadId: coldThread.id,
    });
    await drainOutbox(f.db, f.handlers);
    const coldCall = f.provider.calls.at(-1)?.request;
    expect(coldCall?.model).toBe("claude-haiku-5-5");
    expect(systemText(coldCall?.system ?? "").length).toBeLessThan(5_000);

    // Warm medium thread B: Work -> Short-Q stays on claude-sonnet-5-6 with >90% cache hit.
    const warmThread = await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, {
      body: "Thread quente do módulo financeiro.",
    });
    await f.db.update(schema.agentRuns).set({ status: "done" });
    const beforeWork = f.provider.calls.length;
    await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, {
      body: "@dev prepara o plano de migração do faturamento.",
      threadId: warmThread.id,
    });
    await drainOutbox(f.db, f.handlers);
    const workReq = f.provider.calls.slice(beforeWork).find((c) => c.request.maxTokens > 0)?.request;

    const beforeShort = f.provider.calls.length;
    await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, {
      body: "@dev qual foi o prazo?",
      threadId: warmThread.id,
    });
    await drainOutbox(f.db, f.handlers);
    const shortReq = f.provider.calls.slice(beforeShort).find((c) => c.request.maxTokens > 0)?.request;

    if (!workReq || !shortReq) throw new Error("expected work and short requests");
    expect(workReq.model).toBe("claude-sonnet-5-6");
    expect(shortReq.model).toBe("claude-sonnet-5-6");
    expect(shortReq.effort).toBe("low");
    const [workWire, shortWire] = await Promise.all([anthropicBody(workReq), anthropicBody(shortReq)]);
    expect(cacheHitPct(workWire, shortWire)).toBeGreaterThan(90);
  });
});

describe("conversation history sliding window anchor stability", () => {
  test("active channel thread anchors truncated `before` messages instead of shifting every run", async () => {
    f = await setup({ contextTools: true });
    const baseTime = Date.now() - 200_000;
    // 20 prior channel messages (< maxMessages-1 = 29), with anchors at indices 0, 5, 10, 15.
    for (let i = 0; i < 20; i++) {
      // Force exact mod-5 anchor ids at i = 0, 5, 10, 15.
      const suffix = i % 5 === 0 ? (i * 5).toString(16).padStart(6, "0") : (i * 5 + 1).toString(16).padStart(6, "0");
      await f.db.insert(schema.messages).values({
        id: `00000000-0000-7000-8000-000000${suffix}`,
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: `prior-${i}`,
        createdAt: new Date(baseTime + i * 1000),
      });
    }
    const rootId = "00000000-0000-7000-8000-0000000000ff";
    await f.db.insert(schema.messages).values({
      id: rootId,
      orgId: f.org.id,
      channelId: f.general.id,
      authorType: "person",
      authorUserId: f.owner.id,
      body: "thread-root",
      createdAt: new Date(baseTime + 25_000),
    });

    const firstLines: string[] = [];
    for (let r = 0; r < 22; r++) {
      const id = `00000000-0000-7000-8000-000001${(r * 5 + 1).toString(16).padStart(6, "0")}`;
      await f.db.insert(schema.messages).values({
        id,
        orgId: f.org.id,
        channelId: f.general.id,
        threadId: rootId,
        authorType: r % 2 === 0 ? "person" : "agent",
        authorUserId: r % 2 === 0 ? f.owner.id : null,
        authorAgentId: r % 2 === 1 ? f.agent.id : null,
        body: `reply-${r}`,
        createdAt: new Date(baseTime + 30_000 + r * 1000),
      });
      if (r >= 13 && r % 2 === 1) {
        const trigger = await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, {
          body: `@dev check ${r}`,
          threadId: rootId,
        });
        const [run] = await f.db
          .select()
          .from(schema.agentRuns)
          .where(eq(schema.agentRuns.triggerMessageId, trigger.id));
        if (!run) throw new Error("missing run");
        await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, run.id));
        const ctx = await buildRunContext(f.db, run, f.agent, { maxMessages: 30 });
        expect(ctx.stats.historyMessages).toBeLessThanOrEqual(30);
        const firstMsg = String(ctx.messages[0]?.content ?? "").split("\n")[0] ?? "";
        firstLines.push(firstMsg);
        expect(JSON.stringify(ctx.messages)).toContain("thread-root");
      }
    }
    // Consecutive runs share anchored starts rather than shifting on every single run.
    const unchanged = firstLines.filter((line, i) => i > 0 && line === firstLines[i - 1]).length;
    expect(unchanged).toBeGreaterThanOrEqual(2);
  });

  test("long thread (>30 replies) anchors thread window, keeps root and stats.truncated, and stabilizes history prefix", async () => {
    f = await setup({ contextTools: true });
    const baseTime = Date.now() - 300_000;
    const rootId = "00000000-0000-7000-8000-0000000000fe";
    await f.db.insert(schema.messages).values({
      id: rootId,
      orgId: f.org.id,
      channelId: f.general.id,
      authorType: "person",
      authorUserId: f.owner.id,
      body: "long-thread-root",
      createdAt: new Date(baseTime),
    });
    // 32 initial replies with anchors every 5 messages (r = 0, 5, 10, 15, 20, 25, 30).
    for (let r = 0; r < 32; r++) {
      const suffix = r % 5 === 0 ? (r * 5).toString(16).padStart(6, "0") : (r * 5 + 1).toString(16).padStart(6, "0");
      await f.db.insert(schema.messages).values({
        id: `00000000-0000-7000-8000-000002${suffix}`,
        orgId: f.org.id,
        channelId: f.general.id,
        threadId: rootId,
        authorType: r % 2 === 0 ? "person" : "agent",
        authorUserId: r % 2 === 0 ? f.owner.id : null,
        authorAgentId: r % 2 === 1 ? f.agent.id : null,
        body: `reply-${r}`,
        createdAt: new Date(baseTime + (r + 1) * 1000),
      });
    }

    const snapshots: { firstPair: string; truncated: boolean; threadMessages: number }[] = [];
    for (let step = 0; step < 9; step++) {
      const trigger = await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, {
        body: `@dev follow-up ${step}`,
        threadId: rootId,
      });
      const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, trigger.id));
      if (!run) throw new Error("missing run");
      await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, run.id));
      const ctx = await buildRunContext(f.db, run, f.agent, { maxMessages: 30 });
      // Root always stays first, history stays within maxMessages + 1 (root + up to maxMessages thread replies).
      expect(String(ctx.messages[0]?.content ?? "")).toContain("long-thread-root");
      expect(ctx.stats.truncated).toBe(true);
      expect(ctx.stats.threadMessages).toBe(30);
      expect(ctx.stats.firstShownAt).not.toBeNull();
      const firstPair = JSON.stringify(ctx.messages.slice(0, 2));
      snapshots.push({ firstPair, truncated: ctx.stats.truncated, threadMessages: ctx.stats.threadMessages });

      // Simulate agent reply between runs (2 messages per turn, as in real chat).
      const replyNum = 32 + step * 2 + 1;
      const suffix =
        replyNum % 5 === 0
          ? (replyNum * 5).toString(16).padStart(6, "0")
          : (replyNum * 5 + 1).toString(16).padStart(6, "0");
      await f.db.insert(schema.messages).values({
        id: `00000000-0000-7000-8000-000003${suffix}`,
        orgId: f.org.id,
        channelId: f.general.id,
        threadId: rootId,
        authorType: "agent",
        authorAgentId: f.agent.id,
        body: `agent-reply-${step}`,
        createdAt: new Date(Date.now() + step * 10 + 1),
      });
    }

    const stablePairs = snapshots.filter((s, i) => i > 0 && s.firstPair === snapshots[i - 1]?.firstPair).length;
    expect(stablePairs).toBeGreaterThanOrEqual(4);
  });
});

describe("retrieveForRun CTE consolidation", () => {
  test("exact output parity across all 8 buckets in <= 2 context_items queries", async () => {
    f = await setup({ contextTools: true });
    const { contextItems } = schema;
    const baseTime = Date.parse("2026-11-10T12:00:00Z");
    const otherChannel = crypto.randomUUID();
    const otherPerson = crypto.randomUUID();
    const rows: (typeof contextItems.$inferInsert)[] = [
      // 1. pinned
      {
        orgId: f.org.id,
        kind: "fact",
        scopeType: "org",
        subjectKey: "pinned_a",
        title: "Pinned A",
        content: "Always deploy on Tuesdays.",
        channelIds: [f.general.id],
        pinned: true,
        createdAt: new Date(baseTime + 1_000),
        updatedAt: new Date(baseTime + 1_000),
      },
      // 2. holders (accessSql)
      {
        orgId: f.org.id,
        kind: "fact",
        scopeType: "org",
        agentId: null,
        subjectKey: accessSubject("aws"),
        title: "AWS Access",
        content: "Ana holds production AWS credentials.",
        channelIds: [f.general.id],
        createdAt: new Date(baseTime + 2_000),
        updatedAt: new Date(baseTime + 2_000),
      },
      // 3. said (person-created high-trust agent preference)
      {
        orgId: f.org.id,
        kind: "preference",
        scopeType: "agent",
        agentId: f.agent.id,
        subjectKey: "said_concise",
        title: "Be concise",
        content: "Keep updates under three bullets.",
        channelIds: [f.general.id],
        createdByKind: "person",
        createdById: f.owner.id,
        trust: "high",
        evidence: [{ type: "human", ref: "m1", at: new Date(baseTime + 3_000).toISOString() }],
        createdAt: new Date(baseTime + 3_000),
        updatedAt: new Date(baseTime + 3_000),
      },
      // 4. personal (scopeType = person for requester) + another person's (must be excluded)
      {
        orgId: f.org.id,
        kind: "preference",
        scopeType: "person",
        scopeId: f.owner.id,
        subjectKey: "owner_pref",
        title: "Owner preference",
        content: "Prefers Portuguese summaries.",
        channelIds: [f.general.id],
        relevance: 0.9,
        createdAt: new Date(baseTime + 4_000),
        updatedAt: new Date(baseTime + 4_000),
      },
      {
        orgId: f.org.id,
        kind: "preference",
        scopeType: "person",
        scopeId: otherPerson,
        subjectKey: "other_person_pref",
        title: "Other preference",
        content: "Must not leak to owner.",
        channelIds: [f.general.id],
        relevance: 0.95,
        createdAt: new Date(baseTime + 4_500),
        updatedAt: new Date(baseTime + 4_500),
      },
      // 5. often & 7. own (agent's own non-howto items) + a howto (excluded from often/own)
      {
        orgId: f.org.id,
        kind: "lesson",
        scopeType: "agent",
        agentId: f.agent.id,
        subjectKey: "lesson_ci",
        title: "CI Lesson",
        content: "Run migrations before starting tests.",
        channelIds: [f.general.id],
        useCount: 12,
        verified: true,
        relevance: 0.85,
        createdAt: new Date(baseTime + 5_000),
        updatedAt: new Date(baseTime + 5_000),
      },
      {
        orgId: f.org.id,
        kind: "lesson",
        scopeType: "agent",
        agentId: f.agent.id,
        subjectKey: "lesson_cache",
        title: "Cache Lesson",
        content: "Keep stable tools first for prompt caching.",
        channelIds: [f.general.id],
        useCount: 4,
        verified: false,
        relevance: 0.6,
        createdAt: new Date(baseTime + 5_500),
        updatedAt: new Date(baseTime + 5_500),
      },
      {
        orgId: f.org.id,
        kind: "note",
        scopeType: "agent",
        agentId: f.agent.id,
        subjectKey: howToSubject("release"),
        title: "Release howto",
        content: "Tag and push release branch.",
        channelIds: [f.general.id],
        useCount: 50,
        createdAt: new Date(baseTime + 6_000),
        updatedAt: new Date(baseTime + 6_000),
      },
      // 6. team (channel-specific rule & preference — rule is excluded from `base`, must still appear via team bucket!)
      {
        orgId: f.org.id,
        kind: "rule",
        scopeType: "channel",
        scopeId: f.general.id,
        agentId: null,
        subjectKey: "channel_rule",
        title: "Channel rule",
        content: "Always link the Jira ticket in #general.",
        channelIds: [f.general.id],
        createdByKind: "person",
        createdById: f.owner.id,
        evidence: [{ type: "human", ref: "m2", at: new Date(baseTime + 7_000).toISOString() }],
        createdAt: new Date(baseTime + 7_000),
        updatedAt: new Date(baseTime + 7_000),
      },
      // 8. essential (for reviewActive = true)
      {
        orgId: f.org.id,
        kind: "lesson",
        scopeType: "agent",
        agentId: f.agent.id,
        subjectKey: "essential_sec",
        title: "Essential Security",
        content: "Never log bearer tokens in audit output.",
        channelIds: [f.general.id],
        inclusion: "essential",
        createdAt: new Date(baseTime + 8_000),
        updatedAt: new Date(baseTime + 8_000),
      },
      // Excluded rows: other channel, superseded, team-wide (empty channelIds)
      {
        orgId: f.org.id,
        kind: "fact",
        scopeType: "channel",
        subjectKey: "private_other_channel",
        title: "Secret",
        content: "Must not leak from other channel.",
        channelIds: [otherChannel],
        pinned: true,
        createdAt: new Date(baseTime + 9_000),
        updatedAt: new Date(baseTime + 9_000),
      },
      {
        orgId: f.org.id,
        kind: "rule",
        scopeType: "org",
        agentId: null,
        subjectKey: "team_wide_rule",
        title: "Workspace wide",
        content: "Handled by teamMemoryForPrompt, not retrieveForRun.",
        channelIds: [],
        createdByKind: "person",
        createdById: f.owner.id,
        createdAt: new Date(baseTime + 9_500),
        updatedAt: new Date(baseTime + 9_500),
      },
    ];
    await f.db.insert(contextItems).values(rows);

    // Reference 8-query fetch for exact parity check.
    const allowed = await injectableChannels(f.db, f.org.id, f.agent.id, f.general.id);
    const people = [f.owner.id];
    const base = and(
      eq(contextItems.orgId, f.org.id),
      eq(contextItems.status, "active"),
      isNull(contextItems.supersededBy),
      arrayContained(contextItems.channelIds, allowed),
      or(isNull(contextItems.agentId), eq(contextItems.agentId, f.agent.id)),
      sql`${contextItems.kind} <> 'rule'`,
      isNull(contextItems.strategy),
      sql`not ${teamWideSql()}`,
      or(sql`${contextItems.scopeType} <> 'person'`, inArray(contextItems.scopeId, people)),
    );
    const freshness = sql`0.7 * ${contextItems.relevance} + 0.3 * exp(-extract(epoch from now() - ${contextItems.updatedAt}) / 2592000.0)`;
    const refBuckets = async (withOwn: boolean, reviewActive: boolean) =>
      Promise.all([
        f.db
          .select()
          .from(contextItems)
          .where(and(base, eq(contextItems.pinned, true)))
          .orderBy(desc(contextItems.updatedAt))
          .limit(20),
        f.db.select().from(contextItems).where(and(base, accessSql())).orderBy(desc(contextItems.updatedAt)).limit(10),
        f.db
          .select()
          .from(contextItems)
          .where(
            and(
              base,
              eq(contextItems.agentId, f.agent.id),
              eq(contextItems.kind, "preference"),
              eq(contextItems.createdByKind, "person"),
              eq(contextItems.trust, "high"),
            ),
          )
          .orderBy(desc(contextItems.updatedAt))
          .limit(10),
        f.db
          .select()
          .from(contextItems)
          .where(and(base, eq(contextItems.scopeType, "person")))
          .orderBy(desc(freshness))
          .limit(5),
        f.db
          .select()
          .from(contextItems)
          .where(and(base, eq(contextItems.agentId, f.agent.id), sql`not ${howToSql()}`))
          .orderBy(desc(contextItems.useCount), desc(freshness))
          .limit(15),
        f.db
          .select()
          .from(contextItems)
          .where(
            and(
              eq(contextItems.orgId, f.org.id),
              eq(contextItems.status, "active"),
              isNull(contextItems.supersededBy),
              teamMemorySql(),
              inArray(contextItems.kind, ["rule", "preference"]),
              sql`${contextItems.channelIds} = array[${f.general.id}]::uuid[]`,
            ),
          )
          .orderBy(asc(contextItems.createdAt))
          .limit(10),
        withOwn && !reviewActive
          ? f.db
              .select()
              .from(contextItems)
              .where(and(base, eq(contextItems.agentId, f.agent.id), sql`not ${howToSql()}`))
              .orderBy(desc(contextItems.verified), desc(freshness))
              .limit(15)
          : Promise.resolve([] as ContextItem[]),
        reviewActive
          ? f.db
              .select()
              .from(contextItems)
              .where(and(base, eq(contextItems.agentId, f.agent.id), eq(contextItems.inclusion, "essential")))
              .orderBy(desc(contextItems.pinned), desc(contextItems.updatedAt))
              .limit(100)
          : Promise.resolve([] as ContextItem[]),
      ]);

    for (const mode of [
      { withOwn: true, reviewActive: false },
      { withOwn: false, reviewActive: true },
      { withOwn: false, reviewActive: false },
    ]) {
      let result!: Awaited<ReturnType<typeof retrieveForRun>>;
      const stmts = await statementsDuring(async () => {
        result = await retrieveForRun(f.context, {
          orgId: f.org.id,
          agentId: f.agent.id,
          channelId: f.general.id,
          text: "",
          personIds: people,
          withOwn: mode.withOwn,
          reviewActive: mode.reviewActive,
        });
      });
      const contextItemQueries = stmts.filter((s) => s.includes("context_items"));
      expect(contextItemQueries.length).toBeLessThanOrEqual(2);

      const [pinned, holders, said, personal, often, team, own, essential] = await refBuckets(
        mode.withOwn,
        mode.reviewActive,
      );
      const expectedIds = [
        ...new Set([...team, ...essential, ...pinned, ...personal, ...said, ...own, ...holders].map((i) => i.id)),
      ];
      expect(result.itemIds).toEqual(expectedIds);
      expect(result.text).toContain("Always deploy on Tuesdays.");
      expect(result.text).toContain("Ana holds production AWS credentials.");
      expect(result.text).toContain("Keep updates under three bullets.");
      expect(result.text).toContain("Prefers Portuguese summaries.");
      expect(result.text).toContain("Always link the Jira ticket in #general.");
      expect(result.text).not.toContain("Must not leak");
      if (mode.reviewActive) expect(result.text).toContain("Never log bearer tokens in audit output.");
      if (mode.withOwn) expect(result.text).toContain("Run migrations before starting tests.");
      if (!mode.withOwn && !mode.reviewActive) {
        expect(often.some((i) => i.title === "CI Lesson")).toBe(true);
        expect(result.text).toContain("Also in your memory, open with expand:");
        expect(result.text).toContain("CI Lesson");
        expect(result.text).not.toContain("Release howto");
      }
    }
  });
});

describe("gateway promptChars single computation", () => {
  test("ModelGateway.stream computes prompt estimate once and preserves exact budget reservation", async () => {
    f = await setup({ reply: () => ({ chunks: ["ok"] }) });
    let contentReads = 0;
    const message = {
      role: "user" as const,
      get content() {
        contentReads++;
        return [
          {
            type: "tool_result" as const,
            toolUseId: "tu_1",
            content: "Done",
            images: [{ mediaType: "image/png", data: "Z".repeat(50_000) }],
          },
        ];
      },
    };
    // Provider stub does not read request.messages so only gateway promptChars touches `message.content`.
    const origStream = f.provider.stream.bind(f.provider);
    f.provider.stream = async (_req, opts) => {
      opts.onDelta("ok");
      return {
        text: "ok",
        content: [{ type: "text", text: "ok" }],
        model: "claude-sonnet-5-5",
        stopReason: "end_turn",
        usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };
    try {
      const result = await f.gateway.stream({
        orgId: f.org.id,
        agentId: f.agent.id,
        system: "System instructions",
        messages: [message],
        maxTokens: 200,
        personWaiting: true,
        onDelta: () => {},
      });
      expect(result.text).toBe("ok");
      // Before optimization, gateway.stream + holdCaps each called promptChars (2 reads each -> 4 property reads).
      // With a single promptChars call, `m.content` is read only twice (typeof check + blocksChars arg) for 1 pass.
      expect(contentReads).toBe(2);
    } finally {
      f.provider.stream = origStream;
    }
  });
});
