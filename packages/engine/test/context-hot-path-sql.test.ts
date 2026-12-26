import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, desc, eq, isNull, ne, or, schema, sql } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { systemText } from "@dougbot/providers";
import {
  addChannelMember,
  addRunStep,
  buildRunContext,
  comesBackHere,
  createChannel,
  enableCaches,
  findConversationPortalCards,
  insertMessage,
  openDm,
  postPersonMessage,
  startSession,
  stopChecksSettled,
  wakesLater,
} from "../src";
import { ACTION_RUN_WINDOW } from "../src/context";
import { postedBySql } from "../src/message-place";
import { runReadOutside } from "../src/outside";
import { alongsideHere, siblingRuns } from "../src/parallel-work";
import { othersHere, takeInbox } from "../src/run-inbox";
import { isPanelSession, mainTimelineSql, orgHasPanelSessions } from "../src/run-scope";
import { type Fixture, setup } from "./fixtures";

setDefaultTimeout(30_000);

let f: Fixture | undefined;
afterEach(async () => {
  enableCaches(false);
  const current = f;
  f = undefined;
  await current?.close();
});

const deps = () => {
  if (!f) throw new Error("missing fixture");
  return { db: f.db, pubsub: f.pubsub };
};

describe("buildRunContext top-level history UNION ALL & panelSessions org guard", () => {
  test("exact ordering parity with legacy CASE/boolean ORDER BY across mixed thread replies, surrounding chat, and microsecond ties", async () => {
    f = await setup();
    const { db, org, owner, general, agent } = f;
    const base = new Date("2026-06-15T12:00:00.000Z");

    // Populate older top-level messages and replies under an earlier message.
    const earlierRoot = await postPersonMessage(deps(), owner.id, org.id, general.id, { body: "earlier-root" });
    await postPersonMessage(deps(), owner.id, org.id, general.id, {
      body: "earlier-reply-1",
      threadId: earlierRoot.id,
    });
    for (let i = 0; i < 12; i++) {
      await postPersonMessage(deps(), owner.id, org.id, general.id, { body: `chatter-${i}` });
    }
    const trigger = await postPersonMessage(deps(), owner.id, org.id, general.id, { body: "@dev root-trigger" });
    const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, trigger.id));
    if (!run) throw new Error("missing run");

    // Add 3 replies directly under trigger with timestamps at/before trigger (same microsecond tie!) to exercise both branches.
    const replies: string[] = [];
    for (let i = 0; i < 3; i++) {
      const m = await insertMessage(db, {
        orgId: org.id,
        channelId: general.id,
        threadId: trigger.id,
        author: { type: "person", userId: owner.id },
        body: `trigger-reply-${i}`,
      });
      replies.push(m.id);
    }
    // Place two trigger replies on the exact same microsecond to verify DB-level `(created_at DESC, id DESC)` tie-breaking.
    await db
      .update(schema.messages)
      .set({ createdAt: sql`${base.toISOString()}::timestamptz + interval '500 microseconds'` })
      .where(eq(schema.messages.id, replies[0] as string));
    await db
      .update(schema.messages)
      .set({ createdAt: sql`${base.toISOString()}::timestamptz + interval '500 microseconds'` })
      .where(eq(schema.messages.id, replies[1] as string));
    await db
      .update(schema.messages)
      .set({ createdAt: sql`${base.toISOString()}::timestamptz + interval '400 microseconds'` })
      .where(eq(schema.messages.id, replies[2] as string));

    const [freshTrigger] = await db.select().from(schema.messages).where(eq(schema.messages.id, trigger.id));
    if (!freshTrigger) throw new Error("missing trigger row");

    // Compare against the exact legacy single-query semantics for several maxMessages caps.
    for (const maxMessages of [2, 5, 10, 40]) {
      const scope = and(
        eq(schema.messages.orgId, run.orgId),
        eq(schema.messages.channelId, run.channelId),
        isNull(schema.messages.deletedAt),
      );
      const upToTrigger = postedBySql(schema.messages, freshTrigger);
      const surroundingChat = and(
        sql`${schema.messages.threadId} is distinct from ${run.threadRootId}::uuid`,
        mainTimelineSql(true),
      );
      const legacyRows = await db
        .select()
        .from(schema.messages)
        .where(
          and(
            scope,
            upToTrigger,
            ne(schema.messages.id, run.threadRootId),
            or(eq(schema.messages.threadId, run.threadRootId), surroundingChat),
          ),
        )
        .orderBy(
          sql`(${schema.messages.threadId} is not distinct from ${run.threadRootId}::uuid) desc`,
          desc(schema.messages.createdAt),
          desc(schema.messages.id),
        )
        .limit(maxMessages);
      const legacyThread: typeof legacyRows = [];
      const legacyBefore: typeof legacyRows = [];
      const beforeCap = Math.max(1, maxMessages - 1);
      for (const row of legacyRows) {
        if (row.threadId === run.threadRootId) legacyThread.push(row);
        else if (legacyBefore.length < beforeCap) legacyBefore.push(row);
      }
      legacyBefore.splice(Math.max(0, maxMessages - legacyThread.length - 1));
      const expectedBodies = [
        ...legacyBefore.reverse().map((m) => m.body),
        freshTrigger.body,
        ...legacyThread.reverse().map((m) => m.body),
      ];

      const ctx = await buildRunContext(db, run, agent, { maxMessages, trigger: freshTrigger });
      const actualText = ctx.messages.map((m) => String(m.content)).join("\n");
      for (const body of expectedBodies) {
        expect(actualText, `maxMessages=${maxMessages} missing ${body}`).toContain(body);
      }
      // Verify chronological order of every expected body matches legacy order.
      let cursor = -1;
      for (const body of expectedBodies) {
        const idx = actualText.indexOf(body, cursor + 1);
        expect(idx, `maxMessages=${maxMessages} order mismatch for ${body}`).toBeGreaterThan(cursor);
        cursor = idx;
      }
    }
  });

  test("panelSessions org guard skips panelSessionRootSql on warm cache and invalidates immediately when a panel session is created", async () => {
    f = await setup();
    const { db, org, owner, general, agent } = f;
    enableCaches(true);

    const first = await postPersonMessage(deps(), owner.id, org.id, general.id, { body: "@dev hello world" });
    const [firstRun] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, first.id));
    if (!firstRun) throw new Error("missing first run");

    // Warm org-resource cache (`panelSessions` -> false).
    expect(await orgHasPanelSessions(db, org.id)).toBe(false);

    // Build context on warm cache: ZERO `panelSession` probes or subqueries in SQL.
    const warmSql = await statementsDuring(() => buildRunContext(db, firstRun, agent, { maxMessages: 30 }));
    expect(warmSql.some((s) => s.includes("panelSession"))).toBe(false);
    await db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, firstRun.id));

    // Start a real panel session: `insertMessageWithRuns` must invalidate `panelSessions`.
    const panel = await postPersonMessage(deps(), owner.id, org.id, general.id, {
      body: "@dev SECRET_PANEL_ROOT",
      fromBrowser: true,
      tabLink: "0b6f8f9e-1c1a-4f7e-9a39-6f2a3c1d0a01",
      panelSession: true,
    });
    expect(isPanelSession(panel.meta)).toBe(true);
    await postPersonMessage(deps(), owner.id, org.id, general.id, {
      body: "@dev SECRET_PANEL_REPLY",
      threadId: panel.id,
      fromBrowser: true,
      tabLink: "0b6f8f9e-1c1a-4f7e-9a39-6f2a3c1d0a01",
    });

    expect(await orgHasPanelSessions(db, org.id)).toBe(true);

    // Main timeline run must NEVER see the panel session root or its reply.
    const nextMain = await postPersonMessage(deps(), owner.id, org.id, general.id, { body: "@dev main question" });
    const [mainRun] = await db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.triggerMessageId, nextMain.id));
    if (!mainRun) throw new Error("missing main run");
    const mainCtx = JSON.stringify(await buildRunContext(db, mainRun, agent, { maxMessages: 30 }));
    expect(mainCtx).toContain("hello world");
    expect(mainCtx).toContain("main question");
    expect(mainCtx).not.toContain("SECRET_PANEL_ROOT");
    expect(mainCtx).not.toContain("SECRET_PANEL_REPLY");

    // Panel session run must see ONLY its own panel thread, never main timeline.
    const [panelRun] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, panel.id));
    if (!panelRun) throw new Error("missing panel run");
    const panelCtx = JSON.stringify(await buildRunContext(db, panelRun, agent, { maxMessages: 30 }));
    expect(panelCtx).toContain("SECRET_PANEL_ROOT");
    expect(panelCtx).not.toContain("hello world");
    expect(panelCtx).not.toContain("main question");
  });
});

describe("buildRunContext actionRows bounded CTE & widen fallback parity", () => {
  test("widen fallback recovers older channel actions even when >50 newer channel runs had 0 tool calls", async () => {
    f = await setup();
    const { db, org, owner, general, agent } = f;
    const base = Date.now() - 3 * 60 * 60_000;

    // Older run #0 with a real tool_result step in #general.
    const oldMsg = await insertMessage(db, {
      orgId: org.id,
      channelId: general.id,
      author: { type: "person", userId: owner.id },
      body: "run old action",
    });
    const [oldRun] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: oldMsg.id,
        triggerMessageId: oldMsg.id,
        trigger: "mention",
        hop: 1,
        status: "done",
        createdAt: new Date(base),
      })
      .returning();
    if (!oldRun) throw new Error("missing oldRun");
    await addRunStep(db, oldRun, "tool_result", {
      toolUseId: "tu-old-here",
      name: "deploy_release",
      content: "DEPLOYED_OLD_V1_BEFORE_55_EMPTY_RUNS",
      isError: false,
    });

    // Insert 55 newer chat-only runs in #general with ZERO tool_result steps (> ACTION_RUN_WINDOW = 50).
    const emptyCount = ACTION_RUN_WINDOW + 5;
    for (let i = 1; i <= emptyCount; i++) {
      const m = await insertMessage(db, {
        orgId: org.id,
        channelId: general.id,
        author: { type: "person", userId: owner.id },
        body: `chat only ${i}`,
      });
      await db.insert(schema.agentRuns).values({
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: m.id,
        triggerMessageId: m.id,
        trigger: "mention",
        hop: 1,
        status: "done",
        createdAt: new Date(base + i * 1000),
      });
    }

    // Current run in #general must trigger widen fallback and still include oldRun's action.
    const currentMsg = await postPersonMessage(deps(), owner.id, org.id, general.id, { body: "@dev what happened?" });
    const [currentRun] = await db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.triggerMessageId, currentMsg.id));
    if (!currentRun) throw new Error("missing currentRun");

    const ctx = await buildRunContext(db, currentRun, agent, { maxMessages: 30 });
    const sys = systemText(ctx.system);
    expect(sys).toContain("DEPLOYED_OLD_V1_BEFORE_55_EMPTY_RUNS");
  });

  test("widen fallback recovers older elsewhere actions when >50 newer elsewhere runs had only quiet/error/empty tool calls", async () => {
    f = await setup();
    const { db, org, owner, general, agent } = f;
    const other = await createChannel(db, owner.id, org.id, { name: "ops", visibility: "public" });
    await addChannelMember(db, owner.id, org.id, other.id, { agentId: agent.id });
    const base = Date.now() - 2 * 60 * 60_000;

    // Older run in #ops with a real non-quiet, non-error tool_result.
    const oldElsewhereMsg = await insertMessage(db, {
      orgId: org.id,
      channelId: other.id,
      author: { type: "person", userId: owner.id },
      body: "old ops work",
    });
    const [oldElsewhereRun] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: other.id,
        threadRootId: oldElsewhereMsg.id,
        triggerMessageId: oldElsewhereMsg.id,
        trigger: "mention",
        hop: 1,
        status: "done",
        createdAt: new Date(base),
      })
      .returning();
    if (!oldElsewhereRun) throw new Error("missing oldElsewhereRun");
    await addRunStep(db, oldElsewhereRun, "tool_result", {
      toolUseId: "tu-old-elsewhere",
      name: "restart_worker",
      content: "RESTARTED_OPS_WORKER_BEFORE_55_NOISY_RUNS",
      isError: false,
    });

    // 55 newer runs in #ops with either 0 steps or errored steps (filtered out in elsewhere branch).
    const emptyCount = ACTION_RUN_WINDOW + 5;
    for (let i = 1; i <= emptyCount; i++) {
      const m = await insertMessage(db, {
        orgId: org.id,
        channelId: other.id,
        author: { type: "person", userId: owner.id },
        body: `ops ping ${i}`,
      });
      const [r] = await db
        .insert(schema.agentRuns)
        .values({
          orgId: org.id,
          agentId: agent.id,
          channelId: other.id,
          threadRootId: m.id,
          triggerMessageId: m.id,
          trigger: "mention",
          hop: 1,
          status: "done",
          createdAt: new Date(base + i * 1000),
        })
        .returning();
      if (r && i % 5 === 0) {
        await addRunStep(db, r, "tool_result", {
          toolUseId: `tu-err-${i}`,
          name: "check_health",
          content: "transient error",
          isError: true,
        });
      }
    }

    const currentMsg = await postPersonMessage(deps(), owner.id, org.id, general.id, { body: "@dev status?" });
    const [currentRun] = await db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.triggerMessageId, currentMsg.id));
    if (!currentRun) throw new Error("missing currentRun");

    const ctx = await buildRunContext(db, currentRun, agent, { maxMessages: 30 });
    const sys = systemText(ctx.system);
    expect(sys).toContain("RESTARTED_OPS_WORKER_BEFORE_55_NOISY_RUNS");
  });

  test("fast path uses a single actionRows query when recent runs stay below the 50-run cap", async () => {
    f = await setup();
    const { db, org, owner, general, agent } = f;
    const prevMsg = await postPersonMessage(deps(), owner.id, org.id, general.id, { body: "@dev build it" });
    const [prevRun] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, prevMsg.id));
    if (!prevRun) throw new Error("missing prevRun");
    await db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, prevRun.id));
    await addRunStep(db, prevRun, "tool_result", {
      toolUseId: "tu-fast",
      name: "run_build",
      content: "FAST_PATH_BUILD_OK",
      isError: false,
    });

    const curMsg = await postPersonMessage(deps(), owner.id, org.id, general.id, { body: "@dev check it" });
    const [curRun] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, curMsg.id));
    if (!curRun) throw new Error("missing curRun");

    const stmts = await statementsDuring(async () => {
      const ctx = await buildRunContext(db, curRun, agent, { maxMessages: 30 });
      expect(systemText(ctx.system)).toContain("FAST_PATH_BUILD_OK");
    });
    const actionQueries = stmts.filter((s) => s.includes("agent_run_steps") && s.includes("tool_result"));
    expect(actionQueries).toHaveLength(1);
    expect(actionQueries[0]).toContain("here_runs as materialized");
  });
});

describe("othersHere & siblingRuns minimal column projection parity", () => {
  test("excludes transcript from SELECT while preserving held block, transcript.request task, and quote-to-sibling routing", async () => {
    f = await setup();
    const { db, org, owner, general, agent } = f;

    const m1 = await postPersonMessage(deps(), owner.id, org.id, general.id, { body: "@dev tarefa principal" });
    const [run1] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, m1.id));
    if (!run1) throw new Error("missing run1");
    const bigBlob = "x".repeat(120_000);
    await db
      .update(schema.agentRuns)
      .set({
        status: "running",
        transcript: { request: "relatório atualizado pelo steer", messages: [{ role: "user", content: bigBlob }] },
      })
      .where(eq(schema.agentRuns.id, run1.id));

    // Sibling 2: running without transcript.request (must fall back to trigger message body).
    const m2 = await insertMessage(db, {
      orgId: org.id,
      channelId: general.id,
      threadId: m1.id,
      author: { type: "person", userId: owner.id },
      body: "pesquisa voos para Lisboa",
    });
    const [run2] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: m1.id,
        triggerMessageId: m2.id,
        trigger: "mention",
        hop: 1,
        status: "running",
        transcript: { messages: [{ role: "user", content: bigBlob }] },
      })
      .returning();
    if (!run2) throw new Error("missing run2");

    // Sibling 3: waiting_approval with pending approval card (appears in `held`, excluded from `siblingRuns`).
    const m3 = await insertMessage(db, {
      orgId: org.id,
      channelId: general.id,
      threadId: m1.id,
      author: { type: "person", userId: owner.id },
      body: "deploy produção",
    });
    const [run3] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: m1.id,
        triggerMessageId: m3.id,
        trigger: "mention",
        hop: 1,
        status: "waiting_approval",
        transcript: { messages: [{ role: "user", content: bigBlob }] },
      })
      .returning();
    if (!run3) throw new Error("missing run3");
    await db.insert(schema.approvals).values({
      orgId: org.id,
      runId: run3.id,
      agentId: agent.id,
      channelId: general.id,
      threadRootId: m1.id,
      toolUseId: "tu-app-1",
      tool: "deploy",
      scope: "deploy:write",
      params: { env: "prod" },
      actionHash: "hash-1",
      title: "Deploy prod release",
      status: "pending",
      expiresAt: new Date(Date.now() + 3600_000),
    });

    // 1. Verify `othersHere` projects only narrow `transcript` keys (never the full raw column).
    let othersResult: Awaited<ReturnType<typeof othersHere>> | undefined;
    const othersSql = await statementsDuring(async () => {
      othersResult = await othersHere(db, run2);
    });
    expect(othersSql).toHaveLength(1);
    expect(othersSql[0]).not.toMatch(/"agent_runs"\."transcript"\s*,/);
    expect(othersResult?.held).toContain("Deploy prod release (env=prod)");
    expect(othersResult?.runs.map((r) => r.id)).toEqual([run1.id, run3.id]);
    for (const r of othersResult?.runs ?? []) {
      const t = (r.transcript ?? {}) as Record<string, unknown>;
      expect(t.messages).toBeUndefined();
      expect(t.system).toBeUndefined();
    }

    // 2. Verify `siblingRuns` + `alongsideHere` match identically with or without pre-read `othersHere.runs`.
    const fromDirectSql = await statementsDuring(async () => {
      const direct = await siblingRuns(db, run2);
      expect(direct.map((s) => s.run.id)).toEqual([run1.id]);
      expect(direct[0]?.task).toBe("relatório atualizado pelo steer");
      const t = (direct[0]?.run.transcript ?? {}) as Record<string, unknown>;
      expect(t.messages).toBeUndefined();
      expect(t.system).toBeUndefined();
    });
    // The `agent_runs` list select must not fetch the full `transcript` JSONB column.
    expect(fromDirectSql[0]).not.toMatch(/"agent_runs"\."transcript"\s*,/);

    const blockDirect = await alongsideHere(db, run2);
    const blockFromRead = await alongsideHere(db, run2, othersResult?.runs);
    expect(blockDirect).toBe(blockFromRead);
    expect(blockDirect).toContain("relatório atualizado pelo steer");
    expect(blockDirect).not.toContain("Deploy prod release");

    // From run1's perspective: run2 has no `transcript.request` -> falls back to trigger body.
    const fromRun1 = await alongsideHere(db, run1);
    expect(fromRun1).toContain("pesquisa voos para Lisboa");

    // 3. Quote-to-sibling routing still moves messages cleanly onto the projected sibling run.
    const quotedReply = await postPersonMessage(deps(), owner.id, org.id, general.id, {
      body: "foca na região Sul",
      threadId: m1.id,
      replyTo: m1.id,
    });
    await stopChecksSettled();
    expect(await takeInbox(db, run1.id)).toContain(quotedReply.id);
  });
});

describe("three hasOrgResource partition-scan fixes parity", () => {
  test("portal-card-links skips org-wide scan and finds cards in trigger, thread, and last 2h of channel", async () => {
    f = await setup();
    const { db, org, owner, general } = f;
    enableCaches(true);

    const cardA = "c-recent-1";
    const cardOld = "c-old-99";
    const cardThread = "c-thread-7";
    const otherChannel = await createChannel(db, owner.id, org.id, { name: "other-cards", visibility: "public" });

    // Paste an old card (>3h ago) and a card in another channel: neither should show up in #general context.
    const oldMsg = await insertMessage(db, {
      orgId: org.id,
      channelId: general.id,
      author: { type: "person", userId: owner.id },
      body: `See /org/acme/portal?client=cli&card=${cardOld}`,
    });
    await db
      .update(schema.messages)
      .set({ createdAt: new Date(Date.now() - 3 * 60 * 60_000) })
      .where(eq(schema.messages.id, oldMsg.id));
    await insertMessage(db, {
      orgId: org.id,
      channelId: otherChannel.id,
      author: { type: "person", userId: owner.id },
      body: `Other /org/acme/portal?client=cli&card=c-other-chan`,
    });

    const recent = await insertMessage(db, {
      orgId: org.id,
      channelId: general.id,
      author: { type: "person", userId: owner.id },
      body: `Work on /org/acme/portal?client=cli&card=${cardA}`,
    });
    const trigger = await insertMessage(db, {
      orgId: org.id,
      channelId: general.id,
      author: { type: "person", userId: owner.id },
      body: "continue please",
    });

    // Every query must be scoped to channel_id (no org-wide full-partition LIKE probe).
    const stmts = await statementsDuring(async () => {
      const refs = await findConversationPortalCards(db, org.id, {
        channelId: general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        triggerBody: trigger.body,
      });
      expect(refs.map((r) => r.cardId)).toEqual([cardA]);
    });
    for (const s of stmts.filter((q) => q.includes("card="))) {
      expect(s).toContain('"channel_id"');
    }

    // Thread card lookup still works even if older than 2h.
    const threadMsg = await insertMessage(db, {
      orgId: org.id,
      channelId: general.id,
      threadId: recent.id,
      author: { type: "person", userId: owner.id },
      body: `Thread /org/acme/portal?client=cli&card=${cardThread}`,
    });
    const threadRefs = await findConversationPortalCards(db, org.id, {
      channelId: general.id,
      threadRootId: recent.id,
      triggerMessageId: threadMsg.id,
      triggerBody: "check thread",
    });
    expect(threadRefs.map((r) => r.cardId)).toEqual([cardThread, cardA]);
  });

  test("outside.ts skips org-wide readOutside scan and preserves top-level, thread, deleted, and session parity", async () => {
    f = await setup();
    const { db, org, owner, general, agent } = f;
    enableCaches(true);

    // Clean conversation -> false, and every messages query is channel-scoped.
    const mClean = await postPersonMessage(deps(), owner.id, org.id, general.id, { body: "@dev hello" });
    const [rClean] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, mClean.id));
    if (!rClean) throw new Error("missing rClean");
    const cleanStmts = await statementsDuring(async () => {
      expect(await runReadOutside(db, rClean)).toBe(false);
    });
    for (const s of cleanStmts.filter((q) => q.includes("readOutside"))) {
      expect(s).toContain('"channel_id"');
    }
    await db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, rClean.id));

    // Soft-deleted outside message must NOT taint the conversation.
    const deletedOutside = await insertMessage(db, {
      orgId: org.id,
      channelId: general.id,
      author: { type: "agent", agentId: agent.id, runId: null, hop: 1, stretchId: null },
      body: "deleted outside",
      meta: { readOutside: true },
    });
    await db.update(schema.messages).set({ deletedAt: new Date() }).where(eq(schema.messages.id, deletedOutside.id));
    const mAfterDel = await postPersonMessage(deps(), owner.id, org.id, general.id, { body: "@dev after del" });
    const [rAfterDel] = await db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.triggerMessageId, mAfterDel.id));
    if (!rAfterDel) throw new Error("missing rAfterDel");
    expect(await runReadOutside(db, rAfterDel)).toBe(false);
    await db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, rAfterDel.id));

    // Live outside message in top-level taints subsequent runs in the same session.
    await insertMessage(db, {
      orgId: org.id,
      channelId: general.id,
      author: { type: "agent", agentId: agent.id, runId: null, hop: 1, stretchId: null },
      body: "fetched web page",
      meta: { readOutside: true },
    });
    const mTainted = await postPersonMessage(deps(), owner.id, org.id, general.id, { body: "@dev summarize" });
    const [rTainted] = await db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.triggerMessageId, mTainted.id));
    if (!rTainted) throw new Error("missing rTainted");
    expect(await runReadOutside(db, rTainted)).toBe(true);
    await db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, rTainted.id));

    // Starting a new session isolates the outside read before the boundary.
    await startSession(db, owner.id, org.id, general.id);
    const mFresh = await postPersonMessage(deps(), owner.id, org.id, general.id, { body: "@dev fresh chat" });
    const [rFresh] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, mFresh.id));
    if (!rFresh) throw new Error("missing rFresh");
    expect(await runReadOutside(db, rFresh)).toBe(false);

    // Thread-level outside message taints replies in that thread.
    const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
    const root = await postPersonMessage(deps(), owner.id, org.id, dm.id, { body: "thread root" });
    await db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.triggerMessageId, root.id));
    await insertMessage(db, {
      orgId: org.id,
      channelId: dm.id,
      threadId: root.id,
      author: { type: "agent", agentId: agent.id, runId: null, hop: 1, stretchId: null },
      body: "thread web fetch",
      meta: { readOutside: true },
    });
    const reply = await postPersonMessage(deps(), owner.id, org.id, dm.id, { body: "continue", threadId: root.id });
    const [rReply] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, reply.id));
    if (!rReply) throw new Error("missing rReply");
    expect(await runReadOutside(db, rReply)).toBe(true);
  });

  test("follow-through orgHasFollowUps bounds probe to 25h for partition pruning while detecting live pending follow-ups", async () => {
    f = await setup({ followUps: true });
    const { db, org, owner, general, agent } = f;
    enableCaches(true);

    const m = await postPersonMessage(deps(), owner.id, org.id, general.id, { body: "@dev check deploy" });
    const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, m.id));
    if (!run) throw new Error("missing run");

    // Expired pending follow-up (> 26h old) must be pruned by the 25h bound.
    const expired = await insertMessage(db, {
      orgId: org.id,
      channelId: general.id,
      author: { type: "agent", agentId: agent.id, runId: null, hop: 1, stretchId: null },
      body: "old follow up",
      meta: {
        notice: {
          kind: "follow_up",
          text: "old",
          refs: { runId: run.id, state: "pending", personId: owner.id },
        },
      },
    });
    await db
      .update(schema.messages)
      .set({ createdAt: new Date(Date.now() - 26 * 60 * 60_000) })
      .where(eq(schema.messages.id, expired.id));

    // Probe must include `created_at >` bound and return false when only >25h rows exist.
    const probeStmts = await statementsDuring(async () => {
      expect(await comesBackHere(db, run)).toBe(false);
      expect(await wakesLater(db, run)).toBe(false);
    });
    const followUpProbes = probeStmts.filter((s) => s.includes("'follow_up'") && !s.includes('"channel_id"'));
    expect(followUpProbes.length).toBeGreaterThanOrEqual(1);
    for (const s of followUpProbes) {
      expect(s).toContain('"created_at" >');
    }

    // Inserting a fresh pending follow-up invalidates cache and is immediately seen by both `comesBackHere` and `wakesLater`.
    await insertMessage(db, {
      orgId: org.id,
      channelId: general.id,
      author: { type: "agent", agentId: agent.id, runId: null, hop: 1, stretchId: null },
      body: "fresh follow up",
      meta: {
        notice: {
          kind: "follow_up",
          text: "fresh",
          refs: { runId: run.id, state: "pending", personId: owner.id },
        },
      },
    });
    expect(await comesBackHere(db, run)).toBe(true);
    expect(await wakesLater(db, run)).toBe(true);
  });
});
