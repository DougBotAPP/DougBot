import { afterEach, describe, expect, test } from "bun:test";
import type { PlanUsage } from "@dougbot/adapters";
import { countQueries, type Database, eq, schema, tracingLogger } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import {
  agentPlanUsage,
  agentUsageFor,
  claimJobs,
  createAgent,
  createOutboxPump,
  DEFAULT_LEASE_MS,
  enqueue,
  operatorRunTrace,
  operatorToolCallCounts,
  orgPlanUsage,
  REPARK_STEADY_MS,
  recordPlanUsage,
  sourceKeyOf,
  usageWaitKey,
  wakePlanWaits,
} from "../src";
import { completeJobsBatch, renewLeasesBatch } from "../src/outbox";
import { type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) throw new Error(`Missing ${label}`);
  return value;
}

async function captureSql<T>(fn: () => Promise<T>): Promise<{ result: T; queries: string[] }> {
  const queries: string[] = [];
  const orig = tracingLogger.logQuery;
  tracingLogger.logQuery = (query = "") => {
    queries.push(query);
    orig();
  };
  try {
    const result = await fn();
    return { result, queries };
  } finally {
    tracingLogger.logQuery = orig;
  }
}

describe("outbox pump batched completions and worker-level lease renewal", () => {
  let db: Database | undefined;
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    const c = close;
    close = undefined;
    db = undefined;
    await c?.();
  });

  async function initDb() {
    ({ db, close } = await createTestDatabase());
    const [org] = await db.insert(schema.organizations).values({ name: "BatchOrg" }).returning();
    return { db, orgId: must(org, "org").id };
  }

  test("micro-batches concurrent completions into a single fenced UPDATE and flushes at max batch size", async () => {
    const { db: testDb, orgId } = await initDb();
    await testDb.insert(schema.outbox).values(
      Array.from({ length: 50 }, (_, i) => ({
        orgId,
        kind: "batch.fast",
        payload: { i },
      })),
    );
    let freed = 0;
    const pump = createOutboxPump(
      testDb,
      { "batch.fast": async () => {} },
      { workerId: "w-batch", maxInFlight: 64, quickSlots: 64, onSlotFree: () => freed++ },
    );
    const { queries } = await captureSql(async () => {
      expect(await pump.pump()).toBe(50);
      await pump.idle();
    });
    const doneUpdates = queries.filter(
      (q) => /update\s+"?outbox"?/i.test(q) && /set[\s\S]*"?completed_at"?\s*=/i.test(q),
    );
    expect(doneUpdates.length).toBeLessThanOrEqual(2);
    expect(freed).toBe(50);
    const rows = await testDb.select().from(schema.outbox).where(eq(schema.outbox.kind, "batch.fast"));
    expect(rows.every((r) => r.status === "done" && r.completedAt !== null)).toBe(true);

    // Beyond the 64-job flush threshold (70 jobs): completes in at most 2 batched UPDATEs.
    await testDb.insert(schema.outbox).values(
      Array.from({ length: 70 }, (_, i) => ({
        orgId,
        kind: "batch.large",
        payload: { i },
      })),
    );
    const bigPump = createOutboxPump(
      testDb,
      { "batch.large": async () => {} },
      { workerId: "w-big", maxInFlight: 80, quickSlots: 80 },
    );
    const large = await captureSql(async () => {
      expect(await bigPump.pump()).toBe(70);
      await bigPump.idle();
    });
    const largeDoneUpdates = large.queries.filter(
      (q) => /update\s+"?outbox"?/i.test(q) && /set[\s\S]*"?completed_at"?\s*=/i.test(q),
    );
    expect(largeDoneUpdates.length).toBeLessThanOrEqual(2);
    const largeRows = await testDb.select().from(schema.outbox).where(eq(schema.outbox.kind, "batch.large"));
    expect(largeRows.every((r) => r.status === "done")).toBe(true);
  });

  test("completeJobsBatch fences by id, status, locked_by, and attempts", async () => {
    const { db: testDb, orgId } = await initDb();
    for (const name of ["j1", "j2", "j3"]) {
      await enqueue(testDb, { orgId, kind: "fence.test", payload: { name } });
    }
    const claimed = await claimJobs(testDb, { workerId: "w1", batchSize: 10 });
    expect(claimed).toHaveLength(3);
    const byName = new Map(claimed.map((j) => [String(j.payload.name), j]));
    const j1 = must(byName.get("j1"), "j1");
    const j2 = must(byName.get("j2"), "j2");
    const j3 = must(byName.get("j3"), "j3");

    // j2 expires and is re-claimed by the SAME worker (attempt 2).
    await testDb
      .update(schema.outbox)
      .set({ lockedUntil: new Date(Date.now() - 10_000) })
      .where(eq(schema.outbox.id, j2.id));
    const [j2Reclaimed] = await claimJobs(testDb, { workerId: "w1", batchSize: 10 });
    expect(j2Reclaimed?.id).toBe(j2.id);
    expect(j2Reclaimed?.attempts).toBe(2);

    // j3 expires and is claimed by ANOTHER worker (w2, attempt 2).
    await testDb
      .update(schema.outbox)
      .set({ lockedUntil: new Date(Date.now() - 10_000) })
      .where(eq(schema.outbox.id, j3.id));
    const [j3Stolen] = await claimJobs(testDb, { workerId: "w2", batchSize: 10 });
    expect(j3Stolen?.id).toBe(j3.id);
    expect(j3Stolen?.lockedBy).toBe("w2");

    // Batch-completing the stale attempt-1 claims must only complete j1.
    await completeJobsBatch(testDb, [j1, j2, j3]);
    const rows = await testDb.select().from(schema.outbox);
    const rowById = new Map(rows.map((r) => [r.id, r]));
    expect(rowById.get(j1.id)?.status).toBe("done");
    expect(rowById.get(j2.id)).toMatchObject({ status: "processing", lockedBy: "w1", attempts: 2 });
    expect(rowById.get(j3.id)).toMatchObject({ status: "processing", lockedBy: "w2", attempts: 2 });
  });

  test("worker-level lease renewer batches renewals across concurrent jobs and stops renewing lost leases", async () => {
    const { db: testDb, orgId } = await initDb();
    await testDb.insert(schema.outbox).values(
      Array.from({ length: 25 }, (_, i) => ({
        orgId,
        kind: "lease.work",
        payload: { i },
      })),
    );
    let stolen: unknown[] = [];
    const pump = createOutboxPump(
      testDb,
      {
        "lease.work": async (j) => {
          await Bun.sleep(360);
          if (j.payload.i === 0) {
            stolen = await claimJobs(testDb, { workerId: "other", leaseMs: 300 });
          }
          await Bun.sleep(80);
        },
      },
      { workerId: "w-renew", maxInFlight: 30, quickSlots: 30, leaseMs: 300 },
    );
    const { queries } = await captureSql(async () => {
      expect(await pump.pump()).toBe(25);
      await pump.idle();
    });
    expect(stolen).toEqual([]);
    const renewUpdates = queries.filter((q) => /update\s+"?outbox"?/i.test(q) && /set\s+"?locked_until"?\s*=/i.test(q));
    // 25 jobs over ~440ms with 100ms renewal ticks: ~4 batched queries instead of ~100 per-job queries.
    expect(renewUpdates.length).toBeGreaterThanOrEqual(2);
    expect(renewUpdates.length).toBeLessThanOrEqual(8);
    const rows = await testDb.select().from(schema.outbox).where(eq(schema.outbox.kind, "lease.work"));
    expect(rows.every((r) => r.status === "done")).toBe(true);

    // Direct renewLeasesBatch fencing test: only still-held claims are extended and returned.
    for (const name of ["keep", "reclaimed", "other-worker"]) {
      await enqueue(testDb, { orgId, kind: "lease.fence", payload: { name } });
    }
    const batch = await claimJobs(testDb, { workerId: "w-a", batchSize: 10 });
    const byName = new Map(batch.map((j) => [String(j.payload.name), j]));
    const keep = must(byName.get("keep"), "keep");
    const reclaimed = must(byName.get("reclaimed"), "reclaimed");
    const otherWorker = must(byName.get("other-worker"), "otherWorker");

    await testDb
      .update(schema.outbox)
      .set({ lockedUntil: new Date(Date.now() - 10_000) })
      .where(eq(schema.outbox.id, reclaimed.id));
    await claimJobs(testDb, { workerId: "w-a", batchSize: 10 });

    await testDb
      .update(schema.outbox)
      .set({ lockedUntil: new Date(Date.now() - 10_000) })
      .where(eq(schema.outbox.id, otherWorker.id));
    const [otherClaim] = await claimJobs(testDb, { workerId: "w-b", batchSize: 10 });

    const future = new Date(Date.now() + DEFAULT_LEASE_MS * 5);
    const renewed = await renewLeasesBatch(testDb, [keep, reclaimed, otherWorker], DEFAULT_LEASE_MS, future);
    expect([...renewed]).toEqual([`${keep.id}:${keep.attempts}`]);
    const [otherRow] = await testDb.select().from(schema.outbox).where(eq(schema.outbox.id, otherWorker.id));
    expect(otherRow?.lockedUntil?.getTime()).toBe(otherClaim?.lockedUntil?.getTime());
  });
});

describe("plan-usage pre-aggregate CTE, partition bounds, and O(A) indexing", () => {
  let f: Fixture | undefined;

  afterEach(async () => {
    const cur = f;
    f = undefined;
    await cur?.close();
  });

  test("classifies multi-call runs accurately across handoffs, routines, routine_handoff, and people with partition bounds", async () => {
    const fx = await setup();
    f = fx;
    const now = new Date();
    const hours = (n: number) => new Date(now.getTime() + n * 3_600_000).toISOString();
    const { machineId } = await pairMachine({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, {
      name: "Studio",
      exec: true,
    });
    // Empty executors triggers queue stand-in resolution for agents with brainAccountId = null.
    await fx.db.update(schema.machines).set({ executors: {} }).where(eq(schema.machines.id, machineId));

    const acc1 = crypto.randomUUID();
    const acc2 = crypto.randomUUID();
    const usagePayload: PlanUsage = {
      windows: [
        { kind: "five_hour", usedPercent: 50, resetsAt: hours(2) },
        { kind: "seven_day", usedPercent: 80, resetsAt: hours(72) },
      ],
      source: "turn",
      at: now.toISOString(),
    };
    await fx.db.insert(schema.machineAccounts).values([
      {
        id: acc1,
        orgId: fx.org.id,
        machineId,
        kind: "claude_code",
        label: "Primary",
        email: "primary@example.com",
        plan: "max",
        status: "active",
        accountRole: "queue",
        useOrder: 1,
        createdBy: fx.owner.id,
        usage: usagePayload,
      },
      {
        id: acc2,
        orgId: fx.org.id,
        machineId,
        kind: "claude_code",
        label: "Backup",
        email: "backup@example.com",
        plan: "max",
        status: "active",
        accountRole: "queue",
        useOrder: 2,
        createdBy: fx.owner.id,
        usage: usagePayload,
      },
    ]);

    const worker = await createAgent(
      fx.db,
      fx.owner.id,
      fx.org.id,
      { name: "Worker", handle: "worker", role: "Ops", instructions: "Ops.", credentialId: fx.agent.credentialId },
      { model: "claude-sonnet-5-5" },
    );
    await fx.db
      .update(schema.agents)
      .set({ brain: "claude_code", machineId, brainAccountId: null })
      .where(eq(schema.agents.id, fx.agent.id));
    await fx.db
      .update(schema.agents)
      .set({ brain: "claude_code", machineId, brainAccountId: acc2 })
      .where(eq(schema.agents.id, worker.id));

    const mkRun = async (agentId: string, background = false) => {
      const trigger = crypto.randomUUID();
      const [row] = await fx.db
        .insert(schema.agentRuns)
        .values({
          orgId: fx.org.id,
          agentId,
          channelId: fx.general.id,
          threadRootId: trigger,
          triggerMessageId: trigger,
          trigger: "mention",
          hop: 1,
          background,
          createdAt: now,
        })
        .returning();
      return must(row, "run");
    };

    const handoffAsker = await mkRun(fx.agent.id);
    const handoffTarget = await mkRun(worker.id);
    await fx.db.insert(schema.agentConsultations).values({
      orgId: fx.org.id,
      askerRunId: handoffAsker.id,
      askerAgentId: fx.agent.id,
      targetAgentId: worker.id,
      channelId: fx.general.id,
      messageId: crypto.randomUUID(),
      targetRunId: handoffTarget.id,
      waitId: crypto.randomUUID(),
      question: "Investigate",
      chain: [fx.agent.id],
      kind: "note",
      expiresAt: new Date(now.getTime() + 3_600_000),
    });

    const bgRoutine = await mkRun(fx.agent.id, true);
    const routineDelivery = await mkRun(fx.agent.id, false);
    // Notice posted 5 seconds after run creation (within the +1 minute partition bound).
    await fx.db.insert(schema.messages).values({
      id: routineDelivery.triggerMessageId,
      orgId: fx.org.id,
      channelId: fx.general.id,
      authorAgentId: fx.agent.id,
      authorType: "agent",
      body: "Delivered routine report",
      createdAt: new Date(now.getTime() + 5_000),
      meta: {
        notice: {
          kind: "routine_handoff",
          refs: { routineId: crypto.randomUUID(), routineRunId: crypto.randomUUID() },
        },
      },
    });
    const personRun = await mkRun(fx.agent.id, false);

    // 10 model calls per run so the pre-aggregate CTE collapses 40 raw rows to 4 distinct runs.
    for (let i = 0; i < 10; i++) {
      await recordPlanUsage(fx.db, {
        orgId: fx.org.id,
        agentId: worker.id,
        runId: handoffTarget.id,
        provider: "claude_code",
        machineId,
        accountId: acc1,
        model: "claude-sonnet-5-5",
        inputTokens: 4_000,
        outputTokens: 0,
      });
      await recordPlanUsage(fx.db, {
        orgId: fx.org.id,
        agentId: fx.agent.id,
        runId: bgRoutine.id,
        provider: "claude_code",
        machineId,
        accountId: acc1,
        model: "claude-sonnet-5-5",
        inputTokens: 1_500,
        outputTokens: 0,
      });
      await recordPlanUsage(fx.db, {
        orgId: fx.org.id,
        agentId: fx.agent.id,
        runId: routineDelivery.id,
        provider: "claude_code",
        machineId,
        accountId: acc1,
        model: "claude-sonnet-5-5",
        inputTokens: 1_500,
        outputTokens: 0,
      });
      await recordPlanUsage(fx.db, {
        orgId: fx.org.id,
        agentId: fx.agent.id,
        runId: personRun.id,
        provider: "claude_code",
        machineId,
        accountId: acc1,
        model: "claude-sonnet-5-5",
        inputTokens: 3_000,
        outputTokens: 0,
      });
    }

    const { result: view, queries } = await captureSql(() => orgPlanUsage(fx.db, fx.owner.id, fx.org.id, now));
    // Verify the readUsage SQL uses the pre-aggregate CTE and partition-pruning bounds on messages.created_at.
    const usageQueries = queries.filter((q) => /with agg as/i.test(q));
    expect(usageQueries.length).toBeGreaterThanOrEqual(1);
    for (const q of usageQueries) {
      expect(q).toMatch(/interval '7 days'/i);
      expect(q).toMatch(/interval '1 minute'/i);
    }

    const primary = view.accounts.find((a) => a.accountId === acc1);
    expect(primary?.monthTokens).toBe(100_000);
    // fx.agent (brainAccountId: null) resolves via queue stand-in to acc1 (useOrder 1).
    expect(primary?.agents.find((a) => a.agentId === fx.agent.id)?.now).toBe(true);
    expect(primary?.kinds).toEqual([
      { kind: "handoffs", tokens: 40_000, percent: 32 },
      { kind: "people", tokens: 30_000, percent: 24 },
      { kind: "routines", tokens: 30_000, percent: 24 },
    ]);
    expect(primary?.hint).toEqual({ kind: "handoffs", agentId: worker.id });

    // agentUsageFor with `thinks` override uses an isolated currentKeyCache and shows acc2 as current.
    const overridden = await agentUsageFor(fx.db, fx.owner.id, fx.org.id, fx.agent.id, now, {
      brain: "claude_code",
      machineId,
      accountId: acc2,
      ownerId: fx.owner.id,
    });
    expect(overridden.view.current?.key).toBe(sourceKeyOf(machineId, "claude_code", acc2));
    // And normal agentPlanUsage still sees acc1 via stand-in.
    const normal = await agentPlanUsage(fx.db, fx.owner.id, fx.org.id, fx.agent.id, now);
    expect(normal.current?.key).toBe(sourceKeyOf(machineId, "claude_code", acc1));
  });
});

describe("usage-pause merged wakePlanWaits query", () => {
  let f: Fixture | undefined;

  afterEach(async () => {
    const cur = f;
    f = undefined;
    await cur?.close();
  });

  test("scans plan_limit and usage_pause in one query without coalesce on wakeKeys, keeping independent 100-row caps", async () => {
    const fx = await setup();
    f = fx;
    const now = Date.now();
    const machineId = crypto.randomUUID();
    const key = usageWaitKey({ code: "plan_limit", machineId, kind: "claude_code" });
    const otherKey = usageWaitKey({ code: "plan_limit", machineId: crypto.randomUUID(), kind: "claude_code" });

    const mkRun = (
      code: "plan_limit" | "usage_pause",
      createdAt: Date,
      extra: { viaWakeKey?: boolean; steady?: boolean; parkedAt?: number; accountMoveLentBy?: string | null } = {},
    ) => {
      const trigger = crypto.randomUUID();
      return {
        orgId: fx.org.id,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        threadRootId: trigger,
        triggerMessageId: trigger,
        trigger: "mention" as const,
        hop: 1,
        status: "waiting_input" as const,
        createdAt,
        transcript: {
          waitingForBrain: {
            kind: "claude_code",
            machineId,
            code,
            waitId: crypto.randomUUID(),
            waitKey: extra.viaWakeKey ? otherKey : key,
            ...(extra.viaWakeKey ? { wakeKeys: [key] } : {}),
            ...(extra.steady ? { steady: true } : {}),
            until: new Date(now + 3_600_000).toISOString(),
            model: "claude-sonnet-5-5",
            ...(code === "usage_pause" ? { source: "plan" } : {}),
          },
          usageWait: {
            since: now - 3_600_000,
            step: 0,
            parkedAt: extra.parkedAt ?? now - 60_000,
          },
          ...(extra.accountMoveLentBy !== undefined
            ? { accountMove: { to: crypto.randomUUID(), lentBy: extra.accountMoveLentBy } }
            : {}),
        } as never,
      };
    };

    // 105 older usage_pause rows + 1 steady plan_limit + 2 eligible plan_limit rows (one via wakeKeys)
    await fx.db
      .insert(schema.agentRuns)
      .values(Array.from({ length: 105 }, (_, i) => mkRun("usage_pause", new Date(now - 7_200_000 + i * 100))));
    const [steadyBlocked] = await fx.db
      .insert(schema.agentRuns)
      .values(mkRun("plan_limit", new Date(now - 500_000), { steady: true, parkedAt: now - REPARK_STEADY_MS + 10_000 }))
      .returning();
    const [directLimit, wakeKeyLimit] = await fx.db
      .insert(schema.agentRuns)
      .values([
        mkRun("plan_limit", new Date(now - 60_000)),
        mkRun("plan_limit", new Date(now - 50_000), { viaWakeKey: true }),
      ])
      .returning();
    const directId = must(directLimit, "directLimit").id;
    const wakeKeyId = must(wakeKeyLimit, "wakeKeyLimit").id;
    const steadyId = must(steadyBlocked, "steadyBlocked").id;

    const usageHighWeek: PlanUsage = {
      windows: [
        { kind: "five_hour", usedPercent: 5, resetsAt: new Date(now + 5 * 3_600_000).toISOString() },
        { kind: "seven_day", usedPercent: 99, resetsAt: new Date(now + 3 * 86_400_000).toISOString() },
      ],
      source: "turn",
      at: new Date(now).toISOString(),
    };

    const { result: woken, queries } = await captureSql(() =>
      wakePlanWaits(fx.db, fx.org.id, key, null, now, { at: now, usage: usageHighWeek }),
    );
    const selectQueries = queries.filter((q) => !/^insert\s+into\s+"?outbox"?/i.test(q.trim()));
    expect(selectQueries).toHaveLength(1);
    expect(selectQueries[0]).not.toMatch(/coalesce\([^)]*wakeKeys/i);
    // Both plan_limit runs wake even behind 105 older usage_pause rows; steady-blocked stays asleep.
    expect(woken).toEqual([directId, wakeKeyId]);
    expect(woken).not.toContain(steadyId);

    // When room returns under pause threshold (and extraUsage off), pauses also wake up to 100 + both limits.
    await fx.db.delete(schema.outbox);
    const usageRoom: PlanUsage = {
      windows: [
        { kind: "five_hour", usedPercent: 10, resetsAt: new Date(now + 5 * 3_600_000).toISOString() },
        { kind: "seven_day", usedPercent: 40, resetsAt: new Date(now + 3 * 86_400_000).toISOString() },
      ],
      source: "turn",
      at: new Date(now).toISOString(),
    };
    const { result: wokenAll, queries: q2 } = await captureSql(() =>
      wakePlanWaits(fx.db, fx.org.id, key, null, now, { at: now, usage: usageRoom }),
    );
    expect(q2.filter((q) => !/^insert\s+into\s+"?outbox"?/i.test(q.trim()))).toHaveLength(1);
    expect(wokenAll).toHaveLength(102);
    expect(wokenAll).toContain(directId);
    expect(wokenAll).toContain(wakeKeyId);
  });
});

describe("operator-runs trace straddling pages and CTE tool call counts", () => {
  let f: Fixture | undefined;
  const SECRET = "test-operator-secret-0123456789abcdef";

  afterEach(async () => {
    const cur = f;
    f = undefined;
    await cur?.close();
  });

  test("operatorRunTrace resolves builtIn in JS without correlated subqueries and handles straddling pages", async () => {
    const fx = await setup();
    f = fx;
    const now = new Date();
    const [runRow] = await fx.db
      .insert(schema.agentRuns)
      .values({
        orgId: fx.org.id,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        threadRootId: crypto.randomUUID(),
        triggerMessageId: crypto.randomUUID(),
        trigger: "mention",
        hop: 1,
        status: "done",
        createdAt: new Date(now.getTime() - 60_000),
      })
      .returning();
    const run = must(runRow, "run");

    await fx.db.insert(schema.agentRunSteps).values([
      {
        orgId: fx.org.id,
        runId: run.id,
        seq: 1,
        kind: "tool_call",
        data: { toolUseId: "tu-built", name: "lookup", builtIn: true, input: { q: "a" } },
        createdAt: new Date(now.getTime() - 50_000),
      },
      {
        orgId: fx.org.id,
        runId: run.id,
        seq: 2,
        kind: "tool_call",
        data: { toolUseId: "tu-ext", name: "github_list", builtIn: false, input: { q: "b" } },
        createdAt: new Date(now.getTime() - 49_000),
      },
      {
        orgId: fx.org.id,
        runId: run.id,
        seq: 3,
        kind: "tool_result",
        data: { toolUseId: "tu-built", name: "lookup", isError: false, content: "ok" },
        createdAt: new Date(now.getTime() - 48_000),
      },
      {
        orgId: fx.org.id,
        runId: run.id,
        seq: 4,
        kind: "tool_result",
        data: { toolUseId: "tu-ext", name: "github_list", isError: false, content: "ok" },
        createdAt: new Date(now.getTime() - 47_000),
      },
      // Reused toolUseId flips builtIn from true -> false on a later call.
      {
        orgId: fx.org.id,
        runId: run.id,
        seq: 5,
        kind: "tool_call",
        data: { toolUseId: "tu-built", name: "ext_override", builtIn: false, input: {} },
        createdAt: new Date(now.getTime() - 46_000),
      },
      {
        orgId: fx.org.id,
        runId: run.id,
        seq: 6,
        kind: "tool_result",
        data: { toolUseId: "tu-built", name: "ext_override", isError: false, content: "ok" },
        createdAt: new Date(now.getTime() - 45_000),
      },
      // Orphan tool_result with no prior call resolves to builtIn: false.
      {
        orgId: fx.org.id,
        runId: run.id,
        seq: 7,
        kind: "tool_result",
        data: { toolUseId: "tu-orphan", name: "mystery", isError: false, content: "ok" },
        createdAt: new Date(now.getTime() - 44_000),
      },
    ]);

    // Full trace: no correlated subquery in SQL and no extra straddling query for in-page pairs.
    const full = await captureSql(() => operatorRunTrace(fx.db, run.id, { limit: 50, secret: SECRET }));
    expect(full.queries.some((q) => /select.*from\s+"?agent_run_steps"?\s+c\s+where\s+c\.run_id/i.test(q))).toBe(false);
    expect(full.result?.steps.map((s) => [s.seq, s.kind, s.builtIn])).toEqual([
      [1, "tool_call", true],
      [2, "tool_call", false],
      [3, "tool_result", true],
      [4, "tool_result", false],
      [5, "tool_call", false],
      [6, "tool_result", false],
      [7, "tool_result", false],
    ]);

    // Straddling page (seq 3..4 only): calls 1 & 2 are before the page, yet results inherit exact builtIn.
    const straddled = await operatorRunTrace(fx.db, run.id, { limit: 2, beforeSeq: 5, secret: SECRET });
    expect(straddled?.steps.map((s) => [s.seq, s.kind, s.builtIn, s.durationMs])).toEqual([
      [3, "tool_result", true, null],
      [4, "tool_result", false, null],
    ]);

    // Straddling page containing both an earlier result for a reused id AND a later call+result for the same id (seq 3..6).
    const reusedStraddle = await operatorRunTrace(fx.db, run.id, { limit: 4, beforeSeq: 7, secret: SECRET });
    expect(reusedStraddle?.steps.map((s) => [s.seq, s.kind, s.builtIn])).toEqual([
      [3, "tool_result", true],
      [4, "tool_result", false],
      [5, "tool_call", false],
      [6, "tool_result", false],
    ]);
  });

  test("operatorToolCallCounts uses CTE window pairing without LATERAL and preserves first-result-after-call semantics", async () => {
    const fx = await setup();
    f = fx;
    const now = new Date();
    const [runRow] = await fx.db
      .insert(schema.agentRuns)
      .values({
        orgId: fx.org.id,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        threadRootId: crypto.randomUUID(),
        triggerMessageId: crypto.randomUUID(),
        trigger: "mention",
        hop: 1,
        status: "done",
        createdAt: new Date(now.getTime() - 120_000),
      })
      .returning();
    const run = must(runRow, "run");

    await fx.db.insert(schema.agentRunSteps).values([
      // Stray tool_result BEFORE its call must NOT match the call at seq 2.
      {
        orgId: fx.org.id,
        runId: run.id,
        seq: 1,
        kind: "tool_result",
        data: { toolUseId: "tu-multi", name: "lookup", isError: false, content: "stale" },
        createdAt: new Date(now.getTime() - 100_000),
      },
      {
        orgId: fx.org.id,
        runId: run.id,
        seq: 2,
        kind: "tool_call",
        data: { toolUseId: "tu-multi", name: "lookup", builtIn: true, input: {} },
        createdAt: new Date(now.getTime() - 90_000),
      },
      // First result after seq 2 is error; second result at seq 4 is ok -> must pick seq 3 (error).
      {
        orgId: fx.org.id,
        runId: run.id,
        seq: 3,
        kind: "tool_result",
        data: { toolUseId: "tu-multi", name: "lookup", isError: true, content: "boom" },
        createdAt: new Date(now.getTime() - 80_000),
      },
      {
        orgId: fx.org.id,
        runId: run.id,
        seq: 4,
        kind: "tool_result",
        data: { toolUseId: "tu-multi", name: "lookup", isError: false, content: "late-ok" },
        createdAt: new Date(now.getTime() - 70_000),
      },
      // Refused call (same tool name, builtIn false -> bool_or stays true).
      {
        orgId: fx.org.id,
        runId: run.id,
        seq: 5,
        kind: "tool_call",
        data: { toolUseId: "tu-ref", name: "lookup", builtIn: false, input: {} },
        createdAt: new Date(now.getTime() - 60_000),
      },
      {
        orgId: fx.org.id,
        runId: run.id,
        seq: 6,
        kind: "tool_result",
        data: { toolUseId: "tu-ref", name: "lookup", isError: true, data: { refusal: "noAccess" }, content: "no" },
        createdAt: new Date(now.getTime() - 50_000),
      },
      // Pending call with no result.
      {
        orgId: fx.org.id,
        runId: run.id,
        seq: 7,
        kind: "tool_call",
        data: { toolUseId: "tu-pend", name: "ext_call", builtIn: false, input: {} },
        createdAt: new Date(now.getTime() - 40_000),
      },
      // Call with null toolUseId -> pending.
      {
        orgId: fx.org.id,
        runId: run.id,
        seq: 8,
        kind: "tool_call",
        data: { name: "ext_call", builtIn: false, input: {} },
        createdAt: new Date(now.getTime() - 30_000),
      },
    ]);

    const from = new Date(now.getTime() - 3_600_000);
    const to = new Date(now.getTime() + 60_000);

    const byTool = await captureSql(() =>
      operatorToolCallCounts(fx.db, fx.org.id, { groupBy: "tool", limit: 10, from, to }, now),
    );
    expect(byTool.queries.some((q) => /lateral/i.test(q))).toBe(false);
    expect(byTool.result?.groups).toEqual([
      { group: "ext_call", builtIn: false, calls: 2, errors: 0, refused: 0, pending: 2 },
      { group: "lookup", builtIn: true, calls: 2, errors: 1, refused: 1, pending: 0 },
    ]);

    const onlyErrors = await operatorToolCallCounts(
      fx.db,
      fx.org.id,
      { groupBy: "outcome", outcome: "error", limit: 10, from, to },
      now,
    );
    expect(onlyErrors?.groups).toEqual([
      { group: "error", builtIn: null, calls: 1, errors: 1, refused: 0, pending: 0 },
    ]);

    const counted = await countQueries(() =>
      operatorToolCallCounts(fx.db, fx.org.id, { groupBy: "agent", limit: 10, from, to }, now),
    );
    expect(counted.result?.groups).toEqual([
      { group: fx.agent.id, builtIn: null, calls: 4, errors: 1, refused: 1, pending: 2 },
    ]);
  });
});
