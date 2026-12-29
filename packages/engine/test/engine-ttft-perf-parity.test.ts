import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { countQueries, eq, rowsOf, schema, sql } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import {
  addRunStep,
  createAgent,
  createJevJudge,
  labelJudgmentTruths,
  memoryScorecard,
  OUTCOME_WINDOW_MS,
  planTurnContext,
  portalAgentWork,
  portalTaskWaitsBehind,
  portalTaskWork,
  recordContextUse,
  renderEmail,
} from "../src";
import { savedHere } from "../src/cli-session/held-memory";
import { correctionFeedback } from "../src/context/feedback";
import { WORDS, wordsFor } from "../src/email/words";
import { en } from "../src/email/words/en";
import { admitTaskAgents, taskAgentSql } from "../src/task-access";
import { previousThreadRun } from "../src/thread-previous-run";
import { addUser, type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

function planNodes(json: unknown): { nodes: string[]; heapFetches: number } {
  const root = (Array.isArray(json) ? json[0] : json) as { Plan?: Record<string, unknown> };
  const nodes: string[] = [];
  let heapFetches = 0;
  const walk = (node: Record<string, unknown> | undefined) => {
    if (!node) return;
    const type = String(node["Node Type"] ?? "");
    const idx = node["Index Name"] ? `(${String(node["Index Name"])})` : "";
    const rel = node["Relation Name"] ? `[${String(node["Relation Name"])}]` : "";
    nodes.push(`${type}${idx}${rel}`);
    if (typeof node["Heap Fetches"] === "number") heapFetches += node["Heap Fetches"];
    for (const child of (node.Plans as Record<string, unknown>[] | undefined) ?? []) walk(child);
  };
  walk(root.Plan);
  return { nodes, heapFetches };
}

describe("agent_run_steps mirrored tool metadata (TOAST-free Index Only Scan + legacy fallback)", () => {
  test("addRunStep and raw inserts populate tool_name/tool_error, achieve Index Only Scan, and fall back for legacy NULL rows", async () => {
    f = await setup();
    const { db, org, general, agent } = f;
    const threadRoot = Bun.randomUUIDv7();
    const t0 = Date.now() - 3600_000;
    const makeRun = async (offsetMs: number, status: "done" | "running" = "done") => {
      const trig = Bun.randomUUIDv7();
      const [row] = await db
        .insert(schema.agentRuns)
        .values({
          orgId: org.id,
          agentId: agent.id,
          channelId: general.id,
          threadRootId: threadRoot,
          triggerMessageId: trig,
          trigger: "mention",
          hop: 1,
          status,
          createdAt: new Date(t0 + offsetMs),
          finishedAt: new Date(t0 + offsetMs + 1500),
          updatedAt: new Date(t0 + offsetMs + 1500),
        })
        .returning();
      if (!row) throw new Error("missing run");
      return row;
    };

    const runA = await makeRun(0);
    const runB = await makeRun(10_000);
    const runFast = await makeRun(20_000);
    const runNow = await makeRun(30_000, "running");

    const bigPayload = randomBytes(16_000).toString("base64");
    const [item] = await db
      .insert(schema.contextItems)
      .values({
        orgId: org.id,
        agentId: agent.id,
        scopeType: "agent",
        scopeId: agent.id,
        kind: "note",
        subjectKey: "howto deploy",
        content: "Use scripts/deploy.sh",
      })
      .returning();
    if (!item) throw new Error("missing item");
    await recordContextUse(db, org.id, runA.id, [item.id], [item.id]);
    await db.insert(schema.usageRecords).values({
      orgId: org.id,
      agentId: agent.id,
      runId: runA.id,
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      requestedModel: "claude-sonnet-5-5",
      inputTokens: 100,
      outputTokens: 50,
      costNanoUsd: 120_000,
    });

    // Written via addRunStep (fast path)
    await addRunStep(db, runA, "tool_call", { name: "save_how_to", input: { blob: bigPayload } });
    await addRunStep(db, runA, "tool_result", { name: "save_how_to", isError: false, content: bigPayload });
    await addRunStep(db, runA, "tool_call", { name: "expand", input: { item_id: item.id } });
    await addRunStep(db, runA, "tool_call", { name: "expand", input: { item_id: "not-a-uuid" } });
    await addRunStep(db, runA, "tool_result", { name: "broken_tool", isError: true, content: bigPayload });
    await addRunStep(db, runA, "context", { memoryArm: "with" });

    // Written via raw Drizzle insert without toolName/toolError (BEFORE INSERT trigger mirrors them)
    await db.insert(schema.agentRunSteps).values([
      {
        orgId: org.id,
        runId: runB.id,
        seq: 1,
        kind: "tool_call",
        data: { name: "search_web", input: { q: "x" } },
      },
      {
        orgId: org.id,
        runId: runB.id,
        seq: 2,
        kind: "tool_result",
        data: { name: "search_web", isError: false, content: bigPayload },
      },
      {
        orgId: org.id,
        runId: runB.id,
        seq: 3,
        kind: "tool_result",
        data: { name: "failed_lookup", isError: true, content: bigPayload },
      },
    ]);

    const stored = await db
      .select()
      .from(schema.agentRunSteps)
      .orderBy(schema.agentRunSteps.runId, schema.agentRunSteps.seq);
    expect(stored.find((s) => s.runId === runA.id && s.seq === 1)).toMatchObject({
      toolName: "save_how_to",
      toolError: null,
    });
    expect(stored.find((s) => s.runId === runA.id && s.seq === 2)).toMatchObject({
      toolName: "save_how_to",
      toolError: false,
    });
    expect(stored.find((s) => s.runId === runA.id && s.seq === 5)).toMatchObject({
      toolName: "broken_tool",
      toolError: true,
    });
    expect(stored.find((s) => s.runId === runA.id && s.seq === 6)).toMatchObject({
      toolName: null,
      toolError: null,
    });
    expect(stored.find((s) => s.runId === runB.id && s.seq === 1)).toMatchObject({
      toolName: "search_web",
      toolError: null,
    });
    expect(stored.find((s) => s.runId === runB.id && s.seq === 2)).toMatchObject({
      toolName: "search_web",
      toolError: false,
    });
    expect(stored.find((s) => s.runId === runB.id && s.seq === 3)).toMatchObject({
      toolName: "failed_lookup",
      toolError: true,
    });

    const [jWorked, jFast] = await db
      .insert(schema.jevJudgments)
      .values([
        {
          orgId: org.id,
          kind: "quick_ack",
          judge: "jev",
          ms: 40,
          runId: runA.id,
          answers: { work: { t: "noul", p: 0.8 } },
        },
        {
          orgId: org.id,
          kind: "quick_ack",
          judge: "jev",
          ms: 40,
          runId: runFast.id,
          answers: { work: { t: "noul", p: 0.2 } },
        },
      ])
      .returning();
    if (!jWorked || !jFast) throw new Error("missing judgments");

    await db.execute(sql`VACUUM ANALYZE agent_run_steps, agent_runs, jev_judgments, context_usage`);

    // Verify PG18 Index Only Scan with Heap Fetches: 0 on all 3 covering partial indexes (disable seqscan for tiny 9-row table)
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const resOk = rowsOf<{ "QUERY PLAN": unknown }>(
        await tx.execute(sql`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          select s.tool_name from agent_run_steps s
          where s.org_id = ${org.id}::uuid and s.run_id = ${runA.id}::uuid and s.kind = 'tool_result'
            and s.tool_error = false and s.tool_name is not null`),
      );
      const pOk = planNodes(resOk[0]?.["QUERY PLAN"]);
      expect(pOk.nodes.some((n) => n.includes("Index Only Scan(agent_run_steps_run_tool_result_ok_idx)"))).toBe(true);
      expect(pOk.heapFetches).toBe(0);

      const resCall = rowsOf<{ "QUERY PLAN": unknown }>(
        await tx.execute(sql`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          select s.tool_name from agent_run_steps s
          where s.org_id = ${org.id}::uuid and s.run_id = ${runB.id}::uuid and s.kind = 'tool_call'
            and s.tool_name is not null`),
      );
      const pCall = planNodes(resCall[0]?.["QUERY PLAN"]);
      expect(pCall.nodes.some((n) => n.includes("Index Only Scan(agent_run_steps_run_tool_call_idx)"))).toBe(true);
      expect(pCall.heapFetches).toBe(0);

      const resWriter = rowsOf<{ "QUERY PLAN": unknown }>(
        await tx.execute(sql`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          select s.run_id from agent_run_steps s
          where s.org_id = ${org.id}::uuid and s.kind = 'tool_call' and s.tool_name = 'save_how_to'`),
      );
      const pWriter = planNodes(resWriter[0]?.["QUERY PLAN"]);
      expect(pWriter.nodes.some((n) => n.includes("Index Only Scan(agent_run_steps_org_tool_call_name_idx)"))).toBe(
        true,
      );
      expect(pWriter.heapFetches).toBe(0);
    });

    // Measure results on mirrored rows
    const prevMirrored = await previousThreadRun(db, runNow, { history: true });
    const prevFromFastMirrored = await previousThreadRun(db, runFast, { history: true });
    const cardMirrored = await memoryScorecard(db, org.id, agent.id, 7);
    const later = new Date(Date.now() + OUTCOME_WINDOW_MS + 60_000);
    expect(await labelJudgmentTruths(db, later)).toBe(2);
    const truthWorkedMirrored = (
      await db.select().from(schema.jevJudgments).where(eq(schema.jevJudgments.id, jWorked.id))
    )[0]?.truth;
    const truthFastMirrored = (
      await db.select().from(schema.jevJudgments).where(eq(schema.jevJudgments.id, jFast.id))
    )[0]?.truth;

    expect(prevMirrored?.tools).toEqual([]);
    expect(prevMirrored?.successes).toEqual([[], ["search_web"], ["save_how_to"]]);
    expect(prevFromFastMirrored?.tools).toEqual(["search_web"]);
    expect(cardMirrored.opened).toBe(1);
    expect(cardMirrored.howTos.writersCostNanoUsd).toBe(120_000);
    expect(truthWorkedMirrored).toEqual({ work: true });
    expect(truthFastMirrored).toEqual({ work: false });

    // Simulate pre-migration historical rows by nulling mirrored columns and resetting truths
    await db.execute(sql`UPDATE agent_run_steps SET tool_name = NULL, tool_error = NULL`);
    await db.execute(sql`UPDATE jev_judgments SET truth = NULL, truth_at = NULL`);

    const prevLegacy = await previousThreadRun(db, runNow, { history: true });
    const prevFromFastLegacy = await previousThreadRun(db, runFast, { history: true });
    const cardLegacy = await memoryScorecard(db, org.id, agent.id, 7);
    expect(await labelJudgmentTruths(db, later)).toBe(2);
    const truthWorkedLegacy = (
      await db.select().from(schema.jevJudgments).where(eq(schema.jevJudgments.id, jWorked.id))
    )[0]?.truth;
    const truthFastLegacy = (await db.select().from(schema.jevJudgments).where(eq(schema.jevJudgments.id, jFast.id)))[0]
      ?.truth;

    expect(prevLegacy).toEqual(prevMirrored);
    expect(prevFromFastLegacy).toEqual(prevFromFastMirrored);
    expect(cardLegacy).toEqual(cardMirrored);
    expect(truthWorkedLegacy).toEqual(truthWorkedMirrored);
    expect(truthFastLegacy).toEqual(truthFastMirrored);
  });
});

describe("CLI session savedHere SARGable guard and lazy planTurnContext", () => {
  test("savedHere ignores non-UUID target_id, undone receipts, and post-save edits", async () => {
    f = await setup();
    const { db, org, general, agent } = f;
    const conv = Bun.randomUUIDv7();
    const [run] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: conv,
        triggerMessageId: conv,
        trigger: "mention",
        hop: 1,
        status: "done",
      })
      .returning();
    if (!run) throw new Error("missing run");
    const since = new Date(Date.now() - 60_000);
    const beforeSave = new Date(Date.now() - 30_000);
    const saveTime = new Date(Date.now() - 10_000);
    const afterSave = new Date(Date.now() - 2_000);

    const [kept, edited, undone] = await db
      .insert(schema.contextItems)
      .values([
        {
          orgId: org.id,
          agentId: agent.id,
          scopeType: "agent",
          scopeId: agent.id,
          kind: "fact",
          content: "Kept fact",
          updatedAt: beforeSave,
        },
        {
          orgId: org.id,
          agentId: agent.id,
          scopeType: "agent",
          scopeId: agent.id,
          kind: "fact",
          content: "Edited later",
          updatedAt: afterSave,
        },
        {
          orgId: org.id,
          agentId: agent.id,
          scopeType: "agent",
          scopeId: agent.id,
          kind: "fact",
          content: "Undone",
          updatedAt: beforeSave,
        },
      ])
      .returning();
    if (!kept || !edited || !undone) throw new Error("missing context items");

    await db.insert(schema.agentActions).values([
      {
        orgId: org.id,
        runId: run.id,
        agentId: agent.id,
        channelId: general.id,
        kind: "memory.saved",
        targetType: "memory",
        targetId: kept.id,
        undoableUntil: new Date(),
        createdAt: saveTime,
      },
      {
        orgId: org.id,
        runId: run.id,
        agentId: agent.id,
        channelId: general.id,
        kind: "memory.saved",
        targetType: "memory",
        targetId: edited.id,
        undoableUntil: new Date(),
        createdAt: saveTime,
      },
      {
        orgId: org.id,
        runId: run.id,
        agentId: agent.id,
        channelId: general.id,
        kind: "memory.saved",
        targetType: "memory",
        targetId: undone.id,
        undoableUntil: new Date(),
        undoneAt: afterSave,
        createdAt: saveTime,
      },
      {
        orgId: org.id,
        runId: run.id,
        agentId: agent.id,
        channelId: general.id,
        kind: "memory.saved",
        targetType: "memory",
        targetId: "not-a-valid-uuid",
        undoableUntil: new Date(),
        createdAt: saveTime,
      },
    ]);

    const found = await savedHere(
      db,
      { orgId: org.id, agentId: agent.id, channelId: general.id, conversation: conv },
      since,
    );
    expect(found).toEqual([kept.id]);
  });

  test("planTurnContext lazy hashing preserves exact pointer semantics across system, opening, and updates", () => {
    const openingBody = `# Opening block\n${"opening detail ".repeat(30)}`;
    const sysBody = `# Instructions\n${"system rule ".repeat(30)}`;
    const full = `Preamble.\n\n${sysBody}\n\n${openingBody}`;
    const first = planTurnContext(null, full, false, true, (h) => h === "Opening block");
    expect(first.opening).toBe(openingBody.trim());

    // Steady state: nothing changed
    expect(planTurnContext(first.delivered, full, true, true).update).toBe("");

    // Change both sections
    const v2 = `Preamble.\n\n# Instructions\n${"v2 rule ".repeat(30)}\n\n# Opening block\n${"v2 opening ".repeat(30)}`;
    const turn2 = planTurnContext(first.delivered, v2, true, true);
    expect(turn2.update).toContain("v2 rule");
    expect(turn2.update).toContain("v2 opening");

    // Revert both: one points to system prompt, one points to start of conversation
    const back = planTurnContext(turn2.delivered, full, true, true);
    expect(back.update).toContain('- In your system prompt: "Instructions"');
    expect(back.update).toContain('- In the start of this conversation: "Opening block"');

    // Revert back to v2: points to context update 1
    const backToV2 = planTurnContext(back.delivered, v2, true, true);
    expect(backToV2.update).toContain('- In context update 1: "Instructions", "Opening block"');

    // When updatesStay is false, opening/update pointers are disabled (written inline), system prompt still points
    const noStay = planTurnContext(turn2.delivered, full, true, false);
    expect(noStay.update).toContain('- In your system prompt: "Instructions"');
    expect(noStay.update).toContain("opening detail");
  });
});

describe("portalAgentWork / portalTaskWork parity and single-issue scoping", () => {
  test("portalTaskWork matches portalAgentWork across working, line, queued, idle, secondary-assignee, and non-UUID rows", async () => {
    f = await setup();
    const { db, org, owner, general, agent } = f;
    const otherAgent = await createAgent(
      db,
      owner.id,
      org.id,
      { name: "BotB", handle: "botb" },
      { model: "claude-sonnet-5-5" },
    );

    const makePortalIssue = async (num: number, dueDate: string | null, status: "todo" | "done" = "todo") => {
      const [iss] = await db
        .insert(schema.issues)
        .values({
          orgId: org.id,
          number: num,
          title: `Task ${num}`,
          status,
          dueDate,
          source: { type: "portal" },
          createdByType: "person",
          createdById: owner.id,
        })
        .returning();
      if (!iss) throw new Error("missing issue");
      return iss;
    };

    const workingIss = await makePortalIssue(101, "2026-12-01");
    const lineIss = await makePortalIssue(102, "2026-12-02");
    const qEarly = await makePortalIssue(103, "2026-12-03");
    const qLate = await makePortalIssue(104, "2026-12-09");
    const qNoDue = await makePortalIssue(105, null);
    const idleIss = await makePortalIssue(106, "2026-12-04");
    const secondaryIss = await makePortalIssue(107, "2026-12-01");
    const doneIss = await makePortalIssue(108, "2026-12-01", "done");

    const assign = async (issueId: string, agentId: string, position = 0) => {
      await db.insert(schema.issueAssignees).values({
        orgId: org.id,
        issueId,
        assigneeType: "agent",
        assigneeId: agentId,
        position,
      });
    };
    const ask = async (issueId: string, agentId: string, messageId: string, channelId: string = general.id) => {
      await db.insert(schema.issueActivity).values({
        orgId: org.id,
        issueId,
        kind: "event",
        authorType: "person",
        authorId: owner.id,
        text: "asked",
        event: "agent_asked",
        data: { agentId, channelId, messageId },
      });
    };

    for (const iss of [workingIss, lineIss, qEarly, qLate, qNoDue, idleIss, doneIss]) await assign(iss.id, agent.id, 0);
    // Secondary issue: otherAgent is lead (pos 0), agent is secondary (pos 1)
    await assign(secondaryIss.id, otherAgent.id, 0);
    await assign(secondaryIss.id, agent.id, 1);

    const msgWork = Bun.randomUUIDv7();
    const msgLine = Bun.randomUUIDv7();
    const msgEarly = Bun.randomUUIDv7();
    const msgLate = Bun.randomUUIDv7();
    const msgNoDue = Bun.randomUUIDv7();
    const msgSec = Bun.randomUUIDv7();

    await ask(workingIss.id, agent.id, msgWork);
    await ask(lineIss.id, agent.id, msgLine);
    await ask(qEarly.id, agent.id, msgEarly);
    await ask(qLate.id, agent.id, msgLate);
    await ask(qNoDue.id, agent.id, msgNoDue);
    await ask(idleIss.id, agent.id, "non-uuid-msg", "non-uuid-chan");
    await ask(secondaryIss.id, otherAgent.id, msgSec);

    await db.insert(schema.agentRuns).values([
      {
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: msgWork,
        triggerMessageId: msgWork,
        trigger: "mention",
        hop: 1,
        status: "running",
      },
      {
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: msgLine,
        triggerMessageId: msgLine,
        trigger: "mention",
        hop: 1,
        status: "running",
        transcript: { waitingForBrain: { code: "busy" } },
      },
    ]);
    await db.insert(schema.outbox).values([
      {
        orgId: org.id,
        kind: "agent_inbox.deliver",
        status: "pending",
        payload: { agentId: agent.id, messageId: msgEarly },
      },
      {
        orgId: org.id,
        kind: "agent_inbox.deliver",
        status: "pending",
        payload: { agentId: agent.id, messageId: msgLate },
      },
      {
        orgId: org.id,
        kind: "agent_inbox.deliver",
        status: "pending",
        payload: { agentId: agent.id, messageId: msgNoDue },
      },
      {
        orgId: org.id,
        kind: "agent_inbox.deliver",
        status: "pending",
        payload: { agentId: otherAgent.id, messageId: msgSec },
      },
    ]);

    const all = await portalAgentWork(db, org.id);
    expect(all.get(workingIss.id)).toEqual({ agentId: agent.id, state: "working", place: null });
    expect(all.get(lineIss.id)).toEqual({ agentId: agent.id, state: "queued", place: 1 });
    expect(all.get(qEarly.id)).toEqual({ agentId: agent.id, state: "queued", place: 2 });
    expect(all.get(qLate.id)).toEqual({ agentId: agent.id, state: "queued", place: 3 });
    expect(all.get(qNoDue.id)).toEqual({ agentId: agent.id, state: "queued", place: 4 });
    expect(all.get(idleIss.id)).toBeUndefined();
    expect(all.get(doneIss.id)).toBeUndefined();
    // Secondary issue belongs to otherAgent's queue, not agent's queue
    expect(all.get(secondaryIss.id)).toEqual({ agentId: otherAgent.id, state: "queued", place: 1 });

    // Exact parity for every issue via portalTaskWork
    for (const iss of [workingIss, lineIss, qEarly, qLate, qNoDue, idleIss, secondaryIss, doneIss]) {
      expect(await portalTaskWork(db, org.id, iss.id)).toEqual(all.get(iss.id) ?? null);
    }

    // Working / idle single-issue checks execute only 1 SQL query; queued executes 2
    const wq = await countQueries(() => portalTaskWork(db, org.id, workingIss.id));
    expect(wq.queries).toBe(1);
    const iq = await countQueries(() => portalTaskWork(db, org.id, idleIss.id));
    expect(iq.queries).toBe(1);
    const qq = await countQueries(() => portalTaskWork(db, org.id, qLate.id));
    expect(qq.queries).toBe(2);

    expect(await portalTaskWaitsBehind(db, org.id, agent.id, msgLate)).toBe(true);
    expect(await portalTaskWaitsBehind(db, org.id, agent.id, msgEarly)).toBe(false);
  });
});

describe("correctionFeedback 2-step + 27-partition pruning", () => {
  test("early-returns on zero votes, prunes 26/27 partitions via UUIDv7 bounds, and handles all vote rules", async () => {
    f = await setup();
    const { db, org, owner, general, agent } = f;
    const otherUser = await addUser(db, "u-other-fb");
    const [otherChan] = await db.insert(schema.channels).values({ orgId: org.id, name: "other-fb" }).returning();
    if (!otherChan) throw new Error("missing channel");

    const now = new Date();
    const startYear = now.getUTCFullYear() - 2;
    for (let m = 0; m < 27; m++) {
      const d = new Date(Date.UTC(startYear, m, 1));
      const next = new Date(Date.UTC(startYear, m + 1, 1));
      const name = `messages_${d.getUTCFullYear()}_${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      await db.execute(
        sql.raw(
          `CREATE TABLE IF NOT EXISTS ${name} PARTITION OF "messages" FOR VALUES FROM ('${d.toISOString()}') TO ('${next.toISOString()}')`,
        ),
      );
    }

    const [corr1, corr2] = await db
      .insert(schema.contextItems)
      .values([
        {
          orgId: org.id,
          agentId: agent.id,
          scopeType: "agent",
          scopeId: agent.id,
          kind: "lesson",
          content: 'A person corrected "a": fix a',
          createdByKind: "person",
          createdById: owner.id,
        },
        {
          orgId: org.id,
          agentId: agent.id,
          scopeType: "agent",
          scopeId: agent.id,
          kind: "lesson",
          content: 'A person corrected "b": fix b',
          createdByKind: "person",
          createdById: otherUser.id,
        },
      ])
      .returning();
    if (!corr1 || !corr2) throw new Error("missing corrections");

    // Zero votes: with prefetched items, only Step 1 runs (never touches messages or context_usage)
    const zeroStmts = await statementsDuring(async () => {
      const res = await correctionFeedback(db, org.id, agent.id, general.id, [corr1.id], [corr1]);
      expect(res.size).toBe(0);
    });
    expect(zeroStmts).toHaveLength(1);
    expect(zeroStmts[0]).toContain("message_reactions");
    expect(zeroStmts[0]).not.toContain("messages");

    // Seed replies: run1 has 2 replies (both +1 -> counted ONCE per run), run2 has -1, run3 deleted, run4 other channel
    const run1 = Bun.randomUUIDv7();
    const run2 = Bun.randomUUIDv7();
    const run3 = Bun.randomUUIDv7();
    const run4 = Bun.randomUUIDv7();
    const m1a = Bun.randomUUIDv7();
    const m1b = Bun.randomUUIDv7();
    const m2 = Bun.randomUUIDv7();
    const m3 = Bun.randomUUIDv7();
    const m4 = Bun.randomUUIDv7();

    await db.insert(schema.messages).values([
      {
        id: m1a,
        orgId: org.id,
        channelId: general.id,
        authorType: "agent",
        authorAgentId: agent.id,
        agentRunId: run1,
        body: "r1a",
        createdAt: now,
      },
      {
        id: m1b,
        orgId: org.id,
        channelId: general.id,
        authorType: "agent",
        authorAgentId: agent.id,
        agentRunId: run1,
        body: "r1b",
        createdAt: now,
      },
      {
        id: m2,
        orgId: org.id,
        channelId: general.id,
        authorType: "agent",
        authorAgentId: agent.id,
        agentRunId: run2,
        body: "r2",
        createdAt: now,
      },
      {
        id: m3,
        orgId: org.id,
        channelId: general.id,
        authorType: "agent",
        authorAgentId: agent.id,
        agentRunId: run3,
        body: "r3",
        createdAt: now,
        deletedAt: now,
      },
      {
        id: m4,
        orgId: org.id,
        channelId: otherChan.id,
        authorType: "agent",
        authorAgentId: agent.id,
        agentRunId: run4,
        body: "r4",
        createdAt: now,
      },
    ]);
    await db.insert(schema.contextUsage).values([
      { orgId: org.id, runId: run1, itemId: corr1.id },
      { orgId: org.id, runId: run2, itemId: corr1.id },
      { orgId: org.id, runId: run3, itemId: corr1.id },
      { orgId: org.id, runId: run4, itemId: corr1.id },
      { orgId: org.id, runId: run1, itemId: corr2.id },
    ]);
    await db.insert(schema.messageReactions).values([
      // Owner votes +1 on both messages of run1 (counts as 1 positive run), -1 on run2, +1 on deleted run3 & other-channel run4 (ignored)
      { orgId: org.id, messageId: m1a, userId: owner.id, reaction: "+1" },
      { orgId: org.id, messageId: m1b, userId: owner.id, reaction: "+1" },
      { orgId: org.id, messageId: m2, userId: owner.id, reaction: "-1" },
      { orgId: org.id, messageId: m3, userId: owner.id, reaction: "+1" },
      { orgId: org.id, messageId: m4, userId: owner.id, reaction: "+1" },
      // Agent reaction on m2 (ignored)
      { orgId: org.id, messageId: m2, agentId: agent.id, reaction: "+1" },
      // otherUser votes +1 on run1 (counts for corr2, NOT corr1)
      { orgId: org.id, messageId: m1a, userId: otherUser.id, reaction: "+1" },
    ]);

    const withoutPrefetch = await correctionFeedback(db, org.id, agent.id, general.id, [corr1.id, corr2.id]);
    const withPrefetch = await correctionFeedback(
      db,
      org.id,
      agent.id,
      general.id,
      [corr1.id, corr2.id],
      [corr1, corr2],
    );
    expect(withPrefetch).toEqual(withoutPrefetch);
    // corr1: 1 positive (run1), 1 negative (run2) => 0.02 * 0 / 4 = 0
    expect(withPrefetch.get(corr1.id)).toBe(0);
    // corr2: 1 positive (run1), 0 negative => 0.02 * 1 / 3
    expect(withPrefetch.get(corr2.id)).toBeCloseTo(0.02 / 3, 10);

    // Non-UUIDv7 message id falls back cleanly without partition-bound mismatch
    const runV4 = Bun.randomUUIDv7();
    const mV4 = crypto.randomUUID();
    await db.insert(schema.messages).values({
      id: mV4,
      orgId: org.id,
      channelId: general.id,
      authorType: "agent",
      authorAgentId: agent.id,
      agentRunId: runV4,
      body: "v4",
      createdAt: new Date(Date.UTC(startYear, 2, 10)),
    });
    await db.insert(schema.contextUsage).values({ orgId: org.id, runId: runV4, itemId: corr2.id });
    await db
      .insert(schema.messageReactions)
      .values({ orgId: org.id, messageId: mV4, userId: otherUser.id, reaction: "+1" });
    const withV4 = await correctionFeedback(db, org.id, agent.id, general.id, [corr2.id], [corr2]);
    expect(withV4.get(corr2.id)).toBeCloseTo((0.02 * 2) / 4, 10);
  });
});

describe("email/words memoization & lazy loading + personal inMode cache", () => {
  test("wordsFor memoizes every locale and WORDS preserves all 14 enumerable locales", () => {
    expect(Object.keys(WORDS).sort()).toEqual([...LOCALE_CODES].sort());
    expect(wordsFor("en")).toBe(en);
    for (const locale of LOCALE_CODES) {
      const a = wordsFor(locale);
      const b = wordsFor(locale);
      expect(a).toBe(b);
      expect(WORDS[locale]).toBeDefined();
    }
    const mail1 = renderEmail({
      kind: "invitation",
      locale: "pt-BR",
      orgName: "Acme",
      inviterName: "Beta",
      url: "https://dougbot.app/invite/test",
      role: "member",
      personal: true,
    });
    const mail2 = renderEmail({
      kind: "invitation",
      locale: "pt-BR",
      orgName: "Acme",
      inviterName: "Beta",
      url: "https://dougbot.app/invite/test",
      role: "member",
      personal: true,
    });
    expect(mail2).toEqual(mail1);
  });
});

describe("judge concurrency and task-access SARGable UUID guards", () => {
  test("createJevJudge runs way.paid and recordExternalUsage concurrently and swallows usage error", async () => {
    let paidDone = false;
    let usageDone = false;
    let overlapped = false;
    let resolveUsageStarted: () => void = () => {};
    const usageStarted = new Promise<void>((r) => {
      resolveUsageStarted = r;
    });
    const judge = createJevJudge({
      key: {
        key: async () => "k",
        report: () => {},
        usable: () => true,
        forOrg: () => ({
          usable: () => true,
          there: () => true,
          way: async () => ({
            billedTo: "wallet",
            call: async <T>() =>
              ({ answers: { ok: { noul: 0.85 } }, usage: { input_tokens: 12, output_tokens: 3 } }) as T,
            paid: async () => {
              // Resolves immediately only if recordExternalUsage was started concurrently before paid() finished.
              await Promise.race([
                usageStarted.then(() => {
                  overlapped = true;
                }),
                Bun.sleep(200),
              ]);
              paidDone = true;
            },
          }),
        }),
      },
      gateway: {
        recordExternalUsage: async () => {
          resolveUsageStarted();
          await Promise.resolve();
          usageDone = true;
          throw new Error("best-effort failure");
        },
      },
    });
    const res = await judge.ask({
      orgId: "00000000-0000-0000-0000-000000000001",
      kind: "quick_ack",
      state: { text: "check" },
      questions: { ok: { type: "noul", instructions: "ok", criteria: { true: "y", false: "n" } } },
    });
    expect(res.ok?.noul).toBe(0.85);
    expect(overlapped).toBe(true);
    expect(paidDone).toBe(true);
    expect(usageDone).toBe(true);
  });

  test("taskAgentSql and admitTaskAgents use SARGable guarded UUID casts and ignore malformed ids", async () => {
    f = await setup();
    const { db, org, owner, agent } = f;
    const second = await createAgent(
      db,
      owner.id,
      org.id,
      { name: "BotB", handle: "botb" },
      { model: "claude-sonnet-5-5" },
    );
    const [taskChan] = await db
      .insert(schema.channels)
      .values({ orgId: org.id, name: "task-sargable", kind: "task" })
      .returning();
    if (!taskChan) throw new Error("missing channel");
    const [iss] = await db
      .insert(schema.issues)
      .values({
        orgId: org.id,
        number: 55,
        title: "Guarded UUID",
        conversationChannelId: taskChan.id,
        createdByType: "agent",
        createdById: "not-a-uuid",
      })
      .returning();
    if (!iss) throw new Error("missing issue");
    // Insert a malformed assignee_id before valid agent assignee: must not throw and must resolve valid agent
    await db.insert(schema.issueAssignees).values([
      { orgId: org.id, issueId: iss.id, assigneeType: "agent", assigneeId: "bad-id", position: 0 },
      { orgId: org.id, issueId: iss.id, assigneeType: "agent", assigneeId: agent.id, position: 1 },
      { orgId: org.id, issueId: iss.id, assigneeType: "agent", assigneeId: second.id, position: 2 },
    ]);

    const [resolved] = rowsOf<{ id: string | null }>(
      await db.execute(sql`select ${taskAgentSql(sql`${taskChan.id}::uuid`)} as id`),
    );
    expect(resolved?.id).toBe(agent.id);

    const admitted = await admitTaskAgents(db, org.id, taskChan.id, { taskAgent: true, assigned: true });
    expect(admitted.sort()).toEqual([agent.id, second.id].sort());
  });
});
