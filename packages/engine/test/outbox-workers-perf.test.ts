import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { countQueries, type Database, eq, inArray, rowsOf, schema, sql, tracingLogger } from "@dougbot/db";
import { createTestDatabase, statementsDuring } from "@dougbot/db/testing";
import {
  claimJobs,
  createCalendarEvent,
  createIssue,
  createRoutine,
  DEFAULT_LEASE_MS,
  enqueue,
  enqueueIdleReflections,
  enqueueVaultSyncs,
  pruneFinishedJobs,
  reconcileWorks,
  sweepProactiveRoutineEvents,
  VAULT_SYNC_JOB,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

type RawQuery = (statement: string, params?: unknown[]) => Promise<unknown>;

async function explainPlan(db: Database, statement: string, params: unknown[]): Promise<string[]> {
  const client = (db as unknown as { $client: { query?: RawQuery; unsafe: RawQuery } }).$client;
  const query = `explain (costs off) ${statement}`;
  const res = client.query ? await client.query(query, params) : await client.unsafe(query, params);
  return rowsOf<{ "QUERY PLAN": string }>(res).map((r) => r["QUERY PLAN"]);
}

describe("outbox.claimJobs parity and EXPLAIN regression", () => {
  let db: Database;
  let close: () => Promise<void>;

  afterEach(async () => {
    const done = close;
    close = undefined as unknown as () => Promise<void>;
    await done?.();
  });

  test("preserves exact lane priority, draft-widget foregrounding, orphaned-run exclusion, fairness, and caps", async () => {
    ({ db, close } = await createTestDatabase());
    const now = new Date("2026-12-25T15:00:00Z");
    const past = (ms: number) => new Date(now.getTime() - ms);

    const [orgA, orgB] = await db
      .insert(schema.organizations)
      .values([{ name: "Org A" }, { name: "Org B" }])
      .returning();
    if (!orgA || !orgB) throw new Error("org seed failed");
    const [agent] = await db
      .insert(schema.agents)
      .values({ orgId: orgA.id, name: "Dev", handle: "dev", model: "claude-sonnet-5-5" })
      .returning();
    const [channel] = await db.insert(schema.channels).values({ orgId: orgA.id, name: "general" }).returning();
    const [dash] = await db.insert(schema.dashboards).values({ orgId: orgA.id, title: "Board" }).returning();
    if (!agent || !channel || !dash) throw new Error("base seed failed");

    const [normalRoutine, draftRoutine] = await db
      .insert(schema.routines)
      .values([
        {
          orgId: orgA.id,
          agentId: agent.id,
          name: "Normal",
          prompt: "Run",
          target: { type: "dm" },
          triggerType: "schedule",
          cron: "0 9 * * *",
        },
        {
          orgId: orgA.id,
          agentId: agent.id,
          name: "Draft widget",
          prompt: "Preview",
          target: { type: "dm" },
          triggerType: "schedule",
          cron: "0 9 * * *",
        },
      ])
      .returning();
    if (!normalRoutine || !draftRoutine) throw new Error("routine seed failed");

    await db.insert(schema.dashboardWidgets).values([
      {
        orgId: orgA.id,
        dashboardId: dash.id,
        agentId: agent.id,
        title: "Live",
        routineId: normalRoutine.id,
        draft: false,
      },
      {
        orgId: orgA.id,
        dashboardId: dash.id,
        agentId: agent.id,
        title: "Draft",
        routineId: draftRoutine.id,
        draft: true,
      },
    ]);

    const makeRun = async (overrides: Partial<typeof schema.agentRuns.$inferInsert> = {}) => {
      const msgId = crypto.randomUUID();
      const [row] = await db
        .insert(schema.agentRuns)
        .values({
          orgId: orgA.id,
          agentId: agent.id,
          channelId: channel.id,
          threadRootId: msgId,
          triggerMessageId: msgId,
          trigger: "mention",
          hop: 1,
          status: "queued",
          background: false,
          ...overrides,
        })
        .returning();
      if (!row) throw new Error("run seed failed");
      return row;
    };

    const fgRun = await makeRun({ background: false });
    const bgRun = await makeRun({ background: true });
    const draftBgRun = await makeRun({ background: true });
    const nonDraftBgRun = await makeRun({ background: true });
    const orphanRunning = await makeRun({ status: "running", background: false });
    const expiredQueued = await makeRun({ status: "queued", background: false });

    const [normalRR, draftRR, linkedDraftRR, linkedLiveRR] = await db
      .insert(schema.routineRuns)
      .values([
        { orgId: orgA.id, routineId: normalRoutine.id, at: past(10_000), trigger: "schedule", status: "queued" },
        { orgId: orgA.id, routineId: draftRoutine.id, at: past(10_000), trigger: "schedule", status: "queued" },
        {
          orgId: orgA.id,
          routineId: draftRoutine.id,
          at: past(9_000),
          trigger: "manual",
          status: "started",
          agentRunId: draftBgRun.id,
        },
        {
          orgId: orgA.id,
          routineId: normalRoutine.id,
          at: past(9_000),
          trigger: "schedule",
          status: "started",
          agentRunId: nonDraftBgRun.id,
        },
      ])
      .returning();
    if (!normalRR || !draftRR || !linkedDraftRR || !linkedLiveRR) throw new Error("routine_runs seed failed");

    // Enqueue representative jobs across every lane and edge case.
    await enqueue(db, { orgId: orgA.id, kind: "message.posted", payload: { tag: "quick" }, runAt: past(5_000) });
    await enqueue(db, {
      orgId: orgA.id,
      kind: "agent_run.execute",
      payload: { tag: "fg-run", runId: fgRun.id },
      runAt: past(5_000),
    });
    await enqueue(db, {
      orgId: orgA.id,
      kind: "agent_run.execute",
      payload: { tag: "draft-bg-run", runId: draftBgRun.id },
      runAt: past(4_000),
    });
    await enqueue(db, {
      orgId: orgA.id,
      kind: "routine.run",
      payload: { tag: "draft-rr", routineRunId: draftRR.id },
      runAt: past(3_000),
    });
    await enqueue(db, {
      orgId: orgA.id,
      kind: "agent_run.execute",
      payload: { tag: "bg-run", runId: bgRun.id },
      runAt: past(5_000),
    });
    await enqueue(db, {
      orgId: orgA.id,
      kind: "agent_run.execute",
      payload: { tag: "live-widget-bg-run", runId: nonDraftBgRun.id },
      runAt: past(4_000),
    });
    await enqueue(db, {
      orgId: orgA.id,
      kind: "routine.run",
      payload: { tag: "normal-rr", routineRunId: normalRR.id },
      runAt: past(3_000),
    });
    await enqueue(db, {
      orgId: orgA.id,
      kind: "doug_council.run",
      payload: { tag: "council" },
      runAt: past(2_000),
    });
    // Future job must not be claimed.
    await enqueue(db, {
      orgId: orgA.id,
      kind: "agent_run.execute",
      payload: { tag: "future" },
      runAt: new Date(now.getTime() + 60_000),
    });
    // Expired-lease processing jobs: orphaned running (skipped), queued (reclaimed), empty payload (reclaimed), maxAttempts exceeded (failed).
    await db.insert(schema.outbox).values([
      {
        orgId: orgA.id,
        kind: "agent_run.execute",
        payload: { tag: "orphan-running", runId: orphanRunning.id },
        status: "processing",
        attempts: 1,
        maxAttempts: 4,
        nextAttemptAt: past(10_000),
        lockedUntil: past(1_000),
        lockedBy: "dead",
      },
      {
        orgId: orgA.id,
        kind: "agent_run.execute",
        payload: { tag: "expired-queued", runId: expiredQueued.id },
        status: "processing",
        attempts: 1,
        maxAttempts: 4,
        nextAttemptAt: past(9_000),
        lockedUntil: past(1_000),
        lockedBy: "dead",
      },
      {
        orgId: orgA.id,
        kind: "agent_run.execute",
        payload: { tag: "expired-null-runid" },
        status: "processing",
        attempts: 1,
        maxAttempts: 4,
        nextAttemptAt: past(8_000),
        lockedUntil: past(1_000),
        lockedBy: "dead",
      },
      {
        orgId: orgA.id,
        kind: "org.delete",
        payload: { tag: "exhausted" },
        status: "processing",
        attempts: 1,
        maxAttempts: 1,
        nextAttemptAt: past(7_000),
        lockedUntil: past(1_000),
        lockedBy: "dead",
      },
    ]);

    const failedTags: string[] = [];
    const claimed = await claimJobs(db, {
      workerId: "w1",
      now,
      batchSize: 20,
      maxLong: 15,
      maxBackground: 10,
      onError: (job, _err, outcome) => {
        if (outcome === "failed") failedTags.push(String(job.payload.tag));
      },
    });

    const laneOf = Object.fromEntries(claimed.map((j) => [String(j.payload.tag), { long: j.long, bg: j.background }]));
    expect(laneOf).toEqual({
      quick: { long: false, bg: false },
      "fg-run": { long: true, bg: false },
      "draft-bg-run": { long: true, bg: false },
      "draft-rr": { long: true, bg: false },
      "expired-queued": { long: true, bg: false },
      "expired-null-runid": { long: true, bg: false },
      "bg-run": { long: true, bg: true },
      "live-widget-bg-run": { long: true, bg: true },
      "normal-rr": { long: true, bg: true },
      council: { long: true, bg: true },
    });
    expect(failedTags).toEqual(["exhausted"]);

    // Verify background budget cap and cross-org fairness.
    for (let i = 0; i < 6; i++) {
      await enqueue(db, { orgId: orgA.id, kind: "routine.run", payload: { org: "A", i }, runAt: past(60_000 - i) });
    }
    for (let i = 0; i < 2; i++) {
      await enqueue(db, { orgId: orgB.id, kind: "routine.run", payload: { org: "B", i }, runAt: past(1_000 - i) });
    }
    const fair = await claimJobs(db, {
      workerId: "w2",
      now: new Date(now.getTime() + 100),
      batchSize: 4,
      maxLong: 4,
      maxBackground: 2,
    });
    expect(fair).toHaveLength(2);
    expect(fair.every((j) => j.background)).toBe(true);
    // Org A already holds background jobs from w1 above, so Org B claims both slots first.
    expect(fair.map((j) => j.orgId)).toEqual([orgB.id, orgB.id]);

    // Lease expiry brings back remaining unclaimed jobs only after DEFAULT_LEASE_MS.
    expect(
      await claimJobs(db, {
        workerId: "w3",
        now: new Date(now.getTime() + DEFAULT_LEASE_MS + 5_000),
        maxLong: 0,
        maxQuick: 10,
      }),
    ).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "message.posted" })]));
  });

  test("EXPLAIN proves claimJobs uses zero Seq Scans on agent_runs, routine_runs, or outbox", async () => {
    ({ db, close } = await createTestDatabase());
    const [org] = await db.insert(schema.organizations).values({ name: "Scale Org" }).returning();
    if (!org) throw new Error("org seed failed");
    const [agent] = await db
      .insert(schema.agents)
      .values({ orgId: org.id, name: "Dev", handle: "dev", model: "claude-sonnet-5-5" })
      .returning();
    const [channel] = await db.insert(schema.channels).values({ orgId: org.id, name: "general" }).returning();
    const [dash] = await db.insert(schema.dashboards).values({ orgId: org.id, title: "D" }).returning();
    if (!agent || !channel || !dash) throw new Error("seed failed");
    const [routine, draftRoutine] = await db
      .insert(schema.routines)
      .values([
        {
          orgId: org.id,
          agentId: agent.id,
          name: "R",
          prompt: "P",
          target: { type: "dm" },
          triggerType: "schedule",
          cron: "0 9 * * *",
        },
        {
          orgId: org.id,
          agentId: agent.id,
          name: "Draft R",
          prompt: "P",
          target: { type: "dm" },
          triggerType: "schedule",
          cron: "0 9 * * *",
        },
      ])
      .returning();
    if (!routine || !draftRoutine) throw new Error("routine seed failed");
    await db.insert(schema.dashboardWidgets).values({
      orgId: org.id,
      dashboardId: dash.id,
      agentId: agent.id,
      title: "Draft",
      routineId: draftRoutine.id,
      draft: true,
    });

    await db.execute(sql`
      insert into agent_runs (id, org_id, agent_id, channel_id, thread_root_id, trigger_message_id, trigger, hop, status, background, created_at)
      select gen_random_uuid(), ${org.id}::uuid, ${agent.id}::uuid, ${channel.id}::uuid, gen_random_uuid(), gen_random_uuid(),
        'mention'::agent_run_trigger, 1, 'done'::agent_run_status, (g % 2 = 0), now() - (g || ' seconds')::interval
      from generate_series(1, 3000) g
    `);
    await db.execute(sql`
      insert into routine_runs (id, org_id, routine_id, at, trigger, status, created_at)
      select gen_random_uuid(), ${org.id}::uuid, ${routine.id}::uuid, now() - (g || ' minutes')::interval,
        'schedule', 'reported', now() - (g || ' minutes')::interval
      from generate_series(1, 3000) g
    `);
    await db.execute(sql`
      insert into outbox (id, org_id, kind, payload, status, next_attempt_at, created_at, completed_at)
      select gen_random_uuid(), ${org.id}::uuid, 'message.posted', '{}'::jsonb, 'done'::outbox_status,
        now() - interval '30 days', now() - interval '30 days', now() - interval '30 days'
      from generate_series(1, 3000) g
    `);

    const fgRuns = rowsOf<{ id: string }>(
      await db.execute(sql`select id from agent_runs where not background limit 60`),
    );
    const bgRuns = rowsOf<{ id: string }>(await db.execute(sql`select id from agent_runs where background limit 60`));
    const rrs = rowsOf<{ id: string }>(await db.execute(sql`select id from routine_runs limit 60`));
    const dueAt = new Date(Date.now() - 5_000);
    await db.insert(schema.outbox).values([
      ...fgRuns.map((r) => ({
        orgId: org.id,
        kind: "agent_run.execute",
        payload: { runId: r.id },
        nextAttemptAt: dueAt,
      })),
      ...bgRuns.map((r) => ({
        orgId: org.id,
        kind: "agent_run.execute",
        payload: { runId: r.id },
        nextAttemptAt: dueAt,
      })),
      ...rrs.map((rr) => ({
        orgId: org.id,
        kind: "routine.run",
        payload: { routineRunId: rr.id },
        nextAttemptAt: dueAt,
      })),
    ]);
    for (const table of ["agent_runs", "routine_runs", "outbox", "dashboard_widgets"]) {
      await db.execute(sql.raw(`analyze ${table}`));
    }

    const logged = spyOn(tracingLogger, "logQuery");
    const statements: { query: string; params: unknown[] }[] = [];
    try {
      await claimJobs(db, { workerId: "w-plan", batchSize: 100, maxLong: 100, maxBackground: 20 });
      for (const call of logged.mock.calls) {
        const [text, params] = call as readonly unknown[];
        if (typeof text === "string" && Array.isArray(params)) statements.push({ query: text, params });
      }
    } finally {
      logged.mockRestore();
    }

    // Should have run dueKindCounts + long claim + background claim.
    expect(statements.length).toBeGreaterThanOrEqual(3);
    for (const stmt of statements) {
      const plan = await explainPlan(db, stmt.query, stmt.params);
      const joined = plan.join("\n");
      expect(joined).not.toMatch(/Seq Scan on (?:agent_runs|routine_runs|outbox)\b/);
      expect(joined).not.toContain("hashed SubPlan");
    }
  });
});

describe("sweepProactiveRoutineEvents dedupe parity and steady-state SQL count", () => {
  let f: Fixture;

  afterEach(async () => {
    const current = f;
    f = undefined as unknown as Fixture;
    await current?.close();
  });

  test("1st pass creates exact runs; 2nd pass runs <= 5 SQL for 50 overdue issues + 50 WA chats + calendar events", async () => {
    f = await setup();
    const deps = () => ({ db: f.db, pubsub: f.pubsub });
    const now = new Date("2026-12-25T15:00:00.000Z");

    const rSoon = await createRoutine(deps(), f.owner.id, f.org.id, {
      name: "Starting soon",
      agentId: f.agent.id,
      prompt: "Brief",
      trigger: { type: "event", event: "calendar.event_starting_soon" },
      target: { type: "dm" },
    });
    const rEnded = await createRoutine(deps(), f.owner.id, f.org.id, {
      name: "Ended",
      agentId: f.agent.id,
      prompt: "Follow up",
      trigger: { type: "event", event: "calendar.event_ended" },
      target: { type: "dm" },
    });
    const rOverdue = await createRoutine(deps(), f.owner.id, f.org.id, {
      name: "Overdue",
      agentId: f.agent.id,
      prompt: "Chase",
      trigger: { type: "event", event: "issue.overdue" },
      target: { type: "dm" },
    });
    const rWa = await createRoutine(deps(), f.owner.id, f.org.id, {
      name: "Unanswered WA",
      agentId: f.agent.id,
      prompt: "Reply",
      trigger: { type: "event", event: "whatsapp.chat_unanswered" },
      target: { type: "dm" },
    });

    const soonEv = await createCalendarEvent(deps(), f.owner.id, f.org.id, {
      title: "Sync",
      start: new Date(now.getTime() + 15 * 60_000).toISOString(),
      end: new Date(now.getTime() + 45 * 60_000).toISOString(),
      participants: [{ type: "person", id: f.owner.id }],
    });
    const endedEv = await createCalendarEvent(deps(), f.owner.id, f.org.id, {
      title: "Retro",
      start: new Date(now.getTime() - 90 * 60_000).toISOString(),
      end: new Date(now.getTime() - 30 * 60_000).toISOString(),
      participants: [{ type: "person", id: f.owner.id }],
    });

    const yesterday = "2026-12-24";
    const seededIssues = await dbInsertIssues(f.db, f.org.id, f.owner.id, yesterday, 50);

    const [waAccount] = await f.db
      .insert(schema.whatsappAccounts)
      .values({
        orgId: f.org.id,
        label: "Suporte",
        status: "connected",
        instanceId: "inst-perf",
        tokenCiphertext: "c",
        wrappedDataKey: "w",
        kekId: "k",
        hookHash: "hook-perf",
        createdBy: f.owner.id,
        people: [f.owner.id],
      })
      .returning();
    if (!waAccount) throw new Error("wa account seed failed");
    const lastAt = new Date(now.getTime() - 45 * 60_000);
    const seededChats = await f.db
      .insert(schema.whatsappChats)
      .values(
        Array.from({ length: 50 }, (_, i) => ({
          orgId: f.org.id,
          accountId: waAccount.id,
          jid: `551199990${String(i).padStart(4, "0")}@s.whatsapp.net`,
          name: `Client ${i}`,
          lastFromMe: false,
          needsPerson: false,
          lastAt,
          lastText: "Waiting",
        })),
      )
      .returning({ id: schema.whatsappChats.id });

    const first = await sweepProactiveRoutineEvents({ db: f.db }, { now });
    expect(first).toEqual({
      calendarStartingSoon: 1,
      calendarEnded: 1,
      issueOverdue: 50,
      kanbanDueSoon: 0,
      kanbanStale: 0,
      whatsappUnanswered: 50,
    });

    // Verify exact dedupeKey format stored in routine_runs.
    const runs = await f.db.select().from(schema.routineRuns);
    expect(runs.find((r) => r.routineId === rSoon.id)?.dedupeKey).toBe(
      `calendar.event_starting_soon:${soonEv.id}:${new Date(soonEv.start).toISOString()}`,
    );
    expect(runs.find((r) => r.routineId === rEnded.id)?.dedupeKey).toBe(
      `calendar.event_ended:${endedEv.id}:${new Date(endedEv.end).toISOString()}`,
    );
    const overdueRun = runs.find((r) => r.routineId === rOverdue.id);
    const overdueKeys = (overdueRun?.event as { dedupeKeys?: string[] } | null)?.dedupeKeys ?? [];
    expect(overdueKeys).toContain(`issue.overdue:${seededIssues[0]?.id}:${yesterday}`);
    expect(overdueKeys).toContain(`issue.overdue:${seededIssues[49]?.id}:${yesterday}`);
    const waRun = runs.find((r) => r.routineId === rWa.id);
    const waKeys = (waRun?.event as { dedupeKeys?: string[] } | null)?.dedupeKeys ?? [];
    const expectedSec = Math.floor(lastAt.getTime() / 1000);
    expect(waKeys).toContain(`whatsapp.chat_unanswered:${seededChats[0]?.id}:${expectedSec}`);
    expect(waKeys).toContain(`whatsapp.chat_unanswered:${seededChats[49]?.id}:${expectedSec}`);

    // 2nd pass (steady state): 0 fired AND constant <= 5 SQL (1 active routines + 4 event queries).
    const second = await countQueries(() => sweepProactiveRoutineEvents({ db: f.db }, { now }));
    expect(second.result).toEqual({
      calendarStartingSoon: 0,
      calendarEnded: 0,
      issueOverdue: 0,
      kanbanDueSoon: 0,
      kanbanStale: 0,
      whatsappUnanswered: 0,
    });
    expect(second.queries).toBeLessThanOrEqual(5);

    // Adding a second overdue routine and 1 new overdue issue fires both appropriately, then returns to steady state.
    await createRoutine(deps(), f.owner.id, f.org.id, {
      name: "Second Overdue",
      agentId: f.agent.id,
      prompt: "Chase again",
      trigger: { type: "event", event: "issue.overdue" },
      target: { type: "dm" },
    });
    await createIssue(deps(), { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Brand new overdue",
      dueDate: yesterday,
    });
    const third = await sweepProactiveRoutineEvents({ db: f.db }, { now });
    // Routine 1 gets the 1 new issue; Routine 2 gets all 51 issues.
    expect(third.issueOverdue).toBe(52);
    const fourth = await countQueries(() => sweepProactiveRoutineEvents({ db: f.db }, { now }));
    expect(fourth.result.issueOverdue).toBe(0);
    expect(fourth.queries).toBeLessThanOrEqual(5);

    // Non-authorized routine creator on WhatsApp does not receive the chat.
    const outsider = await addMember(f.db, f.org.id, "member", "No Access");
    const [rHidden] = await f.db
      .insert(schema.routines)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        name: "No WA access",
        prompt: "Reply",
        triggerType: "event",
        event: "whatsapp.chat_unanswered",
        target: { type: "dm" },
        createdByUserId: outsider.id,
      })
      .returning();
    if (!rHidden) throw new Error("hidden routine seed failed");
    const fifth = await sweepProactiveRoutineEvents({ db: f.db }, { now });
    expect(fifth.whatsappUnanswered).toBe(0);
    const hiddenRuns = await f.db.select().from(schema.routineRuns).where(eq(schema.routineRuns.routineId, rHidden.id));
    expect(hiddenRuns).toHaveLength(0);
  });
});

async function dbInsertIssues(db: Database, orgId: string, userId: string, dueDate: string, count: number) {
  return db
    .insert(schema.issues)
    .values(
      Array.from({ length: count }, (_, i) => ({
        orgId,
        number: 1000 + i,
        title: `Overdue #${i + 1}`,
        status: "todo" as const,
        dueDate,
        createdByType: "person",
        createdById: userId,
      })),
    )
    .returning({ id: schema.issues.id });
}

describe("enqueueIdleReflections parity, zero-scan guard, and no starvation", () => {
  let f: Fixture;

  afterEach(async () => {
    const current = f;
    f = undefined as unknown as Fixture;
    await current?.close();
  });

  test("skips scanning messages when all orgs have memory_review_interval > 0", async () => {
    f = await setup();
    const now = new Date("2026-12-25T15:00:00Z");
    const idleAt = new Date(now.getTime() - 4 * 3600_000);
    const rootId = crypto.randomUUID();
    await f.db.insert(schema.messages).values([
      {
        orgId: f.org.id,
        channelId: f.general.id,
        threadId: rootId,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "a",
        createdAt: idleAt,
      },
      {
        orgId: f.org.id,
        channelId: f.general.id,
        threadId: rootId,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "b",
        createdAt: idleAt,
      },
    ]);
    await f.db.insert(schema.organizationSettings).values({ orgId: f.org.id, memoryReviewInterval: 20 });

    const statements = await statementsDuring(async () => {
      expect(await enqueueIdleReflections(f.context, now)).toBe(0);
    });
    expect(statements).toHaveLength(1);
    expect(statements.every((s) => !/\bmessages\b/i.test(s))).toBe(true);
  });

  test("already-covered threads do not starve new idle threads past LIMIT 500", async () => {
    f = await setup();
    const now = new Date("2026-12-25T15:00:00.000Z");
    const idleAt = new Date(now.getTime() - 4 * 3600_000);
    const newerIdleAt = new Date(now.getTime() - 3 * 3600_000);

    // Default org has no organization_settings row -> memoryReviewInterval resolves to 0 (reflection enabled).
    const coveredRoots = Array.from({ length: 505 }, () => crypto.randomUUID());
    const cappedRoot = crypto.randomUUID();
    const updatedRoot = crypto.randomUUID();
    const freshRoot1 = crypto.randomUUID();
    const freshRoot2 = crypto.randomUUID();

    const msgRows: (typeof schema.messages.$inferInsert)[] = [];
    for (const tid of coveredRoots) {
      msgRows.push(
        {
          orgId: f.org.id,
          channelId: f.general.id,
          threadId: tid,
          authorType: "person",
          authorUserId: f.owner.id,
          body: "1",
          createdAt: idleAt,
        },
        {
          orgId: f.org.id,
          channelId: f.general.id,
          threadId: tid,
          authorType: "person",
          authorUserId: f.owner.id,
          body: "2",
          createdAt: idleAt,
        },
      );
    }
    for (const tid of [cappedRoot, freshRoot1, freshRoot2]) {
      msgRows.push(
        {
          orgId: f.org.id,
          channelId: f.general.id,
          threadId: tid,
          authorType: "person",
          authorUserId: f.owner.id,
          body: "1",
          createdAt: idleAt,
        },
        {
          orgId: f.org.id,
          channelId: f.general.id,
          threadId: tid,
          authorType: "person",
          authorUserId: f.owner.id,
          body: "2",
          createdAt: idleAt,
        },
      );
    }
    msgRows.push(
      {
        orgId: f.org.id,
        channelId: f.general.id,
        threadId: updatedRoot,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "1",
        createdAt: idleAt,
      },
      {
        orgId: f.org.id,
        channelId: f.general.id,
        threadId: updatedRoot,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "2",
        createdAt: newerIdleAt,
      },
    );
    for (let i = 0; i < msgRows.length; i += 500) {
      await f.db.insert(schema.messages).values(msgRows.slice(i, i + 500));
    }

    // Mark 505 threads covered up to idleAt, 1 thread at maxPerThread cap, and updatedRoot covered only up to idleAt.
    await f.db.insert(schema.threadReflections).values([
      ...coveredRoots.map((tid) => ({
        orgId: f.org.id,
        threadRootId: tid,
        channelId: f.general.id,
        runs: 1,
        coveredUntil: idleAt,
      })),
      {
        orgId: f.org.id,
        threadRootId: cappedRoot,
        channelId: f.general.id,
        runs: 5,
        coveredUntil: new Date(idleAt.getTime() - 60_000),
      },
      { orgId: f.org.id, threadRootId: updatedRoot, channelId: f.general.id, runs: 1, coveredUntil: idleAt },
    ]);

    expect(await enqueueIdleReflections(f.context, now)).toBe(3);
    const jobs = await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, "context.reflect"));
    expect(jobs.map((j) => String(j.payload.threadRootId)).sort()).toEqual(
      [freshRoot1, freshRoot2, updatedRoot].sort(),
    );

    // Once those 3 are marked covered, steady state queues 0 in 2 queries.
    await f.db.insert(schema.threadReflections).values([
      { orgId: f.org.id, threadRootId: freshRoot1, channelId: f.general.id, runs: 1, coveredUntil: idleAt },
      { orgId: f.org.id, threadRootId: freshRoot2, channelId: f.general.id, runs: 1, coveredUntil: idleAt },
    ]);
    await f.db
      .update(schema.threadReflections)
      .set({ coveredUntil: newerIdleAt, runs: 2 })
      .where(eq(schema.threadReflections.threadRootId, updatedRoot));

    const steady = await countQueries(() => enqueueIdleReflections(f.context, now));
    expect(steady.result).toBe(0);
    expect(steady.queries).toBe(2);
  });
});

describe("reconcileWorks steady-state SQL count and parity", () => {
  let f: Fixture;

  afterEach(async () => {
    const current = f;
    f = undefined as unknown as Fixture;
    await current?.close();
  });

  test("executes <= 3 SQL for 50 live works and preserves terminal closing and queued release", async () => {
    f = await setup();
    const now = new Date();
    const bigTranscript = {
      messages: Array.from({ length: 20 }, (_, i) => ({ role: "user", content: "x".repeat(300) + i })),
    };

    const works = await f.db
      .insert(schema.agentWorks)
      .values(
        Array.from({ length: 50 }, (_, i) => ({
          orgId: f.org.id,
          agentId: f.agent.id,
          channelId: f.general.id,
          anchorMessageId: crypto.randomUUID(),
          ownThread: false,
          title: `Live work ${i}`,
          status: "live",
          how: "agent",
          lastUpdateAt: now,
        })),
      )
      .returning({ id: schema.agentWorks.id });

    const runs = await f.db
      .insert(schema.agentRuns)
      .values(
        works.map((w) => ({
          orgId: f.org.id,
          agentId: f.agent.id,
          channelId: f.general.id,
          threadRootId: crypto.randomUUID(),
          triggerMessageId: crypto.randomUUID(),
          trigger: "mention" as const,
          hop: 1,
          status: "running" as const,
          workId: w.id,
          transcript: bigTranscript,
        })),
      )
      .returning({ id: schema.agentRuns.id, workId: schema.agentRuns.workId });

    // Steady state: 50 live works with running runs -> 0 closed, <= 3 SQL (1 single lateral query).
    const steady = await countQueries(() => reconcileWorks({ db: f.db, pubsub: f.pubsub }));
    expect(steady.result).toBe(0);
    expect(steady.queries).toBeLessThanOrEqual(3);

    // Move 46 live works to done so releasing a queued work fits within org/agent caps.
    const keepLive = works.slice(0, 4);
    const bulkDone = works.slice(4);
    await f.db
      .update(schema.agentWorks)
      .set({ status: "done", finishedAt: now })
      .where(
        inArray(
          schema.agentWorks.id,
          bulkDone.map((w) => w.id),
        ),
      );

    const [r0, r1, r2, r3] = runs;
    const [w0, w1, w2, w3] = keepLive;
    if (!r0 || !r1 || !r2 || !r3 || !w0 || !w1 || !w2 || !w3) throw new Error("work/run seed failed");

    // Make the 4 remaining live works: done, failed, canceled, and orphaned (run unlinked).
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, r0.id));
    await f.db
      .update(schema.agentRuns)
      .set({ status: "failed", error: "budget_exceeded" })
      .where(eq(schema.agentRuns.id, r1.id));
    await f.db.update(schema.agentRuns).set({ status: "canceled" }).where(eq(schema.agentRuns.id, r2.id));
    await f.db.update(schema.agentRuns).set({ workId: null }).where(eq(schema.agentRuns.id, r3.id));

    // Add 1 queued work whose parked run is waiting_input (non-terminal) so it gets released to live.
    const [queuedWork] = await f.db
      .insert(schema.agentWorks)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        anchorMessageId: crypto.randomUUID(),
        ownThread: false,
        title: "Queued work",
        status: "queued",
        how: "agent",
        lastUpdateAt: now,
      })
      .returning({ id: schema.agentWorks.id });
    if (!queuedWork) throw new Error("queued work seed failed");
    await f.db.insert(schema.agentRuns).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: crypto.randomUUID(),
      triggerMessageId: crypto.randomUUID(),
      trigger: "mention",
      hop: 1,
      status: "waiting_input",
      workId: queuedWork.id,
    });

    expect(await reconcileWorks({ db: f.db, pubsub: f.pubsub })).toBe(4);
    const updated = await f.db
      .select({ id: schema.agentWorks.id, status: schema.agentWorks.status })
      .from(schema.agentWorks)
      .where(inArray(schema.agentWorks.id, [...keepLive.map((w) => w.id), queuedWork.id]));
    const statusById = Object.fromEntries(updated.map((r) => [r.id, r.status]));
    expect(statusById[w0.id]).toBe("done");
    expect(statusById[w1.id]).toBe("failed");
    expect(statusById[w2.id]).toBe("canceled");
    expect(statusById[w3.id]).toBe("failed");
    expect(statusById[queuedWork.id]).toBe("live");
  });
});

describe("enqueueVaultSyncs constant SQL and idempotency", () => {
  let db: Database;
  let close: () => Promise<void>;

  afterEach(async () => {
    const done = close;
    close = undefined as unknown as () => Promise<void>;
    await done?.();
  });

  test("queues 50 vault connections in <= 3 SQL and stays idempotent per window", async () => {
    ({ db, close } = await createTestDatabase());
    const now = new Date("2026-12-25T15:00:00Z");
    const stale = new Date(now.getTime() - 30 * 60_000);

    const [org, deletingOrg] = await db
      .insert(schema.organizations)
      .values([{ name: "Active Org" }, { name: "Closing Org", deletionDueAt: new Date(now.getTime() + 86_400_000) }])
      .returning();
    if (!org || !deletingOrg) throw new Error("org seed failed");

    const base = {
      kind: "onepassword",
      secretCiphertext: "c",
      wrappedDataKey: "w",
      kekId: "k",
      status: "ready",
    };
    await db.insert(schema.vaultConnections).values([
      ...Array.from({ length: 50 }, (_, i) => ({ ...base, orgId: org.id, label: `Due ${i}`, syncedAt: stale })),
      // Excluded: freshly synced, auth_failed refusal, closed org.
      { ...base, orgId: org.id, label: "Fresh", syncedAt: now },
      { ...base, orgId: org.id, label: "Auth Failed", status: "error", errorCode: "auth_failed", syncedAt: stale },
      { ...base, orgId: deletingOrg.id, label: "Deleting Org", syncedAt: stale },
    ]);

    const first = await countQueries(() => enqueueVaultSyncs(db, now));
    expect(first.result).toBe(50);
    expect(first.queries).toBeLessThanOrEqual(3);

    const jobs1 = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, VAULT_SYNC_JOB));
    expect(jobs1).toHaveLength(50);
    expect(jobs1.every((j) => j.maxAttempts === 1 && typeof j.payload.connectionId === "string")).toBe(true);

    // Same 10-minute window: idempotent, still <= 3 SQL and still 50 rows.
    const second = await countQueries(() => enqueueVaultSyncs(db, now));
    expect(second.result).toBe(50);
    expect(second.queries).toBeLessThanOrEqual(3);
    expect(await db.select().from(schema.outbox).where(eq(schema.outbox.kind, VAULT_SYNC_JOB))).toHaveLength(50);

    // Next 10-minute window: enqueues 50 new jobs in <= 3 SQL.
    const nextWindow = await countQueries(() => enqueueVaultSyncs(db, new Date(now.getTime() + 10 * 60_000)));
    expect(nextWindow.result).toBe(50);
    expect(nextWindow.queries).toBeLessThanOrEqual(3);
    expect(await db.select().from(schema.outbox).where(eq(schema.outbox.kind, VAULT_SYNC_JOB))).toHaveLength(100);
  });
});

describe("pruneFinishedJobs parity, batching, and EXPLAIN regression", () => {
  let db: Database;
  let close: () => Promise<void>;

  afterEach(async () => {
    const done = close;
    close = undefined as unknown as () => Promise<void>;
    await done?.();
  });

  test("deletes exact eligible rows across pages without Seq Scan on outbox", async () => {
    ({ db, close } = await createTestDatabase());
    const now = new Date("2026-12-25T15:00:00Z");
    const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
    const [org] = await db.insert(schema.organizations).values({ name: "Prune Org" }).returning();
    if (!org) throw new Error("org seed failed");

    // Seed 2,000 old deletable rows + edge-case rows to keep, and verify EXPLAIN first.
    await db.execute(sql`
      insert into outbox (id, org_id, kind, payload, status, next_attempt_at, created_at, completed_at)
      select gen_random_uuid(), ${org.id}::uuid, 'message.posted', '{}'::jsonb, 'done'::outbox_status,
        ${ago(120).toISOString()}::timestamptz, ${ago(120).toISOString()}::timestamptz, ${ago(120).toISOString()}::timestamptz
      from generate_series(1, 2000) g
    `);
    await db.insert(schema.outbox).values([
      {
        orgId: org.id,
        kind: "agent_run.execute",
        dedupeKey: "agent_run.execute:old-failed",
        payload: {},
        status: "failed",
        nextAttemptAt: ago(100),
        createdAt: ago(100),
        completedAt: null,
      },
      // Must be kept: deduped kind outside JOBS_ASKED_ONCE, pending old, finished recently, created recently.
      {
        orgId: org.id,
        kind: "right_hand.welcome",
        dedupeKey: "right_hand.welcome:keep",
        payload: {},
        status: "done",
        nextAttemptAt: ago(120),
        createdAt: ago(120),
        completedAt: ago(120),
      },
      {
        orgId: org.id,
        kind: "message.posted",
        payload: {},
        status: "pending",
        nextAttemptAt: ago(120),
        createdAt: ago(120),
      },
      {
        orgId: org.id,
        kind: "message.posted",
        payload: {},
        status: "done",
        nextAttemptAt: ago(120),
        createdAt: ago(120),
        completedAt: ago(10),
      },
      {
        orgId: org.id,
        kind: "message.posted",
        payload: {},
        status: "done",
        nextAttemptAt: ago(5),
        createdAt: ago(5),
        completedAt: ago(5),
      },
    ]);
    await db.execute(sql`analyze outbox`);

    const logged = spyOn(tracingLogger, "logQuery");
    let pruneStmt: { query: string; params: unknown[] } | undefined;
    try {
      const removed = await pruneFinishedJobs(db, { days: 90, now, batch: 500 });
      expect(removed).toBe(2001);
      for (const call of logged.mock.calls) {
        const [text, params] = call as readonly unknown[];
        if (typeof text === "string" && text.includes("delete from") && Array.isArray(params)) {
          pruneStmt = { query: text, params };
          break;
        }
      }
    } finally {
      logged.mockRestore();
    }

    const left = await db.select({ kind: schema.outbox.kind, status: schema.outbox.status }).from(schema.outbox);
    expect(left).toHaveLength(4);
    expect(left.map((r) => `${r.kind}:${r.status}`).sort()).toEqual([
      "message.posted:done",
      "message.posted:done",
      "message.posted:pending",
      "right_hand.welcome:done",
    ]);

    // Re-seed 2,000 rows to verify EXPLAIN of the DELETE uses PK index instead of Seq Scan on outbox.
    await db.execute(sql`
      insert into outbox (id, org_id, kind, payload, status, next_attempt_at, created_at, completed_at)
      select gen_random_uuid(), ${org.id}::uuid, 'message.posted', '{}'::jsonb, 'done'::outbox_status,
        ${ago(120).toISOString()}::timestamptz, ${ago(120).toISOString()}::timestamptz, ${ago(120).toISOString()}::timestamptz
      from generate_series(1, 2000) g
    `);
    await db.execute(sql`analyze outbox`);
    if (!pruneStmt) throw new Error("Missing prune statement");
    const plan = await explainPlan(db, pruneStmt.query, pruneStmt.params);
    expect(plan.join("\n")).not.toMatch(/Seq Scan on outbox\b/);
  });
});
