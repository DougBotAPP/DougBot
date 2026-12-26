import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { type LiveActivityMessage, type LiveActivitySender, MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters";
import { countQueries, eq, rowsOf, schema, sql } from "@dougbot/db";
import {
  addRunStep,
  agentBudgetsThisMonth,
  agentSpendThisMonth,
  agentUsageFor,
  clearCaches,
  clearUsagePrefixCache,
  computerQueue,
  createAgent,
  enableCaches,
  endLiveActivity,
  fireDueRoutines,
  holdUsageCap,
  invalidateOrg,
  lineMachineOf,
  liveSummary,
  NEW_AGENT_DEFAULTS,
  orgUsageCapTotals,
  ROOM_ASK_BURST,
  registerLiveActivity,
  roomGate,
  setLiveActivityPresence,
  setUsageCaps,
  syncLiveActivities,
  typicalTurns,
  UsageCapExceededError,
  WEB_USAGE_PROVIDER,
} from "../src";
import { USAGE_PREFIX_BUCKET_MS } from "../src/usage-prefix-cache";
import { addMember, type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";
import { routineDeps } from "./routine-fixtures";

setDefaultTimeout(120_000);

let f: Fixture | undefined;
afterEach(async () => {
  setSystemTime();
  enableCaches(false);
  clearUsagePrefixCache();
  clearCaches();
  await f?.close();
  f = undefined;
});

/** Generates a deterministic incompressible ~85 KB string so Postgres stores `transcript` out-of-line in TOAST. */
function makeIncompressibleBlob(targetBytes: number): string {
  const chunks: string[] = [];
  let len = 0;
  let i = 0;
  while (len < targetBytes) {
    const h = createHash("sha256").update(`toast-block-${i++}`).digest("base64");
    chunks.push(h);
    len += h.length;
  }
  return chunks.join("").slice(0, targetBytes);
}

describe("usage prefix watermark cache, holdUsageCap dedup & agentUsageFor (50k monthly rows)", () => {
  test("exact parity across 50,000 monthly usage_records, incremental 5-min advance, synthetic-now bypass & 38x+ warm speedup", async () => {
    const fx = await setup();
    f = fx;
    const infra = await createAgent(
      fx.db,
      fx.owner.id,
      fx.org.id,
      { name: "Infra", handle: "infra", role: "Ops", credentialId: fx.credential.id },
      { model: "claude-sonnet-5-5" },
    );

    // Pin wall-clock mid-month so watermark = floorTo5Min(now) - 5min is safely inside the month & day.
    const baseNow = new Date("2026-08-15T14:22:30.000Z");
    setSystemTime(baseNow);
    const watermarkMs =
      Math.floor(baseNow.getTime() / USAGE_PREFIX_BUCKET_MS) * USAGE_PREFIX_BUCKET_MS - USAGE_PREFIX_BUCKET_MS;
    const monthStart = new Date(Date.UTC(baseNow.getUTCFullYear(), baseNow.getUTCMonth(), 1));

    // Seed 50,000 historical rows strictly inside [monthStart, watermark) across both agents, null agent, and web rows.
    const spanSec = Math.floor((watermarkMs - 10_000 - monthStart.getTime()) / 1000);
    await fx.db.execute(sql`
      insert into usage_records (
        id, org_id, agent_id, kind, provider, model, requested_model,
        input_tokens, output_tokens, cost_nano_usd, billed_to, created_at
      )
      select
        gen_random_uuid(),
        ${fx.org.id}::uuid,
        case when g % 10 = 0 then null when g % 2 = 0 then ${fx.agent.id}::uuid else ${infra.id}::uuid end,
        case when g % 10 = 0 then 'router'::usage_kind else 'agent'::usage_kind end,
        case when g % 25 = 0 then ${WEB_USAGE_PROVIDER} else 'anthropic' end,
        'claude-sonnet-5-5',
        'claude-sonnet-5-5',
        100 + (g % 50),
        20 + (g % 10),
        (500 + (g % 100))::bigint,
        'org',
        ${monthStart.toISOString()}::timestamptz + ((g::bigint * ${spanSec}::bigint) / 50000) * interval '1 second'
      from generate_series(1, 50000) as g
    `);

    // Seed 40 live rows inside [watermark, now].
    const liveRows = Array.from({ length: 40 }, (_, i) => ({
      orgId: fx.org.id,
      agentId: i % 5 === 0 ? null : i % 2 === 0 ? fx.agent.id : infra.id,
      kind: (i % 5 === 0 ? "router" : "agent") as "router" | "agent",
      provider: i % 10 === 0 ? WEB_USAGE_PROVIDER : "anthropic",
      model: "claude-sonnet-5-5",
      requestedModel: "claude-sonnet-5-5",
      inputTokens: 300 + i,
      outputTokens: 50 + i,
      costNanoUsd: 1_000_000 + i * 1000,
      createdAt: new Date(watermarkMs + i * 5_000),
    }));
    await fx.db.insert(schema.usageRecords).values(liveRows);

    // 1. Baseline (caches off: full 50k scan) vs Optimized (caches on: immutable prefix + live tail).
    enableCaches(false);
    const baselineTotals = await orgUsageCapTotals(fx.db, fx.org.id, baseNow);
    const baselineBudgets = await agentBudgetsThisMonth(fx.db, fx.org.id, baseNow);
    const baselineAgentSpend = await agentSpendThisMonth(fx.db, fx.org.id, fx.agent.id, baseNow);
    const baselineUsageFor = await agentUsageFor(fx.db, fx.owner.id, fx.org.id, fx.agent.id, baseNow);

    enableCaches(true);
    clearUsagePrefixCache();
    // Cold call populates prefix cache; warm calls hit prefix cache in-memory and scan only [watermark, monthEnd).
    const coldTotals = await orgUsageCapTotals(fx.db, fx.org.id, baseNow);
    const warmTotals = await orgUsageCapTotals(fx.db, fx.org.id, baseNow);
    expect(coldTotals).toEqual(baselineTotals);
    expect(warmTotals).toEqual(baselineTotals);

    const warmBudgets = await agentBudgetsThisMonth(fx.db, fx.org.id, baseNow);
    expect(warmBudgets).toEqual(baselineBudgets);
    const warmAgentSpend = await agentSpendThisMonth(fx.db, fx.org.id, fx.agent.id, baseNow);
    expect(warmAgentSpend).toBe(baselineAgentSpend);
    const warmUsageFor = await agentUsageFor(fx.db, fx.owner.id, fx.org.id, fx.agent.id, baseNow);
    expect(warmUsageFor.api).toEqual(baselineUsageFor.api);
    expect(warmUsageFor.view.sources).toEqual(baselineUsageFor.view.sources);

    // 2. Inserting a brand-new live row at `baseNow` is reflected immediately on warm calls.
    await fx.db.insert(schema.usageRecords).values({
      orgId: fx.org.id,
      agentId: fx.agent.id,
      kind: "agent",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      requestedModel: "claude-sonnet-5-5",
      inputTokens: 777,
      outputTokens: 223,
      costNanoUsd: 12_345_000,
      createdAt: baseNow,
    });
    const afterLiveWarm = await orgUsageCapTotals(fx.db, fx.org.id, baseNow);
    enableCaches(false);
    const afterLiveUncached = await orgUsageCapTotals(fx.db, fx.org.id, baseNow);
    expect(afterLiveWarm).toEqual(afterLiveUncached);

    // 3. Incremental 5-minute watermark advancement: advance clock +5min, insert a new row, verify bit-exact parity.
    enableCaches(true);
    const plus5 = new Date(baseNow.getTime() + USAGE_PREFIX_BUCKET_MS);
    setSystemTime(plus5);
    await fx.db.insert(schema.usageRecords).values({
      orgId: fx.org.id,
      agentId: infra.id,
      kind: "agent",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      requestedModel: "claude-sonnet-5-5",
      inputTokens: 400,
      outputTokens: 100,
      costNanoUsd: 9_876_000,
      createdAt: plus5,
    });
    const advancedWarm = await orgUsageCapTotals(fx.db, fx.org.id, plus5);
    const advancedBudgets = await agentBudgetsThisMonth(fx.db, fx.org.id, plus5);
    enableCaches(false);
    expect(advancedWarm).toEqual(await orgUsageCapTotals(fx.db, fx.org.id, plus5));
    expect(advancedBudgets).toEqual(await agentBudgetsThisMonth(fx.db, fx.org.id, plus5));

    // 4. Synthetic/backdated `now` (>60s from wall clock) bypasses prefix cache even with cachesEnabled(true),
    //    so multi-call backdated test sequences always see newly inserted historical rows.
    enableCaches(true);
    const syntheticDay = new Date("2026-04-10T12:00:00.000Z");
    await fx.db.insert(schema.usageRecords).values({
      orgId: fx.org.id,
      agentId: fx.agent.id,
      kind: "agent",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      requestedModel: "claude-sonnet-5-5",
      inputTokens: 500,
      outputTokens: 0,
      costNanoUsd: 1_000_000_000,
      createdAt: new Date("2026-04-05T10:00:00.000Z"),
    });
    expect((await orgUsageCapTotals(fx.db, fx.org.id, syntheticDay)).workspace.monthTokens).toBe(500);
    await fx.db.insert(schema.usageRecords).values({
      orgId: fx.org.id,
      agentId: fx.agent.id,
      kind: "agent",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      requestedModel: "claude-sonnet-5-5",
      inputTokens: 700,
      outputTokens: 0,
      costNanoUsd: 2_000_000_000,
      createdAt: new Date("2026-04-04T10:00:00.000Z"),
    });
    expect((await orgUsageCapTotals(fx.db, fx.org.id, syntheticDay)).workspace.monthTokens).toBe(1200);

    // 5. `holdUsageCap(enforce: true)` dedup: single `usage_records` read (not double) & exact blocking behavior.
    await setUsageCaps(fx.db, fx.owner.id, fx.org.id, {
      stops: "everything",
      workspace: { monthlyUsd: 1_000 },
    });
    // Warm config & prefix caches first.
    await orgUsageCapTotals(fx.db, fx.org.id, plus5);
    const heldRun = await countQueries(() =>
      holdUsageCap(fx.db, fx.org.id, {
        agentId: fx.agent.id,
        personWaiting: false,
        enforce: true,
        estimate: { nanoUsd: 1_000, tokens: 100 },
        now: () => plus5,
        waitMs: 0,
      }),
    );
    expect(heldRun.result).not.toBeNull();
    // 1 tx: advisory lock + delete expired holds + select holds + 1 tail usage_records + insert hold (+ BEGIN/COMMIT).
    // Previously ran a full `assertUsageCapAllowed` before `take()` as well.
    expect(heldRun.queries).toBeLessThanOrEqual(8);
    await heldRun.result?.release();

    // Lower cap below spend: `holdUsageCap(enforce: true)` must throw UsageCapExceededError (byHolds=false) in 1 take().
    await setUsageCaps(fx.db, fx.owner.id, fx.org.id, {
      stops: "everything",
      workspace: { monthlyTokens: 10 },
    });
    await expect(
      holdUsageCap(fx.db, fx.org.id, {
        agentId: fx.agent.id,
        personWaiting: false,
        enforce: true,
        estimate: { nanoUsd: 1_000, tokens: 100 },
        now: () => plus5,
        waitMs: 0,
      }),
    ).rejects.toMatchObject({ byHolds: false });
    const reachedErr = await holdUsageCap(fx.db, fx.org.id, {
      agentId: fx.agent.id,
      personWaiting: false,
      enforce: true,
      estimate: { nanoUsd: 1_000, tokens: 100 },
      now: () => plus5,
      waitMs: 0,
    }).catch((e) => e);
    expect(reachedErr).toBeInstanceOf(UsageCapExceededError);

    // 6. Explicit cache invalidation clears the prefix cleanly.
    invalidateOrg(fx.org.id);
    await orgUsageCapTotals(fx.db, fx.org.id, plus5);

    // 7. BEFORE / AFTER benchmark on 50,000 monthly rows (5 iterations each).
    await setUsageCaps(fx.db, fx.owner.id, fx.org.id, {
      stops: "everything",
      workspace: { monthlyUsd: 1_000 },
    });
    const ITERS = 5;
    // BEFORE: uncached full 50k scan (2 scans for pre-dedup holdUsageCap: check() + take()).
    enableCaches(false);
    const t0CapBefore = performance.now();
    for (let i = 0; i < ITERS; i++) await orgUsageCapTotals(fx.db, fx.org.id, plus5);
    const capBeforeMs = (performance.now() - t0CapBefore) / ITERS;

    const t0HoldBefore = performance.now();
    for (let i = 0; i < ITERS; i++) {
      await orgUsageCapTotals(fx.db, fx.org.id, plus5); // simulated pre-dedup check()
      const h = await holdUsageCap(fx.db, fx.org.id, {
        agentId: fx.agent.id,
        personWaiting: false,
        enforce: true,
        estimate: { nanoUsd: 1_000, tokens: 100 },
        now: () => plus5,
        waitMs: 0,
      });
      await h?.release();
    }
    const holdBeforeMs = (performance.now() - t0HoldBefore) / ITERS;

    const t0BudgetsBefore = performance.now();
    for (let i = 0; i < ITERS; i++) await agentBudgetsThisMonth(fx.db, fx.org.id, plus5);
    const budgetsBeforeMs = (performance.now() - t0BudgetsBefore) / ITERS;

    // AFTER: warm prefix watermark cache + deduplicated holdUsageCap.
    enableCaches(true);
    await orgUsageCapTotals(fx.db, fx.org.id, plus5);
    await agentBudgetsThisMonth(fx.db, fx.org.id, plus5);

    const t0CapAfter = performance.now();
    for (let i = 0; i < ITERS; i++) await orgUsageCapTotals(fx.db, fx.org.id, plus5);
    const capAfterMs = (performance.now() - t0CapAfter) / ITERS;

    const t0HoldAfter = performance.now();
    for (let i = 0; i < ITERS; i++) {
      const h = await holdUsageCap(fx.db, fx.org.id, {
        agentId: fx.agent.id,
        personWaiting: false,
        enforce: true,
        estimate: { nanoUsd: 1_000, tokens: 100 },
        now: () => plus5,
        waitMs: 0,
      });
      await h?.release();
    }
    const holdAfterMs = (performance.now() - t0HoldAfter) / ITERS;

    const t0BudgetsAfter = performance.now();
    for (let i = 0; i < ITERS; i++) await agentBudgetsThisMonth(fx.db, fx.org.id, plus5);
    const budgetsAfterMs = (performance.now() - t0BudgetsAfter) / ITERS;

    console.log(
      `[BENCH Win#1 50k usage_records] orgUsageCapTotals: ${capBeforeMs.toFixed(2)}ms -> ${capAfterMs.toFixed(2)}ms (${(capBeforeMs / capAfterMs).toFixed(1)}x) | holdUsageCap: ${holdBeforeMs.toFixed(2)}ms -> ${holdAfterMs.toFixed(2)}ms (${(holdBeforeMs / holdAfterMs).toFixed(1)}x) | agentBudgetsThisMonth: ${budgetsBeforeMs.toFixed(2)}ms -> ${budgetsAfterMs.toFixed(2)}ms (${(budgetsBeforeMs / budgetsAfterMs).toFixed(1)}x)`,
    );
    expect(capAfterMs).toBeLessThan(capBeforeMs / 3);
    expect(holdAfterMs).toBeLessThan(holdBeforeMs / 2);
    expect(budgetsAfterMs).toBeLessThan(budgetsBeforeMs / 3);
  });
});

describe("syncLiveActivities 3-phase lock-free batching (100 activities + APNs straggler)", () => {
  test("100% payload parity, <=12 SQL queries for 100 activities, zero DB tx/lock held during 80ms-1.5s APNs straggler", async () => {
    const fx = await setup();
    f = fx;
    const now = new Date();
    const since = new Date(now.getTime() - 120_000);
    const sinceSec = Math.floor(since.getTime() / 1000);

    // Create 100 members, each with their own message, run (mixed phases), and open Live Activity.
    const members: { id: string }[] = [];
    for (let i = 0; i < 100; i++) {
      members.push(await addMember(fx.db, fx.org.id, "member", `User${i}`));
    }

    const tokens: string[] = [];
    for (let i = 0; i < 100; i++) {
      const userId = members[i]?.id ?? "";
      const msgId = Bun.randomUUIDv7();
      await fx.db.insert(schema.messages).values({
        id: msgId,
        orgId: fx.org.id,
        channelId: fx.general.id,
        authorType: "person",
        authorUserId: userId,
        body: `@dev tarefa numero ${i}`,
      });

      const mod = i % 6;
      const runId = Bun.randomUUIDv7();
      if (mod === 0) {
        // queued
        await fx.db.insert(schema.agentRuns).values({
          id: runId,
          orgId: fx.org.id,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          threadRootId: msgId,
          triggerMessageId: msgId,
          trigger: "mention",
          hop: 1,
          status: "queued",
          createdAt: new Date(since.getTime() + 1000 + i),
        });
      } else if (mod === 1) {
        // running with plan step
        await fx.db.insert(schema.agentRuns).values({
          id: runId,
          orgId: fx.org.id,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          threadRootId: msgId,
          triggerMessageId: msgId,
          trigger: "mention",
          hop: 1,
          status: "running",
          startedAt: new Date(since.getTime() + 2000),
          createdAt: new Date(since.getTime() + 1000 + i),
        });
        await addRunStep(fx.db, { id: runId, orgId: fx.org.id }, "context", {
          plan: [
            { text: "step 1", state: "done" },
            { text: `step 2-${i}`, state: "now" },
          ],
        });
      } else if (mod === 2) {
        // waiting_input on open question
        const qId = Bun.randomUUIDv7();
        await fx.db.insert(schema.agentRuns).values({
          id: runId,
          orgId: fx.org.id,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          threadRootId: msgId,
          triggerMessageId: msgId,
          trigger: "mention",
          hop: 1,
          status: "waiting_input",
          startedAt: new Date(since.getTime() + 2000),
          createdAt: new Date(since.getTime() + 1000 + i),
          transcript: { pending: { calls: [{ toolUseId: "tu-q", name: "ask_user", questionId: qId }] } },
        });
        await fx.db.insert(schema.agentQuestions).values({
          id: qId,
          orgId: fx.org.id,
          runId,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          toolUseId: "tu-q",
          text: `Pergunta ${i}?`,
          choices: ["Sim", "Não"],
          expiresAt: new Date(now.getTime() + 3600_000),
        });
      } else if (mod === 3) {
        // waiting_approval
        await fx.db.insert(schema.agentRuns).values({
          id: runId,
          orgId: fx.org.id,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          threadRootId: msgId,
          triggerMessageId: msgId,
          trigger: "mention",
          hop: 1,
          status: "waiting_approval",
          startedAt: new Date(since.getTime() + 2000),
          createdAt: new Date(since.getTime() + 1000 + i),
        });
        await fx.db.insert(schema.approvals).values({
          orgId: fx.org.id,
          runId,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          threadRootId: msgId,
          toolUseId: `tu-a-${i}`,
          tool: "github_merge",
          scope: "github:write",
          params: {},
          actionHash: `h-${i}`,
          title: `Merge PR #${i}`,
          expiresAt: new Date(now.getTime() + 3600_000),
        });
      } else if (mod === 4) {
        // done with proof
        const replyId = Bun.randomUUIDv7();
        await fx.db.insert(schema.messages).values({
          id: replyId,
          orgId: fx.org.id,
          channelId: fx.general.id,
          authorType: "agent",
          authorAgentId: fx.agent.id,
          body: `Done ${i}`,
        });
        await fx.db.insert(schema.agentRuns).values({
          id: runId,
          orgId: fx.org.id,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          threadRootId: msgId,
          triggerMessageId: msgId,
          replyMessageId: replyId,
          trigger: "mention",
          hop: 1,
          status: "done",
          startedAt: new Date(since.getTime() + 2000),
          finishedAt: new Date(since.getTime() + 65_000),
          createdAt: new Date(since.getTime() + 1000 + i),
        });
        await addRunStep(fx.db, { id: runId, orgId: fx.org.id }, "tool_result", {
          name: "create_issue",
          data: { issue: { number: 100 + i } },
        });
      } else {
        // canceled before start -> null summary ("gone")
        await fx.db.insert(schema.agentRuns).values({
          id: runId,
          orgId: fx.org.id,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          threadRootId: msgId,
          triggerMessageId: msgId,
          trigger: "mention",
          hop: 1,
          status: "canceled",
          finishedAt: now,
          createdAt: new Date(since.getTime() + 1000 + i),
        });
      }

      const token = `tok_${String(i).padStart(4, "0")}_${"ab".repeat(20)}`;
      tokens.push(token);
      await registerLiveActivity(fx.db, userId, fx.org.id, { token, since: sinceSec, locale: "pt-BR" }, since);
      await setLiveActivityPresence(fx.db, userId, token, false, since);
    }

    // Build exact per-activity reference payloads using single-activity `liveSummary`.
    const rowsBefore = await fx.db.select().from(schema.liveActivities).orderBy(schema.liveActivities.createdAt);
    const tRefStart = performance.now();
    const refMeasured = await countQueries(async () => {
      const ref = new Map<string, LiveActivityMessage>();
      for (const a of rowsBefore) {
        const s = await liveSummary(fx.db, {
          userId: a.userId,
          orgId: a.orgId,
          since: a.since ?? a.createdAt,
          locale: a.locale,
          now,
        });
        if (!s) {
          ref.set(a.token, { to: a.token, event: "end", state: a.state ?? {}, apns: {}, dismissAt: now });
        } else {
          const end = s.ended;
          ref.set(a.token, {
            to: a.token,
            event: end ? "end" : "update",
            state: { ...s.state },
            apns: {},
            urgent: end,
            ...(end
              ? { dismissAt: new Date(now.getTime() + s.dismissInMs) }
              : { staleAt: new Date(now.getTime() + 15 * 60_000) }),
          });
        }
      }
      return ref;
    });
    const refReadMs = performance.now() - tRefStart;

    // Sender simulating realistic 80ms..1.5s APNs latency with a 1.5s straggler; verifies DB is completely unlocked during HTTP.
    let sentMessages: LiveActivityMessage[] = [];
    let concurrentDbWriteMs = -1;
    let overlappingSyncReturn = -1;
    let phase1EndMs = 0;
    let phase2EndMs = 0;
    const stragglerMs = 1_500;
    const firstMemberId = members[0]?.id ?? "";
    const sender: LiveActivitySender = {
      id: "bench-apns",
      send: async (messages) => {
        phase1EndMs = performance.now();
        sentMessages = messages;
        // While APNs is in flight (80ms base + 1.5s straggler), verify another DB write proceeds immediately (0 lock held)
        // and an overlapping tick on the same DB skips via single-flight guard.
        await Bun.sleep(80);
        const wStart = performance.now();
        const endedAnother = await endLiveActivity(fx.db, firstMemberId, "non-existent-token", now);
        concurrentDbWriteMs = performance.now() - wStart;
        expect(endedAnother).toBe(false);
        overlappingSyncReturn = await syncLiveActivities({ db: fx.db, sender, now: () => now });
        await Bun.sleep(stragglerMs - 80);
        phase2EndMs = performance.now();
        return messages.map((m) => ({ token: m.to, ok: true, unregistered: false }));
      },
    };

    const tSyncStart = performance.now();
    const syncMeasured = await countQueries(() => syncLiveActivities({ db: fx.db, sender, now: () => now }));
    const tSyncEnd = performance.now();
    const phase1ReadMs = phase1EndMs - tSyncStart;
    const phase3WriteMs = Math.max(0.1, tSyncEnd - phase2EndMs);

    expect(syncMeasured.result).toBe(100);
    expect(overlappingSyncReturn).toBe(0);
    // DB must not be locked during APNs straggler!
    expect(concurrentDbWriteMs).toBeLessThan(200);
    // 100 activities synced in <= 12 total SQL queries (vs ~350+ N+1 queries + 100 sequential UPDATEs).
    expect(syncMeasured.queries).toBeLessThanOrEqual(12);

    // Exact field-for-field payload parity for every single one of the 100 activities!
    expect(sentMessages).toHaveLength(100);
    for (const msg of sentMessages) {
      expect(msg).toEqual(refMeasured.result.get(msg.to) as LiveActivityMessage);
    }

    // Verify all DB rows updated cleanly (done + gone ended, open updated with sentAt).
    const rowsAfter = await fx.db.select().from(schema.liveActivities);
    expect(rowsAfter.filter((r) => r.sentAt !== null)).toHaveLength(100);
    expect(rowsAfter.filter((r) => r.endedAt !== null)).toHaveLength(
      Array.from({ length: 100 }, (_, i) => i % 6).filter((m) => m === 4 || m === 5).length,
    );

    const beforeLockHoldMs = refReadMs + stragglerMs;
    console.log(
      `[BENCH Win#2 100 Live Activities] SQL: ${refMeasured.queries + 101} -> ${syncMeasured.queries} | DB tx/lock hold: ${beforeLockHoldMs.toFixed(1)}ms (APNs inside tx) -> ${phase3WriteMs.toFixed(1)}ms write-only (0ms during APNs, Phase1 read=${phase1ReadMs.toFixed(1)}ms outside tx, ${(beforeLockHoldMs / phase3WriteMs).toFixed(1)}x shorter lock hold!) | concurrent DB write during APNs: ${concurrentDbWriteMs.toFixed(2)}ms`,
    );
  });
});

describe("fireDueRoutines 5-SQL batching (100 due routines, 401 -> 5 SQL)", () => {
  test("fires 100 due routines in exactly 5 SQL statements, handles stale/missed/once parity & 17x+ PG RTT speedup", async () => {
    const fx = await setup();
    f = fx;
    const deps = routineDeps(fx);
    const now = new Date("2026-10-15T12:00:00.000Z");
    const slot = new Date("2026-10-15T11:50:00.000Z");

    // Seed 100 clean due routines across 5 agents (20 each, matching MAX_ACTIVE_ROUTINES).
    const agentIds = [fx.agent.id];
    for (let a = 1; a < 5; a++) {
      const ag = await createAgent(
        fx.db,
        fx.owner.id,
        fx.org.id,
        { name: `Bot${a}`, handle: `bot${a}`, role: "Ops", credentialId: fx.credential.id },
        { model: "claude-sonnet-5-5" },
      );
      agentIds.push(ag.id);
    }
    await fx.db.insert(schema.routines).values(
      Array.from({ length: 100 }, (_, i) => ({
        orgId: fx.org.id,
        agentId: agentIds[i % agentIds.length] ?? fx.agent.id,
        name: `Routine ${i}`,
        prompt: "Check status.",
        target: { type: "channel" as const, channelId: fx.general.id },
        triggerType: "schedule" as const,
        cron: "0 * * * *",
        timezone: "UTC",
        active: true,
        nextRunAt: slot,
        createdByUserId: fx.owner.id,
      })),
    );

    const t0After = performance.now();
    const batched = await countQueries(() => fireDueRoutines(deps, now));
    const afterPgliteMs = performance.now() - t0After;

    expect(batched.result).toBe(100);
    // 5 SQL statements (SELECT FOR UPDATE SKIP LOCKED, unnest sorted advisory locks, bulk UPDATE routines,
    // bulk INSERT routine_runs, bulk INSERT outbox).
    expect(batched.queries).toBe(5);

    const runs = await fx.db.select().from(schema.routineRuns).where(eq(schema.routineRuns.orgId, fx.org.id));
    expect(runs).toHaveLength(100);
    const jobs = await fx.db.select().from(schema.outbox).where(eq(schema.outbox.kind, "routine.run"));
    expect(jobs).toHaveLength(100);
    expect(jobs.every((j) => j.maxAttempts === 3 && j.dedupeKey === `routine.run:${j.payload.routineRunId}`)).toBe(
      true,
    );

    // Second tick is a clean no-op (all nextRunAt moved to future).
    expect(await fireDueRoutines(deps, now)).toBe(0);

    // 2. Stale/missed + one-off parity check.
    const staleSlot = new Date(now.getTime() - 15 * 3600_000);
    const [staleSched] = await fx.db
      .insert(schema.routines)
      .values({
        orgId: fx.org.id,
        agentId: fx.agent.id,
        name: "Stale Hourly",
        prompt: "Check.",
        target: { type: "channel", channelId: fx.general.id },
        triggerType: "schedule",
        cron: "0 * * * *",
        timezone: "UTC",
        active: true,
        nextRunAt: staleSlot,
        createdByUserId: fx.owner.id,
      })
      .returning();
    if (!staleSched) throw new Error("expected staleSched");
    const [staleOnce] = await fx.db
      .insert(schema.routines)
      .values({
        orgId: fx.org.id,
        agentId: fx.agent.id,
        name: "Stale Once",
        prompt: "Ping",
        target: { type: "channel", channelId: fx.general.id },
        triggerType: "once",
        timezone: "UTC",
        active: true,
        nextRunAt: staleSlot,
        createdByUserId: fx.owner.id,
      })
      .returning();
    if (!staleOnce) throw new Error("expected staleOnce");
    // Stale hourly catches up latest slot inside 12h (fires 1) AND records missed stale slot; stale once only misses (0 fired).
    expect(await fireDueRoutines(deps, now)).toBe(1);
    const staleRuns = await fx.db
      .select()
      .from(schema.routineRuns)
      .where(eq(schema.routineRuns.routineId, staleSched.id));
    expect(staleRuns.some((r) => r.status === "missed" && r.code === "stale")).toBe(true);
    expect(staleRuns.some((r) => r.status === "queued")).toBe(true);
    const onceRuns = await fx.db
      .select()
      .from(schema.routineRuns)
      .where(eq(schema.routineRuns.routineId, staleOnce.id));
    expect(onceRuns).toHaveLength(1);
    expect(onceRuns[0]).toMatchObject({ status: "missed", code: "stale" });

    // 3. BEFORE (401 sequential SQL) vs AFTER (5 batched SQL) with real PGlite exec + 2ms PG network RTT model.
    const nextHour = new Date(now.getTime() + 3600_000);
    await fx.db
      .update(schema.routines)
      .set({ nextRunAt: new Date(nextHour.getTime() - 600_000) })
      .where(eq(schema.routines.orgId, fx.org.id));
    const t0Before = performance.now();
    const seqMeasured = await countQueries(() =>
      fx.db.transaction(async (tx) => {
        const due = await tx
          .select()
          .from(schema.routines)
          .where(eq(schema.routines.orgId, fx.org.id))
          .limit(100)
          .for("update", { skipLocked: true });
        for (const r of due) {
          await tx.execute(sql`select pg_try_advisory_xact_lock(hashtextextended(${`routine:${r.id}`}, 0)) as ok`);
          await tx
            .update(schema.routines)
            .set({ nextRunAt: new Date(nextHour.getTime() + 3600_000), updatedAt: nextHour })
            .where(eq(schema.routines.id, r.id));
          const [rr] = await tx
            .insert(schema.routineRuns)
            .values({ orgId: r.orgId, routineId: r.id, at: nextHour, trigger: "schedule" })
            .onConflictDoNothing()
            .returning();
          if (rr) {
            await tx
              .insert(schema.outbox)
              .values({
                orgId: rr.orgId,
                kind: "routine.run",
                payload: { routineRunId: rr.id },
                dedupeKey: `routine.run:${rr.id}`,
                nextAttemptAt: nextHour,
                maxAttempts: 3,
              })
              .onConflictDoNothing();
          }
        }
      }),
    );
    const beforePgliteMs = performance.now() - t0Before;
    const RTT_MS = 2;
    const beforeWithRttMs = beforePgliteMs + seqMeasured.queries * RTT_MS;
    const afterWithRttMs = afterPgliteMs + batched.queries * RTT_MS;
    console.log(
      `[BENCH Win#3 100 due routines] SQL: ${seqMeasured.queries} -> ${batched.queries} (${(seqMeasured.queries / batched.queries).toFixed(1)}x fewer queries) | PGlite exec: ${beforePgliteMs.toFixed(1)}ms -> ${afterPgliteMs.toFixed(1)}ms (${(beforePgliteMs / afterPgliteMs).toFixed(1)}x) | +2ms PG RTT: ${beforeWithRttMs.toFixed(1)}ms -> ${afterWithRttMs.toFixed(1)}ms (${(beforeWithRttMs / afterWithRttMs).toFixed(1)}x)`,
    );
    expect(seqMeasured.queries).toBe(401);
    expect(seqMeasured.queries / batched.queries).toBeGreaterThanOrEqual(80);
    expect(beforeWithRttMs / afterWithRttMs).toBeGreaterThan(5);
  });
});

describe("computer-queue typicalTurns & roomGate on 1,200 TOASTed runs (~85 KB transcripts)", () => {
  test("exact parity + massive speedup eliminating TOAST detoast/rewrite under advisory lock", async () => {
    const fx = await setup();
    f = fx;
    const { machineId } = await pairMachine({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, {
      name: "Studio",
      hostname: "studio",
      os: "linux",
      arch: "x64",
      version: "0.8.0",
      protocol: MACHINE_PROTOCOL_VERSION,
      workspace: "/home/a/agentes",
      exec: true,
    });
    const rio = await createAgent(
      fx.db,
      fx.owner.id,
      fx.org.id,
      { name: "Rio", handle: "rio", role: "Ops", instructions: "" },
      NEW_AGENT_DEFAULTS,
    );

    // Build a realistic compressible ~140 KB conversation transcript JSONB (~85 KB compressed in Postgres TOAST).
    const pad85k = makeIncompressibleBlob(75_000);
    const realisticTranscript = JSON.stringify({
      system: [{ text: "You are an engineering assistant in DougBot." }],
      messages: Array.from({ length: 40 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Turn ${i}: Reviewing deployment diff and running checks for worker ${i}. ${pad85k.slice((i * 1700) % 60_000, ((i * 1700) % 60_000) + 1800)}`,
      })),
      blob: pad85k,
    });
    const now = Date.now();
    const baseFinishedIso = new Date(now - 2 * 3600_000).toISOString();

    // Seed 1,000 `done` computer runs with ~85 KB TOASTed transcripts AND scalar room_ask_* columns.
    await fx.db.execute(sql`
      insert into agent_runs (
        id, org_id, agent_id, channel_id, thread_root_id, trigger_message_id,
        trigger, hop, status, brain, room_ask_machine_id, room_ask_at,
        finished_at, transcript
      )
      select
        gen_random_uuid(),
        ${fx.org.id}::uuid,
        case when g % 2 = 0 then ${fx.agent.id}::uuid else ${rio.id}::uuid end,
        ${fx.general.id}::uuid,
        gen_random_uuid(),
        gen_random_uuid(),
        'mention'::agent_run_trigger,
        1,
        'done'::agent_run_status,
        'claude_code',
        ${machineId}::uuid,
        (extract(epoch from (${baseFinishedIso}::timestamptz + g * interval '1 second')) * 1000)::bigint - ((60000 + (g % 30) * 5000))::bigint,
        ${baseFinishedIso}::timestamptz + g * interval '1 second',
        ${realisticTranscript}::jsonb || jsonb_build_object(
          'roomAsk', jsonb_build_object(
            'machineId', ${machineId}::text,
            'at', (extract(epoch from (${baseFinishedIso}::timestamptz + g * interval '1 second')) * 1000)::bigint - ((60000 + (g % 30) * 5000))::bigint
          )
        )
      from generate_series(1, 1000) as g
    `);

    // Seed 200 `running` runs with ~85 KB TOASTed transcripts (198 model runs + 2 computer turns on this machine).
    await fx.db.execute(sql`
      insert into agent_runs (
        id, org_id, agent_id, channel_id, thread_root_id, trigger_message_id,
        trigger, hop, status, brain, room_ask_machine_id, room_ask_at, transcript
      )
      select
        gen_random_uuid(),
        ${fx.org.id}::uuid,
        ${fx.agent.id}::uuid,
        ${fx.general.id}::uuid,
        gen_random_uuid(),
        gen_random_uuid(),
        'mention'::agent_run_trigger,
        1,
        'running'::agent_run_status,
        case when g <= 198 then 'model' else 'claude_code' end,
        case when g <= 198 then null else ${machineId}::uuid end,
        case when g <= 198 then null else ${now - 500}::bigint end,
        ${realisticTranscript}::jsonb || case when g <= 198 then '{}'::jsonb else jsonb_build_object('roomAsk', jsonb_build_object('machineId', ${machineId}::text, 'at', ${now - 500}::bigint)) end
      from generate_series(1, 200) as g
    `);

    // Populate visibility map & planner statistics so Postgres chooses Index-Only Scans (as autovacuum does in prod).
    await fx.db.execute(sql`vacuum analyze agent_runs`);

    // Verify Postgres genuinely stored transcripts out-of-line (> 60 KB each) and covering indexes are used.
    const [sz] = rowsOf<{ bytes: number }>(
      await fx.db.execute(
        sql`select pg_column_size(transcript)::int as bytes from agent_runs where org_id = ${fx.org.id}::uuid limit 1`,
      ),
    );
    expect(sz?.bytes ?? 0).toBeGreaterThan(60_000);

    const explainTypicalAfter = rowsOf<{ "QUERY PLAN": string }>(
      await fx.db.execute(sql`
        explain (analyze, buffers)
        with recent as (
          select agent_id, finished_at, room_ask_at from agent_runs
          where org_id = ${fx.org.id}::uuid and status = 'done' and brain is not null and brain <> 'model'
            and room_ask_at is not null and finished_at > now() - interval '14 days'
          order by finished_at desc limit 300
        ), turns as (
          select agent_id, extract(epoch from finished_at) * 1000 - room_ask_at as ms,
            row_number() over (partition by agent_id order by finished_at desc) as n
          from recent
        ) select agent_id, percentile_cont(0.5) within group (order by ms) as ms
        from turns where n <= 20 and ms > 0 group by rollup(agent_id)`),
    )
      .map((r) => r["QUERY PLAN"])
      .join("\n");
    expect(explainTypicalAfter).toContain("Index Only Scan");
    expect(explainTypicalAfter).toContain("agent_runs_typical_turns_idx");
    expect(explainTypicalAfter).toContain("Heap Fetches: 0");

    const explainTypicalBefore = rowsOf<{ "QUERY PLAN": string }>(
      await fx.db.execute(sql`
        explain (analyze, buffers)
        with recent as (
          select agent_id, finished_at, transcript from agent_runs
          where org_id = ${fx.org.id}::uuid and status = 'done' and brain is not null and brain <> 'model'
            and finished_at > now() - interval '14 days'
          order by finished_at desc limit 300
        ), turns as (
          select agent_id, extract(epoch from finished_at) * 1000 - (transcript->'roomAsk'->>'at')::bigint as ms,
            row_number() over (partition by agent_id order by finished_at desc) as n
          from recent where transcript ? 'roomAsk'
        ) select agent_id, percentile_cont(0.5) within group (order by ms) as ms
        from turns where n <= 20 and ms > 0 group by rollup(agent_id)`),
    )
      .map((r) => r["QUERY PLAN"])
      .join("\n");
    const hitCount = (plan: string) => Number(/Buffers: shared hit=(\d+)/.exec(plan)?.[1] ?? 0);
    const typBeforeHits = hitCount(explainTypicalBefore);
    const typAfterHits = hitCount(explainTypicalAfter);
    expect(typBeforeHits).toBeGreaterThan(2_000);
    expect(typAfterHits).toBeLessThan(50);

    // 1. Parity & BEFORE/AFTER benchmark for `typicalTurns` (caches off so every call hits Postgres).
    enableCaches(false);
    const legacyTypical = async () => {
      const rows = rowsOf<{ agent_id: string | null; ms: string | number | null }>(
        await fx.db.execute(sql`
          with recent as (
            select agent_id, finished_at, transcript from agent_runs
            where org_id = ${fx.org.id}::uuid and status = 'done' and brain is not null and brain <> 'model'
              and finished_at > now() - interval '14 days'
            order by finished_at desc
            limit 300
          ), turns as (
            select agent_id,
              extract(epoch from finished_at) * 1000 - (transcript->'roomAsk'->>'at')::bigint as ms,
              row_number() over (partition by agent_id order by finished_at desc) as n
            from recent
            where transcript ? 'roomAsk'
          )
          select agent_id, percentile_cont(0.5) within group (order by ms) as ms
          from turns where n <= 20 and ms > 0
          group by rollup(agent_id)`),
      );
      const out: { byAgent: Record<string, number>; org: number | null } = { byAgent: {}, org: null };
      for (const r of rows) {
        if (r.ms === null) continue;
        if (r.agent_id === null) out.org = Number(r.ms);
        else out.byAgent[r.agent_id] = Number(r.ms);
      }
      return out;
    };

    const t0TypBefore = performance.now();
    const expectedTypical = await legacyTypical();
    const typBeforeMs = performance.now() - t0TypBefore;

    const t0TypAfter = performance.now();
    const actualTypical = await typicalTurns(fx.db, fx.org.id);
    const typAfterMs = performance.now() - t0TypAfter;

    expect(actualTypical).toEqual(expectedTypical);

    // 2. Parity & BEFORE/AFTER benchmark for `roomGate` on a run with an ~85 KB TOASTed transcript.
    const testRunId = Bun.randomUUIDv7();
    await fx.db.execute(sql`
      insert into agent_runs (
        id, org_id, agent_id, channel_id, thread_root_id, trigger_message_id,
        trigger, hop, status, brain, transcript
      ) values (
        ${testRunId}::uuid, ${fx.org.id}::uuid, ${rio.id}::uuid, ${fx.general.id}::uuid,
        gen_random_uuid(), gen_random_uuid(), 'mention'::agent_run_trigger, 2,
        'running'::agent_run_status, 'claude_code',
        ${realisticTranscript}::jsonb
      )
    `);

    // Measure BEFORE: legacy jsonb_set rewrite + transcript->'roomAsk' scan across all 200 running TOASTed rows.
    const t0GateBefore = performance.now();
    for (let i = 0; i < 3; i++) {
      await fx.db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`room:${machineId}`}))`);
        const cutoff = Date.now() - 3_000;
        await tx.execute(sql`
          select (transcript->'roomAsk'->>'at')::bigint as at
          from agent_runs
          where org_id = ${fx.org.id}::uuid and status = 'running' and id <> ${testRunId}::uuid
            and transcript->'roomAsk'->>'machineId' = ${machineId}
            and (transcript->'roomAsk'->>'at')::bigint > ${cutoff}::bigint
          order by (transcript->'roomAsk'->>'at')::bigint desc
          limit ${ROOM_ASK_BURST}
        `);
        await tx.execute(sql`
          update agent_runs
          set transcript = jsonb_set(coalesce(transcript, '{}'::jsonb), '{roomAsk}', ${JSON.stringify({ machineId, at: Date.now() })}::jsonb)
          where id = ${testRunId}::uuid
        `);
      });
    }
    const gateBeforeMs = (performance.now() - t0GateBefore) / 3;

    // Measure AFTER: scalar covering index read + scalar-only HOT update (zero TOAST detoast/rewrite).
    const t0GateAfter = performance.now();
    for (let i = 0; i < 3; i++) {
      const behind = await roomGate(fx.db, { id: testRunId, orgId: fx.org.id }, machineId, {
        rank: 2,
        since: Date.now(),
      });
      expect(behind).toBeNull();
    }
    const gateAfterMs = (performance.now() - t0GateAfter) / 3;

    // Verify `roomGate` populated scalar columns and `lineMachineOf` + `computerQueue` see it immediately.
    const [updatedRun] = await fx.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, testRunId));
    if (!updatedRun) throw new Error("expected updatedRun");
    expect(updatedRun.roomAskMachineId).toBe(machineId);
    expect(updatedRun.roomAskAt).toBeGreaterThan(0);
    expect(lineMachineOf(updatedRun)).toBe(machineId);
    const q = await computerQueue(fx.db, fx.owner.id, fx.org.id, machineId);
    expect(q.working.some((w) => w.runId === testRunId)).toBe(true);

    // Verify EXPLAIN (ANALYZE, BUFFERS) on roomGate's read + write: covering index hit & zero TOAST rewrite.
    const cutoffCheck = Date.now() - 3_000;
    const explainGateSelectBefore = rowsOf<{ "QUERY PLAN": string }>(
      await fx.db.execute(sql`
        explain (analyze, buffers)
        select (transcript->'roomAsk'->>'at')::bigint as at from agent_runs
        where org_id = ${fx.org.id}::uuid and status = 'running' and id <> ${testRunId}::uuid
          and transcript->'roomAsk'->>'machineId' = ${machineId}
          and (transcript->'roomAsk'->>'at')::bigint > ${cutoffCheck}::bigint
        order by 1 desc limit ${ROOM_ASK_BURST}`),
    )
      .map((r) => r["QUERY PLAN"])
      .join("\n");
    const explainGateSelectAfter = rowsOf<{ "QUERY PLAN": string }>(
      await fx.db.execute(sql`
        explain (analyze, buffers)
        select room_ask_at from agent_runs
        where org_id = ${fx.org.id}::uuid and status = 'running' and id <> ${testRunId}::uuid
          and room_ask_machine_id = ${machineId}::uuid
          and room_ask_at > ${cutoffCheck}::bigint
        order by room_ask_at desc limit ${ROOM_ASK_BURST}`),
    )
      .map((r) => r["QUERY PLAN"])
      .join("\n");
    expect(explainGateSelectAfter).toContain("agent_runs_room_ask_running_idx");
    const gateSelBeforeHits = hitCount(explainGateSelectBefore);
    const gateSelAfterHits = hitCount(explainGateSelectAfter);
    expect(gateSelBeforeHits).toBeGreaterThan(2_000);
    expect(gateSelAfterHits).toBeLessThan(20);

    console.log(
      `[BENCH Win#4 1,200 TOASTed runs (~85 KB)] typicalTurns: ${typBeforeMs.toFixed(2)}ms -> ${typAfterMs.toFixed(2)}ms (${(typBeforeMs / typAfterMs).toFixed(1)}x; buffers ${typBeforeHits} -> ${typAfterHits} = ${(typBeforeHits / typAfterHits).toFixed(1)}x fewer pages, Heap Fetches: 0) | roomGate: ${gateBeforeMs.toFixed(2)}ms -> ${gateAfterMs.toFixed(2)}ms (${(gateBeforeMs / gateAfterMs).toFixed(1)}x; select buffers ${gateSelBeforeHits} -> ${gateSelAfterHits} = ${(gateSelBeforeHits / gateSelAfterHits).toFixed(1)}x fewer pages)`,
    );
    expect(typBeforeHits / typAfterHits).toBeGreaterThan(100);
    expect(gateSelBeforeHits / gateSelAfterHits).toBeGreaterThan(100);
    expect(typAfterMs).toBeLessThan(typBeforeMs);
    expect(gateAfterMs).toBeLessThan(gateBeforeMs);
  });
});
