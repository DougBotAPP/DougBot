import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import {
  addRunStep,
  agentWorkFor,
  buildTeamDay,
  createAgent,
  createChannel,
  createIssue,
  createOrganization,
  liveSummary,
  liveWork,
  loadAgentStatuses,
  loadDelegatorAgentStats,
  operatorRuns,
  taskManager,
  workViews,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

const WORDS = [
  "function",
  "return",
  "const",
  "async",
  "await",
  "channel",
  "message",
  "agent",
  "transcript",
  "waiting",
  "approval",
  "workspace",
  "postgres",
  "query",
  "buffer",
  "result",
  "error",
  "status",
  "payload",
  "context",
  "history",
  "system",
  "prompt",
  "tool_use",
  "tool_result",
  "content",
  "thinking",
  "execution",
  "duration",
  "summary",
  "project",
  "issue",
  "comment",
  "artifact",
  "document",
  "schedule",
  "routine",
  "machine",
  "session",
  "account",
];

/** Realistic semi-compressible JSONB transcript large enough to be stored out-of-line in Postgres TOAST. */
function toastedTranscript(seed: number, targetKb = 200, extra: Record<string, unknown> = {}): Record<string, unknown> {
  let s = (seed * 2654435761) >>> 0;
  const next = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s;
  };
  const messages: { role: string; content: string }[] = [];
  let bytes = 0;
  let k = 0;
  while (bytes < targetKb * 1024) {
    const parts: string[] = [];
    for (let w = 0; w < 350; w++) {
      parts.push(WORDS[next() % WORDS.length] + (w % 11 === 0 ? `_${next() % 99999}` : ""));
    }
    const content = parts.join(" ");
    messages.push({ role: k % 2 === 0 ? "user" : "assistant", content });
    bytes += content.length + 40;
    k++;
  }
  return { messages, ...extra };
}

let f: Fixture | undefined;
let rawDbClose: (() => Promise<void>) | undefined;

afterEach(async () => {
  const cur = f;
  f = undefined;
  await cur?.close();
  const close = rawDbClose;
  rawDbClose = undefined;
  await close?.();
});

async function insertRawMessage(
  db: Fixture["db"],
  opts: {
    orgId: string;
    channelId: string;
    userId?: string;
    agentId?: string;
    threadId?: string | null;
    body?: string;
    meta?: Record<string, unknown>;
    createdAt?: Date;
  },
) {
  const id = Bun.randomUUIDv7();
  await db.insert(schema.messages).values({
    id,
    orgId: opts.orgId,
    channelId: opts.channelId,
    threadId: opts.threadId ?? null,
    authorType: opts.agentId ? "agent" : "person",
    authorUserId: opts.userId ?? null,
    authorAgentId: opts.agentId ?? null,
    body: opts.body ?? "hello",
    meta: opts.meta ?? {},
    createdAt: opts.createdAt ?? new Date(),
  });
  return id;
}

describe("transcript TOAST-guarded reads: behavioral equivalence", () => {
  test("workViews handles latest run selection, sub-states, recovery, pauses, questions, queues, issues and terminal catch-up", async () => {
    const fx = await setup();
    f = fx;
    const otherChannel = await createChannel(fx.db, fx.owner.id, fx.org.id, { name: "other", visibility: "public" });
    const issue = await createIssue({ db: fx.db }, { type: "person", userId: fx.owner.id }, fx.org.id, {
      title: "Linked task",
      description: "desc",
      channelId: fx.general.id,
    });
    const machineId = crypto.randomUUID();
    const now = Date.now();

    const makeWork = async (opts: {
      title: string;
      status: "queued" | "live" | "done" | "failed" | "canceled";
      createdOffsetMs?: number;
      issueId?: string | null;
      resultMessageId?: string | null;
    }) => {
      const id = Bun.randomUUIDv7();
      const createdAt = new Date(now + (opts.createdOffsetMs ?? 0));
      const anchorMessageId = await insertRawMessage(fx.db, {
        orgId: fx.org.id,
        channelId: fx.general.id,
        agentId: fx.agent.id,
        body: opts.title,
        meta: { longWork: { id } },
        createdAt,
      });
      await fx.db.insert(schema.agentWorks).values({
        id,
        orgId: fx.org.id,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        anchorMessageId,
        ownThread: true,
        title: opts.title,
        status: opts.status,
        how: "agent",
        requestedByUserId: fx.owner.id,
        issueId: opts.issueId ?? null,
        resultMessageId: opts.resultMessageId ?? null,
        startedAt: createdAt,
        createdAt,
        lastUpdateAt: createdAt,
        finishedAt: opts.status === "done" || opts.status === "failed" || opts.status === "canceled" ? createdAt : null,
      });
      return { id, anchorMessageId };
    };

    const addRun = async (opts: {
      id?: string;
      workId: string;
      status: (typeof schema.agentRunStatusEnum.enumValues)[number];
      createdAt: Date;
      transcript?: Record<string, unknown> | null;
      waitingMachineId?: string | null;
      error?: string | null;
      replyMessageId?: string | null;
      finishedAt?: Date | null;
    }) => {
      const triggerId = await insertRawMessage(fx.db, {
        orgId: fx.org.id,
        channelId: fx.general.id,
        userId: fx.owner.id,
        body: "trigger",
        createdAt: opts.createdAt,
      });
      const id = opts.id ?? Bun.randomUUIDv7();
      await fx.db.insert(schema.agentRuns).values({
        id,
        orgId: fx.org.id,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        threadRootId: triggerId,
        triggerMessageId: triggerId,
        trigger: "mention",
        hop: 1,
        status: opts.status,
        workId: opts.workId,
        transcript: opts.transcript ?? null,
        waitingMachineId: opts.waitingMachineId ?? null,
        error: opts.error ?? null,
        replyMessageId: opts.replyMessageId ?? null,
        createdAt: opts.createdAt,
        finishedAt: opts.finishedAt ?? null,
        updatedAt: opts.createdAt,
      });
      return id;
    };

    // 1. Multiple historical runs with identical createdAt tie-broken by id DESC:
    //    older waiting_input run with workRecovery/waitingForBrain must NOT bleed into latest done run.
    const wHistory = await makeWork({ title: "History tie-break", status: "done", issueId: issue.id });
    const tieAt = new Date(now - 10_000);
    const oldRunId = "01900000-0000-7000-8000-000000000001";
    const latestRunId = "01900000-0000-7000-8000-000000000009";
    await addRun({
      id: oldRunId,
      workId: wHistory.id,
      status: "waiting_input",
      createdAt: tieAt,
      transcript: {
        waitingForBrain: { code: "plan_limit", resetsAt: "2026-12-30T00:00:00.000Z" },
        workRecovery: { attempts: 2 },
      },
    });
    await addRun({ id: latestRunId, workId: wHistory.id, status: "done", createdAt: tieAt, finishedAt: tieAt });

    // 2. Live/working & live/waiting_approval
    const wWorking = await makeWork({ title: "Working", status: "live" });
    const workingRun = await addRun({
      workId: wWorking.id,
      status: "running",
      createdAt: new Date(now - 9_000),
      // Stale waitingForBrain on a running run must be ignored.
      transcript: { waitingForBrain: { code: "plan_limit", resetsAt: "2026-12-30T00:00:00.000Z" } },
    });
    const wApproval = await makeWork({ title: "Approval", status: "live" });
    await addRun({ workId: wApproval.id, status: "waiting_approval", createdAt: new Date(now - 8_000) });

    // 3. Live/waiting_input: plan_limit with resetsAt, usage_pause with until, work_queue, machine_dropped, workRecovery, plain offline
    const wPlan = await makeWork({ title: "Plan pause", status: "live" });
    await addRun({
      workId: wPlan.id,
      status: "waiting_input",
      createdAt: new Date(now - 7_000),
      transcript: { waitingForBrain: { code: "plan_limit", resetsAt: "2026-12-30T05:00:00.000Z" } },
    });

    const wUsage = await makeWork({ title: "Usage pause", status: "live" });
    await addRun({
      workId: wUsage.id,
      status: "waiting_input",
      createdAt: new Date(now - 6_500),
      transcript: { waitingForBrain: { code: "usage_pause", until: "2026-12-30T06:00:00.000Z" } },
    });

    const wDropped = await makeWork({ title: "Dropped", status: "live" });
    await addRun({
      workId: wDropped.id,
      status: "waiting_input",
      waitingMachineId: machineId,
      createdAt: new Date(now - 6_000),
      transcript: { waitingForBrain: { code: "machine_dropped" } },
    });

    const wRecovery = await makeWork({ title: "Recovery", status: "live" });
    await addRun({
      workId: wRecovery.id,
      status: "waiting_input",
      waitingMachineId: machineId,
      createdAt: new Date(now - 5_500),
      transcript: {
        waitingForBrain: { code: "machine_offline" },
        workRecovery: { attempts: 1, machineId, since: now - 5_500 },
      },
    });

    const wOffline = await makeWork({ title: "Offline no recovery", status: "live" });
    await addRun({
      workId: wOffline.id,
      status: "waiting_input",
      waitingMachineId: machineId,
      createdAt: new Date(now - 5_000),
      transcript: { waitingForBrain: { code: "machine_offline" } },
    });

    // 4. Live/waiting_input asking a question: ignore older run's question and other channel's question.
    const wQuestion = await makeWork({ title: "Question", status: "live" });
    const oldQuestionRun = await addRun({
      workId: wQuestion.id,
      status: "waiting_input",
      createdAt: new Date(now - 4_500),
    });
    const latestQuestionRun = await addRun({
      workId: wQuestion.id,
      status: "waiting_input",
      createdAt: new Date(now - 4_000),
    });
    await f.db.insert(schema.agentQuestions).values([
      {
        orgId: f.org.id,
        runId: oldQuestionRun,
        agentId: f.agent.id,
        channelId: f.general.id,
        toolUseId: "tu_old",
        text: "Old question should be ignored",
        expiresAt: new Date(now + 3600_000),
        createdAt: new Date(now - 4_400),
      },
      {
        orgId: f.org.id,
        runId: latestQuestionRun,
        agentId: f.agent.id,
        channelId: otherChannel.id,
        toolUseId: "tu_other",
        text: "Wrong channel question",
        expiresAt: new Date(now + 3600_000),
        createdAt: new Date(now - 3_900),
      },
      {
        orgId: f.org.id,
        runId: latestQuestionRun,
        agentId: f.agent.id,
        channelId: f.general.id,
        toolUseId: "tu_right",
        text: "Which environment should I deploy?",
        requestedForUserId: f.owner.id,
        expiresAt: new Date(now + 3600_000),
        createdAt: new Date(now - 3_800),
      },
    ]);

    // 5. Queued works (positions 1 & 2) + live/work_queue
    const wQ1 = await makeWork({ title: "Queue 1", status: "queued", createdOffsetMs: -3_000 });
    const wQ2 = await makeWork({ title: "Queue 2", status: "queued", createdOffsetMs: -2_000 });
    const wLine = await makeWork({ title: "Work queue", status: "live" });
    await addRun({
      workId: wLine.id,
      status: "waiting_input",
      createdAt: new Date(now - 1_500),
      transcript: { waitingForBrain: { code: "work_queue" } },
    });

    // 6. Live work whose latest run already reached terminal done with failed workEnd report
    const wCatchUp = await makeWork({ title: "Terminal catch-up", status: "live" });
    const reportMsgId = await insertRawMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      agentId: f.agent.id,
      body: "Stopped early",
      meta: { workEnd: { id: wCatchUp.id, status: "failed", errorCode: "run.step_limit" } },
    });
    const endedAt = new Date(now - 1_000);
    await addRun({
      workId: wCatchUp.id,
      status: "done",
      replyMessageId: reportMsgId,
      createdAt: endedAt,
      finishedAt: endedAt,
    });

    // 7. Canceled work with person stop attribution
    const wCanceled = await makeWork({ title: "Canceled", status: "canceled" });
    await addRun({
      workId: wCanceled.id,
      status: "canceled",
      error: `canceled_by:${f.owner.id}`,
      createdAt: new Date(now - 500),
      finishedAt: new Date(now - 500),
    });

    const allIds = [
      wHistory.id,
      wWorking.id,
      wApproval.id,
      wPlan.id,
      wUsage.id,
      wDropped.id,
      wRecovery.id,
      wOffline.id,
      wQuestion.id,
      wQ1.id,
      wQ2.id,
      wLine.id,
      wCatchUp.id,
      wCanceled.id,
    ];
    const views = await workViews(f.db, f.org.id, allIds);
    expect(views.size).toBe(allIds.length);

    expect(views.get(wHistory.id)).toMatchObject({
      status: "done",
      state: null,
      runId: latestRunId,
      pausedUntil: null,
      issue: { id: issue.id, number: issue.number },
    });
    expect(views.get(wHistory.id)?.retrying).toBeUndefined();

    expect(views.get(wWorking.id)).toMatchObject({
      status: "live",
      state: "working",
      runId: workingRun,
      pausedUntil: null,
    });
    expect(views.get(wApproval.id)).toMatchObject({ status: "live", state: "waiting_approval" });
    expect(views.get(wPlan.id)).toMatchObject({
      status: "live",
      state: "paused",
      pausedUntil: "2026-12-30T05:00:00.000Z",
    });
    expect(views.get(wUsage.id)).toMatchObject({
      status: "live",
      state: "paused",
      pausedUntil: "2026-12-30T06:00:00.000Z",
    });
    expect(views.get(wDropped.id)).toMatchObject({
      status: "live",
      state: "waiting_computer",
      retrying: true,
    });
    expect(views.get(wRecovery.id)).toMatchObject({
      status: "live",
      state: "waiting_computer",
      retrying: true,
    });
    expect(views.get(wOffline.id)).toMatchObject({ status: "live", state: "waiting_computer" });
    expect(views.get(wOffline.id)?.retrying).toBeUndefined();

    expect(views.get(wQuestion.id)).toMatchObject({
      status: "live",
      state: "waiting_input",
      runId: latestQuestionRun,
      question: { text: "Which environment should I deploy?", requestedForUserId: f.owner.id },
    });

    expect(views.get(wQ1.id)).toMatchObject({ status: "queued", state: "queued", queuePosition: 1 });
    expect(views.get(wQ2.id)).toMatchObject({ status: "queued", state: "queued", queuePosition: 2 });
    expect(views.get(wLine.id)).toMatchObject({ status: "live", state: "queued" });

    expect(views.get(wCatchUp.id)).toMatchObject({
      status: "failed",
      state: null,
      resultMessageId: reportMsgId,
      errorCode: "run.step_limit",
      finishedAt: endedAt.toISOString(),
    });
    expect(views.get(wCanceled.id)).toMatchObject({
      status: "canceled",
      state: null,
      canceledByUserId: f.owner.id,
    });

    // All-done batch (liveWorkIds.size === 0 fast path) returns exact same views for non-live works.
    const doneOnly = await workViews(f.db, f.org.id, [wHistory.id, wCanceled.id]);
    expect(doneOnly.get(wHistory.id)).toEqual(views.get(wHistory.id));
    expect(doneOnly.get(wCanceled.id)).toEqual(views.get(wCanceled.id));
  });

  test("loadAgentStatuses, loadDelegatorAgentStats, agentWorkFor, taskManager, liveSummary agree across all run states", async () => {
    const fx = await setup();
    f = fx;
    const now = new Date();
    const resetsAt = new Date(now.getTime() + 2 * 3600_000).toISOString();
    const quotaUntil = new Date(now.getTime() + 3 * 3600_000).toISOString();
    const roomSince = now.getTime() - 5 * 60_000;
    const machineId = crypto.randomUUID();

    const makeAgent = (handle: string) =>
      createAgent(
        fx.db,
        fx.owner.id,
        fx.org.id,
        { name: handle, handle, role: "Eng", instructions: "Help.", credentialId: fx.credential.id },
        { model: "claude-sonnet-5-5" },
      );

    const aPlan = await makeAgent("aplan");
    const aBudgetPause = await makeAgent("abudget");
    const aOutage = await makeAgent("aoutage");
    const aRoom = await makeAgent("aroom");
    const aApproval = await makeAgent("aappr");
    const aRunning = await makeAgent("arun");

    const seedRun = async (
      agentId: string,
      status: (typeof schema.agentRunStatusEnum.enumValues)[number],
      extra: {
        transcript?: Record<string, unknown>;
        waitingMachineId?: string | null;
        startedAt?: Date | null;
        heartbeatAt?: Date | null;
      } = {},
    ) => {
      const msgId = await insertRawMessage(fx.db, {
        orgId: fx.org.id,
        channelId: fx.general.id,
        userId: fx.owner.id,
        body: "work request",
        createdAt: new Date(now.getTime() - 60_000),
      });
      const id = Bun.randomUUIDv7();
      await fx.db.insert(schema.agentRuns).values({
        id,
        orgId: fx.org.id,
        agentId,
        channelId: fx.general.id,
        threadRootId: msgId,
        triggerMessageId: msgId,
        trigger: "mention",
        hop: 1,
        status,
        waitingMachineId: extra.waitingMachineId ?? null,
        transcript: extra.transcript ?? {},
        createdAt: new Date(now.getTime() - 60_000),
        startedAt: extra.startedAt === undefined ? new Date(now.getTime() - 50_000) : extra.startedAt,
        heartbeatAt: extra.heartbeatAt === undefined ? now : extra.heartbeatAt,
        updatedAt: now,
      });
      return id;
    };

    const rPlan = await seedRun(aPlan.id, "waiting_input", {
      transcript: { waitingForBrain: { code: "plan_limit", resetsAt, since: roomSince } },
    });
    const rBudget = await seedRun(aBudgetPause.id, "waiting_input", {
      transcript: { waitingForBrain: { code: "usage_pause", source: "budget", resetsAt, since: roomSince } },
    });
    await addRunStep(f.db, { id: rBudget, orgId: f.org.id }, "error", {
      reason: "usage_wait",
      code: "usage_pause",
      pause: { used: 95, window: "month" },
    });
    await seedRun(aOutage.id, "waiting_input", {
      transcript: { outage: { since: roomSince, n: 2, quota: { until: quotaUntil } } },
    });
    await seedRun(aRoom.id, "running", {
      waitingMachineId: machineId,
      transcript: { roomWaitSince: roomSince },
    });
    const rApproval = await seedRun(aApproval.id, "waiting_approval", {
      // Stale waitingForBrain on waiting_approval must not affect wait line or stats.
      transcript: {
        waitingForBrain: { code: "plan_limit", resetsAt },
        pending: { calls: [{ approvalId: "01900000-0000-7000-8000-000000000042" }] },
      },
    });
    await f.db.insert(schema.approvals).values({
      id: "01900000-0000-7000-8000-000000000042",
      orgId: f.org.id,
      runId: rApproval,
      agentId: aApproval.id,
      channelId: f.general.id,
      threadRootId: rApproval,
      toolUseId: "tu_appr",
      tool: "deploy",
      scope: "",
      params: {},
      actionHash: "h1",
      title: "Deploy prod",
      ownerUserId: f.owner.id,
      requestedByUserId: f.owner.id,
      expiresAt: new Date(now.getTime() + 3600_000),
      createdAt: new Date(now.getTime() - 120_000),
    });
    await seedRun(aRunning.id, "running", {
      // Stale waitingForBrain on active running run must not leak.
      transcript: { waitingForBrain: { code: "budget", resetsAt } },
    });

    const statuses = new Map((await loadAgentStatuses(f.db, f.org.id, now)).map((s) => [s.agentId, s]));
    expect(statuses.get(aPlan.id)).toMatchObject({
      presence: "out",
      working: false,
      status: { kind: "out_of_plan", until: resetsAt, count: 1 },
    });
    expect(statuses.get(aBudgetPause.id)).toMatchObject({
      presence: "online",
      working: false,
      status: { by: "wait", kind: "waiting_budget" },
    });
    expect(statuses.get(aOutage.id)).toMatchObject({
      presence: "online",
      working: false,
      status: { by: "wait", kind: "provider_down", quota: { until: quotaUntil } },
    });
    expect(statuses.get(aRoom.id)).toMatchObject({
      presence: "online",
      working: false,
      status: { by: "wait", kind: "queued_computer" },
    });
    expect(statuses.get(aApproval.id)).toMatchObject({
      presence: "online",
      working: false,
      status: { by: "wait", kind: "waiting_approval" },
    });
    expect(statuses.get(aRunning.id)).toMatchObject({
      presence: "online",
      working: true,
    });

    const stats = await loadDelegatorAgentStats(f.db, f.org.id, [
      aPlan.id,
      aBudgetPause.id,
      aOutage.id,
      aRoom.id,
      aApproval.id,
      aRunning.id,
    ]);
    expect(stats.get(aPlan.id)?.waitingFor).toEqual(["plan"]);
    expect(stats.get(aBudgetPause.id)?.waitingFor).toEqual(["budget"]);
    expect(stats.get(aOutage.id)?.waitingFor).toEqual(["outage"]);
    expect(stats.get(aRoom.id)?.waitingFor).toEqual(["computer"]);
    expect(stats.get(aApproval.id)?.waitingFor).toEqual(["approval"]);
    expect(stats.get(aRunning.id)?.waitingFor).toEqual([]);
    expect(stats.get(aRunning.id)?.status).toBe("working");

    const workMap = await agentWorkFor(f.db, f.owner.id, f.org.id, new Date(now.getTime() - 90_000));
    expect(workMap.has(aPlan.id)).toBe(false);
    expect(workMap.has(aBudgetPause.id)).toBe(false);
    expect(workMap.get(aOutage.id)).toMatchObject({
      state: "outage",
      quota: { until: quotaUntil },
      since: new Date(roomSince).toISOString(),
    });
    expect(workMap.get(aRoom.id)).toMatchObject({
      state: "queued",
      since: new Date(roomSince).toISOString(),
    });
    expect(workMap.get(aApproval.id)).toMatchObject({ state: "you", ask: "approval" });
    expect(workMap.get(aRunning.id)).toMatchObject({ state: "working" });

    const tm = await taskManager(f.db, f.owner.id, f.org.id, { now });
    const tmBudget = tm.tasks.find((t) => t.runId === rBudget);
    expect(tmBudget?.held).toBe("budget");
    expect(tmBudget?.wait).toMatchObject({ code: "usage_pause", percent: 95, window: "month" });
    expect(tm.tasks.find((t) => t.runId === rPlan)?.held).toBe("plan");

    const live = await liveSummary(f.db, {
      userId: f.owner.id,
      orgId: f.org.id,
      since: new Date(now.getTime() - 30 * 60_000),
      locale: "en",
      now,
    });
    expect(live?.state.phase).toBe("wait");
    expect(live?.state.agentId).toBe(aApproval.id);
    expect(live?.state.detail).toContain("Deploy prod");
  });

  test("buildTeamDay, operatorRuns, and liveWork preserve exact behavior on waiting_input, terminal, accountMove, and steeredBy", async () => {
    f = await setup();
    const other = await addMember(f.db, f.org.id, "member", "bia");
    const now = new Date();
    const start = new Date(now.getTime() - 12 * 3600_000);
    const movedAccount = "0193ffff-0000-4000-8000-0000000000bb";

    // 1. Done run with accountMove AND stale waitingForBrain (operatorRuns must keep accountId and drop waitCode)
    const doneMsg = await insertRawMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      userId: f.owner.id,
      body: "done task",
      createdAt: new Date(now.getTime() - 3 * 3600_000),
    });
    const doneRunId = Bun.randomUUIDv7();
    await f.db.insert(schema.agentRuns).values({
      id: doneRunId,
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: doneMsg,
      triggerMessageId: doneMsg,
      trigger: "mention",
      hop: 1,
      status: "done",
      transcript: {
        accountMove: { from: crypto.randomUUID(), to: movedAccount, tried: [] },
        waitingForBrain: { code: "plan_limit", resetsAt: "2026-12-30T00:00:00.000Z" },
      },
      createdAt: new Date(now.getTime() - 3 * 3600_000),
      startedAt: new Date(now.getTime() - 3 * 3600_000),
      finishedAt: new Date(now.getTime() - 2 * 3600_000),
      updatedAt: new Date(now.getTime() - 2 * 3600_000),
    });

    // 2. Waiting_input run held for 5h on usage_pause (budget) with accountMove
    const waitMsg = await insertRawMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      userId: f.owner.id,
      body: "paused task",
      createdAt: new Date(now.getTime() - 5 * 3600_000),
    });
    const waitRunId = Bun.randomUUIDv7();
    await f.db.insert(schema.agentRuns).values({
      id: waitRunId,
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: waitMsg,
      triggerMessageId: waitMsg,
      trigger: "mention",
      hop: 1,
      status: "waiting_input",
      transcript: {
        accountMove: { from: crypto.randomUUID(), to: movedAccount, tried: [] },
        waitingForBrain: {
          code: "usage_pause",
          source: "budget",
          since: now.getTime() - 5 * 3600_000,
          resetsAt: "2026-12-30T00:00:00.000Z",
        },
      },
      createdAt: new Date(now.getTime() - 5 * 3600_000),
      updatedAt: new Date(now.getTime() - 5 * 3600_000),
    });

    // 3. Running runs for liveWork: person-triggered AND unattended agent-triggered steered by `other`
    const personMsg = await insertRawMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      userId: f.owner.id,
      body: "person live work",
      createdAt: new Date(now.getTime() - 60_000),
    });
    const agentMsg = await insertRawMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      agentId: f.agent.id,
      body: "agent autonomous trigger",
      createdAt: new Date(now.getTime() - 30_000),
    });
    await f.db.insert(schema.agentRuns).values([
      {
        id: Bun.randomUUIDv7(),
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: personMsg,
        triggerMessageId: personMsg,
        trigger: "mention",
        hop: 1,
        status: "running",
        transcript: { messages: [] },
        createdAt: new Date(now.getTime() - 60_000),
        startedAt: new Date(now.getTime() - 60_000),
        heartbeatAt: now,
        updatedAt: now,
      },
      {
        id: Bun.randomUUIDv7(),
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: agentMsg,
        triggerMessageId: agentMsg,
        trigger: "mention",
        hop: 2,
        status: "running",
        transcript: { messages: [], steeredBy: other.id },
        createdAt: new Date(now.getTime() - 30_000),
        startedAt: new Date(now.getTime() - 30_000),
        heartbeatAt: now,
        updatedAt: now,
      },
    ]);

    const day = await buildTeamDay(f.db, {
      orgId: f.org.id,
      userId: f.owner.id,
      rightHandId: crypto.randomUUID(),
      timezone: "UTC",
      start,
      end: now,
    });
    expect(day).not.toBeNull();
    expect(day?.card.stats).toMatchObject({ done: 1, stuck: 1 });
    expect(day?.card.moreRows).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "stuck", code: "budget", held: true })]),
    );

    const op = await operatorRuns(f.db, f.org.id, { limit: 20 });
    const byId = new Map(op?.runs.map((r) => [r.id, r]));
    expect(byId.get(doneRunId)).toMatchObject({
      shown: "done",
      accountId: movedAccount,
      // `operator-runs` preserves `waitingForBrain` fields across statuses (e.g. parked runs canceled by a routine's
      // next firing) while keeping `shown` strictly based on active status.
      waitCode: "plan_limit",
      waitSource: null,
      waitResetsAt: new Date("2026-12-30T00:00:00.000Z"),
    });
    expect(byId.get(waitRunId)).toMatchObject({
      shown: "waiting_budget",
      accountId: movedAccount,
      waitCode: "usage_pause",
      waitSource: "budget",
      waitResetsAt: new Date("2026-12-30T00:00:00.000Z"),
    });

    const live = await liveWork(f.db, f.org.id, f.owner.id);
    expect(live.map((l) => l.personId).sort()).toEqual([f.owner.id, other.id].sort());
  });
});

describe("transcript TOAST-guarded reads: EXPLAIN (ANALYZE, BUFFERS) regressions", () => {
  test("workViews on 20 works x 4 runs with ~200 KB TOASTed transcripts stays under 500 shared buffer hits", async () => {
    const { db, close, pglite } = await createTestDatabase();
    rawDbClose = close;
    if (!pglite) throw new Error("expected pglite client");

    const userId = `u_toast_${crypto.randomUUID().slice(0, 8)}`;
    await db.insert(schema.users).values({
      id: userId,
      name: "Owner",
      email: `${userId}@test.local`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const { organization: org, general } = await createOrganization(db, userId, { name: "Toast Org" });
    await db.delete(schema.agents).where(eq(schema.agents.orgId, org.id));
    const agent = await createAgent(
      db,
      userId,
      org.id,
      { name: "Worker", handle: "worker", role: "Eng", instructions: "Help." },
      { model: "claude-sonnet-5-5" },
    );

    const base = Date.now() - 3600_000;
    const doneWorkIds: string[] = [];
    const mixedWorkIds: string[] = [];

    for (let w = 0; w < 20; w++) {
      const workId = Bun.randomUUIDv7();
      const triggerId = await insertRawMessage(db, {
        orgId: org.id,
        channelId: general.id,
        userId,
        body: `work ${w}`,
        createdAt: new Date(base + w * 1000),
      });
      const anchorId = await insertRawMessage(db, {
        orgId: org.id,
        channelId: general.id,
        agentId: agent.id,
        body: `anchor ${w}`,
        meta: { longWork: { id: workId } },
        createdAt: new Date(base + w * 1000 + 10),
      });
      const isWaiting = w < 2;
      await db.insert(schema.agentWorks).values({
        id: workId,
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        anchorMessageId: anchorId,
        ownThread: true,
        title: `Work ${w}`,
        status: isWaiting ? "live" : "done",
        how: "agent",
        requestedByUserId: userId,
        startedAt: new Date(base + w * 1000),
        finishedAt: isWaiting ? null : new Date(base + w * 1000 + 500),
        lastUpdateAt: new Date(base + w * 1000 + 200),
      });
      for (let r = 0; r < 4; r++) {
        const isLatest = r === 3;
        const runStatus = isLatest && isWaiting ? "waiting_input" : "done";
        const mId =
          r === 0
            ? triggerId
            : await insertRawMessage(db, {
                orgId: org.id,
                channelId: general.id,
                userId,
                body: `follow ${w}-${r}`,
                createdAt: new Date(base + w * 1000 + r * 100),
              });
        await db.insert(schema.agentRuns).values({
          id: Bun.randomUUIDv7(),
          orgId: org.id,
          agentId: agent.id,
          channelId: general.id,
          threadRootId: triggerId,
          triggerMessageId: mId,
          trigger: "mention",
          hop: 1,
          status: runStatus,
          workId,
          transcript: toastedTranscript(w * 100 + r + 1, 200, {
            ...(runStatus === "waiting_input"
              ? { waitingForBrain: { code: "plan_limit", resetsAt: "2026-12-30T00:00:00.000Z" } }
              : {}),
          }),
          createdAt: new Date(base + w * 1000 + r * 100),
          finishedAt: runStatus === "done" ? new Date(base + w * 1000 + r * 100 + 50) : null,
          updatedAt: new Date(base + w * 1000 + r * 100 + 50),
        });
      }
      mixedWorkIds.push(workId);
      if (!isWaiting) doneWorkIds.push(workId);
    }

    const measureAgentRunsBuffers = async (run: () => Promise<unknown>) => {
      const captured: { sql: string; params: unknown[] }[] = [];
      const orig = pglite.query.bind(pglite);
      const wrapped = async (q: string, params?: unknown[], opts?: unknown) => {
        captured.push({ sql: q, params: params ?? [] });
        return (orig as (q: string, p?: unknown[], o?: unknown) => Promise<unknown>)(q, params, opts);
      };
      (pglite as unknown as { query: typeof wrapped }).query = wrapped;
      try {
        await run();
      } finally {
        (pglite as unknown as { query: typeof orig }).query = orig;
      }
      let buffers = 0;
      for (const c of captured) {
        if (!c.sql.includes("agent_runs") || !/^\s*(select|with)/i.test(c.sql)) continue;
        const res = await orig(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${c.sql}`, c.params);
        const root = (res.rows[0] as { "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> })["QUERY PLAN"][0];
        if (!root) continue;
        buffers += Number(root.Plan["Shared Hit Blocks"] ?? 0) + Number(root.Plan["Shared Read Blocks"] ?? 0);
      }
      return buffers;
    };

    // Mixed (18 done + 2 waiting_input, 80 TOASTed runs total): unguarded queries hit >3,000 buffers;
    // guarded DISTINCT ON + single-detoast stays well under 500 buffers.
    const mixedBuffers = await measureAgentRunsBuffers(() => workViews(db, org.id, mixedWorkIds));
    expect(mixedBuffers).toBeLessThan(500);

    // Pure done historical works (18 works x 4 runs = 72 TOASTed runs): zero TOAST detoasts (<50 buffers).
    const doneBuffers = await measureAgentRunsBuffers(() => workViews(db, org.id, doneWorkIds));
    expect(doneBuffers).toBeLessThan(50);

    // Also add 12 active running runs with 200 KB transcripts and verify status/work queries avoid detoasting them.
    const now = new Date();
    for (let i = 0; i < 12; i++) {
      const mId = await insertRawMessage(db, {
        orgId: org.id,
        channelId: general.id,
        userId,
        body: `active ${i}`,
        createdAt: now,
      });
      await db.insert(schema.agentRuns).values({
        id: Bun.randomUUIDv7(),
        orgId: org.id,
        agentId: agent.id,
        channelId: general.id,
        threadRootId: mId,
        triggerMessageId: mId,
        trigger: "mention",
        hop: 1,
        status: "running",
        transcript: toastedTranscript(900 + i, 200),
        createdAt: now,
        startedAt: now,
        heartbeatAt: now,
        updatedAt: now,
      });
    }

    const statusBuffers = await measureAgentRunsBuffers(() => loadAgentStatuses(db, org.id, now));
    expect(statusBuffers).toBeLessThan(200);

    const delegatorBuffers = await measureAgentRunsBuffers(() => loadDelegatorAgentStats(db, org.id, [agent.id]));
    expect(delegatorBuffers).toBeLessThan(100);

    const agentWorkBuffers = await measureAgentRunsBuffers(() =>
      agentWorkFor(db, userId, org.id, new Date(now.getTime() - 90_000)),
    );
    expect(agentWorkBuffers).toBeLessThan(300);
  });
});
