import { afterEach, describe, expect, test } from "bun:test";
import { createMemoryPubSub, type PubSub, type RealtimeEvent } from "@dougbot/adapters";
import { and, countQueries, eq, inArray, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { createAgent, insertMessage } from "../src";
import { ANY_ACTION, grantCovering } from "../src/approval-grants";
import { COMMAND_RULE_TOOL } from "../src/approval-rules";
import { caches, clearCaches, enableCaches } from "../src/cache";
import { registerRunAbort, unregisterRunAbort } from "../src/cancel";
import { reportDroppedMentions, reportRunFailure } from "../src/continuation";
import { createMissionEngine, keepGoingBlocker, keepMissionGoing } from "../src/missions-engine";
import { recoverStaleRuns } from "../src/recovery";
import { publishPauseCards } from "../src/run-tools";
import { cancelSecretRequests, cancelSecretRequestsFor, supersedeOlderSecretRequests } from "../src/secrets";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
const activeControllers: [string, AbortController][] = [];

afterEach(async () => {
  for (const [id, ctrl] of activeControllers.splice(0)) unregisterRunAbort(id, ctrl);
  clearCaches();
  enableCaches(false);
  const current = f;
  f = undefined;
  await current?.close();
});

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value == null) throw new Error(`Expected ${label}`);
  return value;
}

/** Detects SELECT statements over `agent_runs` that project the full `transcript` JSONB column verbatim. */
function fullTranscriptSelects(stmts: string[]): string[] {
  return stmts.filter((s) => {
    const low = s.toLowerCase();
    if (!low.startsWith("select ") || !low.includes('from "agent_runs"')) return false;
    const selectClause = low.slice(0, low.indexOf('from "agent_runs"'));
    return /(?:^|[,\s])(?:"agent_runs"\.)?"transcript"(?=\s*(?:,|$))/.test(selectClause);
  });
}

/** Deterministic async concurrency tracker using a microtask-level barrier (no wall-clock timers). */
function createTrackingPubSub(
  options: { holdUntilAtLeast?: { predicate: (event: RealtimeEvent) => boolean; count: number } } = {},
) {
  const base = createMemoryPubSub();
  const events: { topic: string; event: RealtimeEvent }[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const waiters: (() => void)[] = [];
  let matched = 0;

  const pubsub: PubSub = {
    async publish(topic, event) {
      events.push({ topic, event });
      const hold = options.holdUntilAtLeast;
      if (hold?.predicate(event)) {
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        matched++;
        if (matched < hold.count) {
          await new Promise<void>((resolve) => {
            waiters.push(resolve);
          });
        } else {
          for (const wake of waiters.splice(0)) wake();
        }
        try {
          return await base.publish(topic, event);
        } finally {
          inFlight--;
        }
      }
      return base.publish(topic, event);
    },
    subscribe(topic, handler) {
      return base.subscribe(topic, handler);
    },
    async close() {
      await base.close?.();
    },
  };
  return { pubsub, events, maxInFlight: () => maxInFlight };
}

describe("recovery.recoverStaleRuns TOAST omission, batched steps & parallel publish", () => {
  test("omits full transcript on stale scan, batches step summaries into 1 query, and preserves all recovery semantics", async () => {
    const w = await setup();
    f = w;
    const oldBeat = new Date(Date.now() - 10 * 60_000);
    const triggers = await w.db
      .insert(schema.messages)
      .values(
        Array.from({ length: 6 }, (_, i) => ({
          orgId: w.org.id,
          channelId: w.general.id,
          authorType: "person" as const,
          authorUserId: w.owner.id,
          body: `stale trigger ${i}`,
        })),
      )
      .returning({ id: schema.messages.id });
    const trigIds = triggers.map((t) => t.id);

    // 0: local (executesHere -> skipped), 1: model resumable, 2: computer brain resumable,
    // 3: cut tool call -> fails with unsaid text, 4: hit MAX_RECOVERIES -> fails with heldWording,
    // 5: null transcript -> fails
    const inserted = await w.db
      .insert(schema.agentRuns)
      .values([
        {
          orgId: w.org.id,
          agentId: w.agent.id,
          channelId: w.general.id,
          threadRootId: must(trigIds[0]),
          triggerMessageId: must(trigIds[0]),
          trigger: "mention",
          hop: 1,
          status: "running",
          heartbeatAt: oldBeat,
          transcript: { messages: [{ role: "assistant", content: "still alive here" }] },
        },
        {
          orgId: w.org.id,
          agentId: w.agent.id,
          channelId: w.general.id,
          threadRootId: must(trigIds[1]),
          triggerMessageId: must(trigIds[1]),
          trigger: "mention",
          hop: 1,
          status: "running",
          heartbeatAt: oldBeat,
          brain: "model",
          transcript: { messages: [{ role: "user", content: "hi" }], postedUpTo: 0 },
        },
        {
          orgId: w.org.id,
          agentId: w.agent.id,
          channelId: w.general.id,
          threadRootId: must(trigIds[2]),
          triggerMessageId: must(trigIds[2]),
          trigger: "mention",
          hop: 1,
          status: "running",
          heartbeatAt: oldBeat,
          brain: "claude_code",
          brainSessionId: "sess-1",
          transcript: {
            turnPrompt: "finish the deploy",
            interruptedTurn: { prompt: "finish the deploy", executed: ["prior_tool"], drops: 1 },
            messages: [{ role: "user", content: "finish" }],
          },
        },
        {
          orgId: w.org.id,
          agentId: w.agent.id,
          channelId: w.general.id,
          threadRootId: must(trigIds[3]),
          triggerMessageId: must(trigIds[3]),
          trigger: "mention",
          hop: 1,
          status: "running",
          heartbeatAt: oldBeat,
          transcript: {
            messages: [
              { role: "assistant", content: "already posted" },
              { role: "assistant", content: "partial unsaid progress" },
            ],
            postedUpTo: 1,
          },
        },
        {
          orgId: w.org.id,
          agentId: w.agent.id,
          channelId: w.general.id,
          threadRootId: must(trigIds[4]),
          triggerMessageId: must(trigIds[4]),
          trigger: "mention",
          hop: 1,
          status: "running",
          heartbeatAt: oldBeat,
          transcript: {
            heldWording: "held final answer wins",
            messages: [{ role: "assistant", content: "ignored rewrite" }],
          },
        },
        {
          orgId: w.org.id,
          agentId: w.agent.id,
          channelId: w.general.id,
          threadRootId: must(trigIds[5]),
          triggerMessageId: must(trigIds[5]),
          trigger: "mention",
          hop: 1,
          status: "running",
          heartbeatAt: oldBeat,
          transcript: null,
        },
      ])
      .returning({ id: schema.agentRuns.id });

    const [localId, modelId, computerId, cutId, maxRecId, nullTrId] = inserted.map((r) => r.id) as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    activeControllers.push([localId, registerRunAbort(localId)]);

    await w.db.insert(schema.agentRunSteps).values([
      // Computer run: old tool before model_call (ignored), then ok_first, err_tool (ignored), ok_second, ok_first (deduped)
      {
        orgId: w.org.id,
        runId: computerId,
        seq: 1,
        kind: "tool_result",
        data: { toolUseId: "call_0", name: "old_tool", isError: false },
      },
      { orgId: w.org.id, runId: computerId, seq: 2, kind: "model_call", data: { model: "fake" } },
      {
        orgId: w.org.id,
        runId: computerId,
        seq: 3,
        kind: "tool_call",
        data: { toolUseId: "call_1", name: "ok_first" },
      },
      {
        orgId: w.org.id,
        runId: computerId,
        seq: 4,
        kind: "tool_result",
        data: { toolUseId: "call_1", name: "ok_first", isError: false },
      },
      {
        orgId: w.org.id,
        runId: computerId,
        seq: 5,
        kind: "tool_call",
        data: { toolUseId: "call_2", name: "err_tool" },
      },
      {
        orgId: w.org.id,
        runId: computerId,
        seq: 6,
        kind: "tool_result",
        data: { toolUseId: "call_2", name: "err_tool", isError: true },
      },
      {
        orgId: w.org.id,
        runId: computerId,
        seq: 7,
        kind: "tool_call",
        data: { toolUseId: "call_3", name: "ok_second" },
      },
      {
        orgId: w.org.id,
        runId: computerId,
        seq: 8,
        kind: "tool_result",
        data: { toolUseId: "call_3", name: "ok_second", isError: false },
      },
      {
        orgId: w.org.id,
        runId: computerId,
        seq: 9,
        kind: "tool_call",
        data: { toolUseId: "call_4", name: "ok_first" },
      },
      {
        orgId: w.org.id,
        runId: computerId,
        seq: 10,
        kind: "tool_result",
        data: { toolUseId: "call_4", name: "ok_first", isError: false },
      },
      // Cut tool run: tool_call without tool_result
      { orgId: w.org.id, runId: cutId, seq: 1, kind: "tool_call", data: { toolUseId: "cut_1", name: "deploy" } },
      // Max recoveries run: 2 prior recovered error steps
      { orgId: w.org.id, runId: maxRecId, seq: 1, kind: "error", data: { reason: "recovered" } },
      { orgId: w.org.id, runId: maxRecId, seq: 2, kind: "error", data: { reason: "recovered" } },
    ]);

    // Add pending approval and pending secret on cutId so failInterrupted publishes both in parallel.
    await w.db.insert(schema.approvals).values({
      orgId: w.org.id,
      agentId: w.agent.id,
      channelId: w.general.id,
      threadRootId: must(trigIds[3]),
      runId: cutId,
      toolUseId: "cut_1",
      tool: "deploy",
      scope: "",
      actionHash: "h1",
      title: "Deploy app",
      params: {},
      status: "pending",
      expiresAt: new Date(Date.now() + 3600_000),
    });
    await w.db.insert(schema.secretRequests).values({
      orgId: w.org.id,
      agentId: w.agent.id,
      channelId: w.general.id,
      runId: cutId,
      toolUseId: "sec_1",
      requestedForUserId: w.owner.id,
      name: "DEPLOY_KEY",
      purpose: "deploy",
      targetKind: "env",
      publicKey: "pk",
      status: "pending",
      expiresAt: new Date(Date.now() + 3600_000),
    });

    const tracker = createTrackingPubSub({
      holdUntilAtLeast: {
        predicate: (e) => e.type === "secret.updated" || e.type === "approval.decided",
        count: 2,
      },
    });

    let out: Awaited<ReturnType<typeof recoverStaleRuns>> | undefined;
    const stmts = await statementsDuring(async () => {
      out = await recoverStaleRuns({ db: w.db, pubsub: tracker.pubsub });
    });

    expect(out?.resumed).toEqual([modelId, computerId]);
    expect(out?.failed).toEqual([cutId, maxRecId, nullTrId]);

    // Zero full `transcript` SELECTs across the entire sweep.
    expect(fullTranscriptSelects(stmts)).toEqual([]);

    // Exactly ONE batched SELECT over agent_run_steps for all 5 candidate runs (never 5 N+1 queries).
    const stepSelects = stmts.filter((s) => {
      const low = s.toLowerCase();
      return low.includes('"agent_run_steps"') && !low.trimStart().startsWith("insert");
    });
    expect(stepSelects.length).toBe(1);

    // Computer brain run preserved interruptedTurn metadata and ascending deduplicated tool order.
    const [compRow] = await w.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, computerId));
    expect((compRow?.transcript as { interruptedTurn?: unknown })?.interruptedTurn).toEqual({
      prompt: "finish the deploy",
      executed: ["prior_tool", "ok_first", "ok_second"],
      drops: 1,
      cause: "restart",
    });

    // Cut run posted unsaid progress; max-recoveries run posted heldWording.
    const posted = await w.db
      .select({ runId: schema.messages.agentRunId, body: schema.messages.body })
      .from(schema.messages)
      .where(inArray(schema.messages.agentRunId, [cutId, maxRecId]));
    expect(posted.find((m) => m.runId === cutId)?.body).toContain("partial unsaid progress");
    expect(posted.find((m) => m.runId === cutId)?.body).not.toContain("already posted");
    expect(posted.find((m) => m.runId === maxRecId)?.body).toContain("held final answer wins");
    expect(posted.find((m) => m.runId === maxRecId)?.body).not.toContain("ignored rewrite");

    // Closed secret and closed approval published concurrently.
    expect(tracker.maxInFlight()).toBe(2);
  });

  test("skips agent_run_steps query completely when all stale runs execute in this process", async () => {
    const w = await setup();
    f = w;
    const oldBeat = new Date(Date.now() - 10 * 60_000);
    const trigger = await insertMessage(w.db, {
      orgId: w.org.id,
      channelId: w.general.id,
      author: { type: "person", userId: w.owner.id },
      body: "local run",
    });
    const [run] = await w.db
      .insert(schema.agentRuns)
      .values({
        orgId: w.org.id,
        agentId: w.agent.id,
        channelId: w.general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "running",
        heartbeatAt: oldBeat,
        transcript: { messages: [] },
      })
      .returning({ id: schema.agentRuns.id });
    const runId = must(run?.id);
    activeControllers.push([runId, registerRunAbort(runId)]);

    const stmts = await statementsDuring(() => recoverStaleRuns({ db: w.db, pubsub: w.pubsub }));
    expect(fullTranscriptSelects(stmts)).toEqual([]);
    expect(stmts.filter((s) => s.toLowerCase().includes('"agent_run_steps"'))).toEqual([]);
  });
});

describe("continuation TOAST omission", () => {
  test("reportRunFailure and reportDroppedMentions omit agent_runs.transcript and preserve notices", async () => {
    const w = await setup();
    f = w;
    const other = await createAgent(
      w.db,
      w.owner.id,
      w.org.id,
      { name: "Helper", handle: "helper", model: "auto", ownerUserId: w.owner.id },
      { model: "auto" },
    );
    const trigger = await insertMessage(w.db, {
      orgId: w.org.id,
      channelId: w.general.id,
      author: { type: "person", userId: w.owner.id },
      body: "start",
    });
    const [senderRunRow] = await w.db
      .insert(schema.agentRuns)
      .values({
        orgId: w.org.id,
        agentId: w.agent.id,
        channelId: w.general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "done",
        transcript: { messages: [{ role: "user", content: "big payload" }] },
      })
      .returning();
    const senderRun = must(senderRunRow);
    const mentionMsg = await insertMessage(w.db, {
      orgId: w.org.id,
      channelId: w.general.id,
      author: { type: "agent", agentId: w.agent.id, runId: senderRun.id, hop: 1 },
      body: "@helper help",
    });
    const [failedRunRow] = await w.db
      .insert(schema.agentRuns)
      .values({
        orgId: w.org.id,
        agentId: other.id,
        channelId: w.general.id,
        threadRootId: mentionMsg.id,
        triggerMessageId: mentionMsg.id,
        trigger: "mention",
        hop: 2,
        status: "failed",
        error: "provider_error: boom",
      })
      .returning();
    const failedRun = must(failedRunRow);

    const stmts = await statementsDuring(async () => {
      await reportRunFailure({ db: w.db, pubsub: w.pubsub }, failedRun, "provider_error: boom");
      await reportDroppedMentions(
        { db: w.db, pubsub: w.pubsub },
        { id: mentionMsg.id, orgId: w.org.id, agentRunId: senderRun.id },
        [{ agentId: other.id, handle: other.handle, reason: "audience" }],
      );
    });

    expect(fullTranscriptSelects(stmts)).toEqual([]);
    const agentSelects = stmts.filter(
      (s) => s.toLowerCase().includes('from "agents"') && s.toLowerCase().includes("in ("),
    );
    for (const s of agentSelects) expect(s.toLowerCase()).not.toContain('"instructions"');

    const notices = await w.db
      .select({ meta: schema.messages.meta })
      .from(schema.messages)
      .where(and(eq(schema.messages.orgId, w.org.id), eq(schema.messages.authorAgentId, w.agent.id)));
    const kinds = notices.map((n) => (n.meta.notice as { kind?: string } | undefined)?.kind).filter(Boolean);
    expect(kinds).toContain("consult_reply");
    expect(kinds).toContain("wake_skipped");
  });
});

describe("missions-engine TOAST omission & parallel approval cancellation", () => {
  test("keepGoingBlocker, keepMissionGoing, and cancelRuns omit full transcript and preserve verdict/detachedWaits semantics", async () => {
    const w = await setup();
    f = w;
    const rootMsg = await insertMessage(w.db, {
      orgId: w.org.id,
      channelId: w.general.id,
      author: { type: "person", userId: w.owner.id },
      body: "mission root",
    });
    const [machineRow] = await w.db
      .insert(schema.machines)
      .values({
        orgId: w.org.id,
        name: "box",
        tokenHash: `h_${crypto.randomUUID()}`,
        pairedByUserId: w.owner.id,
      })
      .returning();
    const machine = must(machineRow);
    const [missionRow] = await w.db
      .insert(schema.missions)
      .values({
        orgId: w.org.id,
        agentId: w.agent.id,
        channelId: w.general.id,
        threadRootId: rootMsg.id,
        ownerId: w.owner.id,
        title: "Mission",
        goal: "Goal",
        status: "active",
        executor: "agent",
        machineId: machine.id,
        mainSessionId: crypto.randomUUID(),
      })
      .returning();
    const mission = must(missionRow);
    await w.db.insert(schema.missionPlanVersions).values({
      orgId: w.org.id,
      missionId: mission.id,
      version: 1,
      items: [{ id: "1", title: "Step 1", status: "todo" }],
    });

    const [runRow] = await w.db
      .insert(schema.agentRuns)
      .values({
        orgId: w.org.id,
        agentId: w.agent.id,
        channelId: w.general.id,
        threadRootId: rootMsg.id,
        triggerMessageId: rootMsg.id,
        trigger: "mention",
        hop: 1,
        status: "done",
        transcript: { followThroughVerdict: "waiting", messages: [{ role: "user", content: "large" }] },
      })
      .returning();
    const run = must(runRow);

    // 1. followThroughVerdict === "waiting" -> "asked_person"
    const blocker1: { value: string | null } = { value: null };
    const stmts1 = await statementsDuring(async () => {
      blocker1.value = await keepGoingBlocker(w.db, mission);
    });
    expect(blocker1.value).toBe("asked_person");
    expect(fullTranscriptSelects(stmts1)).toEqual([]);

    // 2. detachedWaits present -> "wakes_later"
    await w.db
      .update(schema.agentRuns)
      .set({ transcript: { followThroughVerdict: "done", detachedWaits: [{ waitId: Bun.randomUUIDv7() }] } })
      .where(eq(schema.agentRuns.id, run.id));
    const blocker2: { value: string | null } = { value: null };
    const stmts2 = await statementsDuring(async () => {
      blocker2.value = await keepGoingBlocker(w.db, mission);
    });
    expect(blocker2.value).toBe("wakes_later");
    expect(fullTranscriptSelects(stmts2)).toEqual([]);

    // 3. null transcript -> null blocker, keepMissionGoing omits full transcript
    await w.db.update(schema.agentRuns).set({ transcript: null }).where(eq(schema.agentRuns.id, run.id));
    const blocker3: { value: string | null } = { value: "unexpected" };
    const stmts3 = await statementsDuring(async () => {
      blocker3.value = await keepGoingBlocker(w.db, mission);
    });
    expect(blocker3.value).toBeNull();
    expect(fullTranscriptSelects(stmts3)).toEqual([]);

    const stmtsKeep = await statementsDuring(() => keepMissionGoing(w.missionDeps, mission.id));
    expect(fullTranscriptSelects(stmtsKeep)).toEqual([]);

    // 4. cancelRuns omits full transcript and publishes multiple canceled approvals concurrently
    const activeTrig = await insertMessage(w.db, {
      orgId: w.org.id,
      channelId: w.general.id,
      threadId: rootMsg.id,
      author: { type: "person", userId: w.owner.id },
      body: "active run",
    });
    const [activeRunRow] = await w.db
      .insert(schema.agentRuns)
      .values({
        orgId: w.org.id,
        agentId: w.agent.id,
        channelId: w.general.id,
        threadRootId: rootMsg.id,
        triggerMessageId: activeTrig.id,
        trigger: "mention",
        hop: 1,
        status: "waiting_approval",
        transcript: { messages: [{ role: "user", content: "big" }] },
      })
      .returning();
    const activeRun = must(activeRunRow);
    await w.db.insert(schema.approvals).values([
      {
        orgId: w.org.id,
        agentId: w.agent.id,
        channelId: w.general.id,
        threadRootId: rootMsg.id,
        runId: activeRun.id,
        toolUseId: "tu_1",
        tool: "deploy",
        scope: "",
        actionHash: "h1",
        title: "Deploy 1",
        params: {},
        status: "pending",
        expiresAt: new Date(Date.now() + 3600_000),
      },
      {
        orgId: w.org.id,
        agentId: w.agent.id,
        channelId: w.general.id,
        threadRootId: rootMsg.id,
        runId: activeRun.id,
        toolUseId: "tu_2",
        tool: "deploy",
        scope: "",
        actionHash: "h2",
        title: "Deploy 2",
        params: {},
        status: "pending",
        expiresAt: new Date(Date.now() + 3600_000),
      },
    ]);
    const tracker = createTrackingPubSub({
      holdUntilAtLeast: {
        predicate: (e) => e.type === "approval.decided",
        count: 2,
      },
    });
    const engine = createMissionEngine({ db: w.db, pubsub: tracker.pubsub });
    const stmtsCancel = await statementsDuring(() =>
      engine.cancelRuns({
        orgId: w.org.id,
        agentId: w.agent.id,
        channelId: w.general.id,
        threadRootId: rootMsg.id,
        actorId: w.owner.id,
        reason: "stopped",
      }),
    );
    expect(fullTranscriptSelects(stmtsCancel)).toEqual([]);
    expect(tracker.maxInFlight()).toBeGreaterThanOrEqual(2);
  });
});

describe("approval-grants.grantCovering caching, pre-filtering & parity", () => {
  test("short-circuits unmatched tools in 1 query, uses caches in 1 query, and preserves granter/command semantics", async () => {
    const w = await setup();
    f = w;
    const admin1 = await addMember(w.db, w.org.id, "admin", "Alice Admin");
    const member1 = await addMember(w.db, w.org.id, "member", "Bob Member");
    const expiresAt = new Date(Date.now() + 3600_000);

    await w.db.insert(schema.approvalGrants).values([
      // Non-deciding member grant must be ignored
      {
        orgId: w.org.id,
        agentId: w.agent.id,
        channelId: w.general.id,
        connectionId: null,
        tool: "deploy_app",
        action: ANY_ACTION,
        grantedByUserId: member1.id,
        expiresAt,
      },
      // Admin grants multi-action exact cover
      {
        orgId: w.org.id,
        agentId: w.agent.id,
        channelId: w.general.id,
        connectionId: null,
        tool: "deploy_app",
        action: "build",
        grantedByUserId: admin1.id,
        expiresAt,
      },
      {
        orgId: w.org.id,
        agentId: w.agent.id,
        channelId: w.general.id,
        connectionId: null,
        tool: "deploy_app",
        action: "ship",
        grantedByUserId: w.owner.id,
        expiresAt,
      },
      // Command grant with ANY_ACTION must NEVER cover command kind
      {
        orgId: w.org.id,
        agentId: w.agent.id,
        channelId: w.general.id,
        connectionId: null,
        tool: COMMAND_RULE_TOOL,
        action: ANY_ACTION,
        grantedByUserId: w.owner.id,
        expiresAt,
      },
    ]);

    const scope = { orgId: w.org.id, agentId: w.agent.id, channelId: w.general.id, connectionId: null };

    // Unmatched tool: 1 SQL query only (does not hit agents/members/users).
    const unmatched = await countQueries(() =>
      grantCovering(w.db, scope, "unrelated_tool", [{ tool: "unrelated_tool", actions: ["x"] }]),
    );
    expect(unmatched.result).toBeNull();
    expect(unmatched.queries).toBe(1);

    // Command kind ignores ANY_ACTION grant.
    const cmdCover = await grantCovering(w.db, scope, COMMAND_RULE_TOOL, [
      { tool: COMMAND_RULE_TOOL, actions: ["git push"] },
    ]);
    expect(cmdCover).toBeNull();

    // Multi-action kind skips non-deciding member1's `*` grant, matches admin1 + owner exact grants.
    const matched = await grantCovering(w.db, scope, "deploy_app", [
      { tool: "deploy_app", actions: ["build", "missing"] },
      { tool: "deploy_app", actions: ["build", "ship"] },
    ]);
    expect(matched?.ids.length).toBe(2);
    expect(matched?.by).toBe("Alice Admin");

    // With caches enabled and warm, grantCovering runs in 1 SQL query (just approval_grants).
    enableCaches(true);
    await grantCovering(w.db, scope, "deploy_app", [{ tool: "deploy_app", actions: ["build", "ship"] }]);
    const cached = await countQueries(() =>
      grantCovering(w.db, scope, "deploy_app", [{ tool: "deploy_app", actions: ["build", "ship"] }]),
    );
    expect(cached.result?.by).toBe("Alice Admin");
    expect(cached.queries).toBe(1);

    // Cache invalidation on user rename is immediately observed.
    await w.db.update(schema.users).set({ name: "Alice Renamed" }).where(eq(schema.users.id, admin1.id));
    caches.userNames.delete(admin1.id);
    const renamed = await grantCovering(w.db, scope, "deploy_app", [
      { tool: "deploy_app", actions: ["build", "ship"] },
    ]);
    expect(renamed?.by).toBe("Alice Renamed");

    // Transaction read bypasses shared cache and sees uncommitted changes.
    await w.db.transaction(async (tx) => {
      await tx.update(schema.users).set({ name: "Alice InTx" }).where(eq(schema.users.id, admin1.id));
      const inTx = await grantCovering(tx, scope, "deploy_app", [{ tool: "deploy_app", actions: ["build", "ship"] }]);
      expect(inTx?.by).toBe("Alice InTx");
    });
  });
});

describe("run-tools.publishPauseCards ordering & concurrency", () => {
  test("publishes all messages before cards, runs distinct pause categories concurrently, and keeps same-card approvals ordered", async () => {
    const w = await setup();
    f = w;
    const trigger = await insertMessage(w.db, {
      orgId: w.org.id,
      channelId: w.general.id,
      author: { type: "person", userId: w.owner.id },
      body: "pause",
    });
    const [runRow] = await w.db
      .insert(schema.agentRuns)
      .values({
        orgId: w.org.id,
        agentId: w.agent.id,
        channelId: w.general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "waiting_approval",
      })
      .returning();
    const run = must(runRow);

    const msg1 = await insertMessage(w.db, {
      orgId: w.org.id,
      channelId: w.general.id,
      author: { type: "agent", agentId: w.agent.id, runId: run.id, hop: 1 },
      body: "Approval card 1",
    });
    const msg2 = await insertMessage(w.db, {
      orgId: w.org.id,
      channelId: w.general.id,
      author: { type: "agent", agentId: w.agent.id, runId: run.id, hop: 1 },
      body: "Question card",
    });
    const msg3 = await insertMessage(w.db, {
      orgId: w.org.id,
      channelId: w.general.id,
      author: { type: "agent", agentId: w.agent.id, runId: run.id, hop: 1 },
      body: "Secret card",
    });

    const [a1Row, a2Row] = await w.db
      .insert(schema.approvals)
      .values([
        {
          orgId: w.org.id,
          agentId: w.agent.id,
          channelId: w.general.id,
          threadRootId: trigger.id,
          runId: run.id,
          messageId: msg1.id,
          toolUseId: "tu_1",
          tool: "deploy",
          scope: "",
          actionHash: "h1",
          title: "First on card",
          params: {},
          status: "pending",
          expiresAt: new Date(Date.now() + 3600_000),
        },
        {
          orgId: w.org.id,
          agentId: w.agent.id,
          channelId: w.general.id,
          threadRootId: trigger.id,
          runId: run.id,
          messageId: msg1.id,
          toolUseId: "tu_2",
          tool: "deploy",
          scope: "",
          actionHash: "h2",
          title: "Second on card",
          params: {},
          status: "pending",
          expiresAt: new Date(Date.now() + 3600_000),
        },
      ])
      .returning();
    const a1 = must(a1Row);
    const a2 = must(a2Row);
    const [q1Row] = await w.db
      .insert(schema.agentQuestions)
      .values({
        orgId: w.org.id,
        agentId: w.agent.id,
        channelId: w.general.id,
        runId: run.id,
        messageId: msg2.id,
        toolUseId: "tu_q",
        requestedForUserId: w.owner.id,
        text: "Proceed?",
        status: "open",
        expiresAt: new Date(Date.now() + 3600_000),
      })
      .returning();
    const q1 = must(q1Row);
    const [s1Row] = await w.db
      .insert(schema.secretRequests)
      .values({
        orgId: w.org.id,
        agentId: w.agent.id,
        channelId: w.general.id,
        runId: run.id,
        messageId: msg3.id,
        toolUseId: "tu_s",
        requestedForUserId: w.owner.id,
        name: "API_TOKEN",
        purpose: "call API",
        targetKind: "env",
        publicKey: "pk",
        status: "pending",
        expiresAt: new Date(Date.now() + 3600_000),
      })
      .returning();
    const s1 = must(s1Row);

    const tracker = createTrackingPubSub({
      holdUntilAtLeast: {
        predicate: (e) => e.type === "approval.created" || e.type === "question.asked" || e.type === "secret.requested",
        count: 3,
      },
    });

    await publishPauseCards(
      { db: w.db, pubsub: tracker.pubsub },
      { orgId: w.org.id },
      {
        messages: [msg1, msg2, msg3],
        withReceipts: [msg1.id],
        approvals: [a1, a2],
        superseded: [],
        questions: [q1],
        secrets: [s1],
      },
    );

    const types = tracker.events.map((e) => e.event.type);
    const lastMessageIdx = types.lastIndexOf("message.created");
    const firstCardIdx = types.findIndex(
      (t) => t === "message.actions" || t === "approval.created" || t === "question.asked" || t === "secret.requested",
    );
    expect(lastMessageIdx).toBeGreaterThanOrEqual(0);
    expect(firstCardIdx).toBeGreaterThan(lastMessageIdx);

    // Distinct card categories overlapped concurrently.
    expect(tracker.maxInFlight()).toBeGreaterThanOrEqual(3);

    // Both approvals on the same card preserved channel order (a1 before a2).
    const channelApprovals = tracker.events
      .filter((e) => e.topic.startsWith("channel:") && e.event.type === "approval.created")
      .map((e) => (e.event.approval as { id: string }).id);
    expect(channelApprovals).toEqual([a1.id, a2.id]);
  });
});

describe("secrets batching & parallel publish", () => {
  test("supersedeOlderSecretRequests batches DB work in 1 tx and publishes updates concurrently", async () => {
    const w = await setup();
    f = w;
    const trigger = await insertMessage(w.db, {
      orgId: w.org.id,
      channelId: w.general.id,
      author: { type: "person", userId: w.owner.id },
      body: "secrets",
    });
    const [runRow] = await w.db
      .insert(schema.agentRuns)
      .values({
        orgId: w.org.id,
        agentId: w.agent.id,
        channelId: w.general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "waiting_input",
      })
      .returning();
    const run = must(runRow);

    const msgIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const m = await insertMessage(w.db, {
        orgId: w.org.id,
        channelId: w.general.id,
        author: { type: "agent", agentId: w.agent.id, runId: run.id, hop: 1 },
        body: `Secret ${i}`,
        meta: { secretRequest: { status: "pending" } },
      });
      msgIds.push(m.id);
      await w.db.insert(schema.secretRequests).values({
        orgId: w.org.id,
        agentId: w.agent.id,
        channelId: w.general.id,
        runId: run.id,
        messageId: m.id,
        toolUseId: `tu_${i}`,
        requestedForUserId: w.owner.id,
        name: "NPM_TOKEN",
        purpose: "publish",
        targetKind: "env",
        publicKey: "pk",
        status: i === 0 ? "canceled" : "pending",
        expiresAt: new Date(Date.now() + 3600_000),
      });
    }
    const [newerRow] = await w.db
      .insert(schema.secretRequests)
      .values({
        orgId: w.org.id,
        agentId: w.agent.id,
        channelId: w.general.id,
        runId: run.id,
        toolUseId: "tu_newer",
        requestedForUserId: w.owner.id,
        name: "NPM_TOKEN",
        purpose: "publish newer",
        targetKind: "env",
        publicKey: "pk",
        status: "pending",
        expiresAt: new Date(Date.now() + 3600_000),
      })
      .returning();
    const newer = must(newerRow);

    const tracker = createTrackingPubSub({
      holdUntilAtLeast: { predicate: (e) => e.type === "secret.updated", count: 5 },
    });
    const { queries } = await countQueries(() =>
      supersedeOlderSecretRequests({ db: w.db, pubsub: tracker.pubsub }, newer),
    );

    // Constant batched DB queries (select older + 2 batch updates + 1 batch message sync + 1 batch outbox insert + 5 notification resolves = 10, vs 25+ N+1 previously).
    expect(queries).toBeLessThanOrEqual(11);
    expect(tracker.maxInFlight()).toBe(5);

    // Every older card message now points at newer.id.
    const msgs = await w.db
      .select({ id: schema.messages.id, meta: schema.messages.meta })
      .from(schema.messages)
      .where(inArray(schema.messages.id, msgIds));
    for (const m of msgs) {
      expect((m.meta.secretRequest as { supersededBy?: string })?.supersededBy).toBe(newer.id);
    }

    // 4 pending rows each queued resume + discard (8 jobs); already-canceled row queued 0.
    const jobs = await w.db.select().from(schema.outbox).where(eq(schema.outbox.orgId, w.org.id));
    expect(jobs.filter((j) => j.kind === "agent_run.execute").length).toBe(4);
    expect(jobs.filter((j) => j.kind === "secret.discard").length).toBe(4);
  });

  test("cancelSecretRequestsFor and cancelSecretRequests batch message sync and outbox inserts in constant queries", async () => {
    const w = await setup();
    f = w;
    const leaver = await addMember(w.db, w.org.id, "member", "Leaver");
    const trigger = await insertMessage(w.db, {
      orgId: w.org.id,
      channelId: w.general.id,
      author: { type: "person", userId: w.owner.id },
      body: "cancel secrets",
    });
    const [runRow] = await w.db
      .insert(schema.agentRuns)
      .values({
        orgId: w.org.id,
        agentId: w.agent.id,
        channelId: w.general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "waiting_input",
      })
      .returning();
    const run = must(runRow);

    const msgIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const m = await insertMessage(w.db, {
        orgId: w.org.id,
        channelId: w.general.id,
        author: { type: "agent", agentId: w.agent.id, runId: run.id, hop: 1 },
        body: `Leaver secret ${i}`,
        meta: { secretRequest: { status: "pending" } },
      });
      msgIds.push(m.id);
      await w.db.insert(schema.secretRequests).values({
        orgId: w.org.id,
        agentId: w.agent.id,
        channelId: w.general.id,
        runId: run.id,
        messageId: m.id,
        toolUseId: `tu_l_${i}`,
        requestedForUserId: leaver.id,
        name: `LEAVER_KEY_${i}`,
        purpose: "test",
        targetKind: "env",
        publicKey: "pk",
        status: "pending",
        expiresAt: new Date(Date.now() + 3600_000),
      });
    }

    const forRes = await countQueries(() => w.db.transaction((tx) => cancelSecretRequestsFor(tx, w.org.id, leaver.id)));
    expect(forRes.result.length).toBe(5);
    // 1 update secret_requests + 1 batched message sync + 1 batched outbox insert = 3 SQL statements!
    expect(forRes.queries).toBe(3);

    const msgs = await w.db
      .select({ meta: schema.messages.meta })
      .from(schema.messages)
      .where(inArray(schema.messages.id, msgIds));
    for (const m of msgs) {
      expect((m.meta.secretRequest as { status?: string; endReason?: string })?.status).toBe("canceled");
      expect((m.meta.secretRequest as { endReason?: string })?.endReason).toBe("person_left");
    }

    // Now test cancelSecretRequests on 5 pending requests of a stopped run.
    for (let i = 0; i < 5; i++) {
      await w.db.insert(schema.secretRequests).values({
        orgId: w.org.id,
        agentId: w.agent.id,
        channelId: w.general.id,
        runId: run.id,
        toolUseId: `tu_r_${i}`,
        requestedForUserId: w.owner.id,
        name: `RUN_KEY_${i}`,
        purpose: "test",
        targetKind: "env",
        publicKey: "pk",
        status: "pending",
        expiresAt: new Date(Date.now() + 3600_000),
      });
    }
    const runRes = await countQueries(() => w.db.transaction((tx) => cancelSecretRequests(tx, run.id)));
    expect(runRes.result.length).toBe(5);
    // 1 update secret_requests + 1 batched outbox insert = 2 SQL statements!
    expect(runRes.queries).toBe(2);

    const jobs = await w.db.select().from(schema.outbox).where(eq(schema.outbox.orgId, w.org.id));
    expect(jobs.filter((j) => j.kind === "agent_run.execute").length).toBe(5);
    expect(jobs.filter((j) => j.kind === "secret.discard").length).toBe(10);
  });
});
