import { afterEach, describe, expect, test } from "bun:test";
import { createFakeWhatsAppGateway, createMemoryPubSub } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import { createLocalKeyWrapper, type JobDeps } from "../src";
import {
  listPortalClients,
  makeClientLink,
  revokeClientLink,
  upsertPortalClient,
} from "../src/approval-portal-clients";
import { clearCaches, enableCaches } from "../src/cache";
import { calendarRange, findFreeTime } from "../src/calendar";
import { cancelRun } from "../src/cancel";
import { cronTimes, dayClock } from "../src/cron";
import { listDevices, updateComputerDevice } from "../src/devices";
import { claimRelayWorkspace, registerAgentMailRelay } from "../src/mail/agent-mail-relay";
import { haltRoutineRuns, makeWayForRun, ROUTINE_STALL_MS, releaseStalledRoutineRuns } from "../src/routine-firing";
import { ruleOccurrences } from "../src/rrule";
import { runsUsage, runUsageDetail } from "../src/run-usage";
import { teamStatus } from "../src/team-status";
import { runTeamWatch } from "../src/team-watch";
import { usageQueue } from "../src/usage-queue";
import { createWhatsAppAccount, hasOrgWhatsAppAccount, removeWhatsAppAccount } from "../src/whatsapp/accounts";
import { mirrorAgentReply } from "../src/whatsapp/contacts";
import { shareWhatsAppAccount, unshareWhatsAppAccount } from "../src/whatsapp/shared";

let cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  enableCaches(false);
  clearCaches();
  const pending = cleanups;
  cleanups = [];
  for (const fn of pending) await fn();
});

interface QueryStats {
  sql: number;
  waves: number;
  wireBytes: number;
}

function trackDb(pglite: {
  query: (...args: unknown[]) => Promise<unknown>;
  transaction: (cb: (tx: unknown) => Promise<unknown>) => Promise<unknown>;
}) {
  let active = false;
  let sqlCount = 0;
  let waves = 0;
  let wireBytes = 0;
  let waveOpen = false;

  const origQuery = pglite.query.bind(pglite);
  const origTx = pglite.transaction.bind(pglite);

  const run = async (fn: () => Promise<unknown>) => {
    if (!active) return fn();
    sqlCount++;
    if (!waveOpen) {
      waveOpen = true;
      waves++;
      queueMicrotask(() => {
        waveOpen = false;
      });
    }
    const res = (await fn()) as { rows?: unknown[] } | undefined;
    if (res && Array.isArray(res.rows)) {
      wireBytes += Buffer.byteLength(JSON.stringify(res.rows), "utf8");
    }
    return res;
  };

  pglite.query = (...args: unknown[]) => run(() => origQuery(...args));
  pglite.transaction = (cb: (tx: unknown) => Promise<unknown>) =>
    origTx((tx: unknown) => {
      const t = tx as { query: (...args: unknown[]) => Promise<unknown> };
      const origTxQuery = t.query.bind(t);
      const wrapped = Object.create(t, {
        query: { value: (...args: unknown[]) => run(() => origTxQuery(...args)) },
      });
      return cb(wrapped);
    });

  return async <T>(fn: () => Promise<T>): Promise<{ result: T; stats: QueryStats }> => {
    sqlCount = 0;
    waves = 0;
    wireBytes = 0;
    waveOpen = false;
    active = true;
    try {
      const result = await fn();
      return { result, stats: { sql: sqlCount, waves, wireBytes } };
    } finally {
      active = false;
    }
  };
}

async function openDb() {
  const handle = await createTestDatabase();
  cleanups.push(() => handle.close());
  const measure = trackDb(handle.pglite as never);
  return { ...handle, measure };
}

async function seedBase(db: Awaited<ReturnType<typeof createTestDatabase>>["db"], tag: string) {
  const userId = `u-${tag}-${Bun.randomUUIDv7()}`;
  const orgId = Bun.randomUUIDv7();
  const agentId = Bun.randomUUIDv7();
  const channelId = Bun.randomUUIDv7();
  await db.insert(schema.users).values({
    id: userId,
    name: `User ${tag}`,
    email: `${userId}@example.com`,
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await db.insert(schema.organizations).values({
    id: orgId,
    name: `Org ${tag}`,
  });
  await db.insert(schema.organizationMembers).values({ orgId, userId, role: "owner", handle: `u${tag}` });
  await db.insert(schema.orgRoles).values({
    orgId,
    name: "Everyone",
    kind: "everyone",
    position: 99,
    permissions: [
      "read",
      "post",
      "talk_to_agents",
      "manage_agents",
      "manage_routines",
      "manage_connectors",
      "view_usage",
      "configure",
      "administrator",
    ],
  });
  await db.insert(schema.agents).values({
    id: agentId,
    orgId,
    name: `Agent ${tag}`,
    handle: `a${tag}`,
    role: "Worker",
    model: "claude-sonnet-4-6",
    instructions: "X".repeat(12_000),
    ownerUserId: userId,
  });
  await db.insert(schema.channels).values({
    id: channelId,
    orgId,
    kind: "channel",
    name: "general",
    visibility: "public",
  });
  await db.insert(schema.channelMembers).values({ orgId, channelId, userId });
  return { userId, orgId, agentId, channelId };
}

describe("engine query and CPU hot-path regressions", () => {
  test("1. routine-firing & cancel omit multi-MB transcripts and routine prompts while keeping LEFT JOIN nulls", async () => {
    const { db, measure } = await openDb();
    const { userId, orgId, agentId, channelId } = await seedBase(db, "rf");
    const now = new Date();
    const old = new Date(now.getTime() - ROUTINE_STALL_MS - 60_000);
    const bigTranscript = {
      messages: Array.from({ length: 12 }, (_, i) => ({
        role: i % 2 ? "assistant" : "user",
        content: "T".repeat(20_000),
      })),
      waitingForBrain: { code: "plan_limit", plan: "Claude" },
      outage: { noteId: null },
      heldWording: "paused wording",
      roomAsk: { machineId: "m-1" },
    };
    const rid = Bun.randomUUIDv7();
    await db.insert(schema.routines).values({
      id: rid,
      orgId,
      agentId,
      name: "Daily report",
      prompt: "P".repeat(30_000),
      triggerType: "schedule",
      cron: "0 * * * *",
      timezone: "UTC",
      target: { type: "channel", channelId },
      createdByUserId: userId,
      active: true,
    });
    const m1 = Bun.randomUUIDv7();
    const r1 = Bun.randomUUIDv7();
    await db.insert(schema.messages).values({
      id: m1,
      orgId,
      channelId,
      authorType: "person",
      authorUserId: userId,
      body: "brief",
      createdAt: old,
    });
    await db.insert(schema.agentRuns).values({
      id: r1,
      orgId,
      agentId,
      channelId,
      threadRootId: m1,
      triggerMessageId: m1,
      trigger: "mention",
      hop: 1,
      status: "running",
      background: true,
      transcript: bigTranscript,
      createdAt: old,
      updatedAt: old,
    });
    await db.insert(schema.routineRuns).values([
      {
        orgId,
        routineId: rid,
        agentRunId: r1,
        at: old,
        trigger: "schedule",
        status: "started",
        createdAt: old,
      },
      // Unmatched LEFT JOIN row (no agent_run_id) must stay null cleanly.
      {
        orgId,
        routineId: rid,
        agentRunId: null,
        at: new Date(old.getTime() + 1000),
        trigger: "schedule",
        status: "started",
        createdAt: old,
      },
    ]);

    const released = await measure(() => releaseStalledRoutineRuns({ db }, now));
    expect(released.result).toBe(1);
    expect(released.stats.wireBytes).toBeLessThan(16_000);

    // makeWayForRun supersedes waiting_input plan_limit run using projected waitingForBrain key
    const m2 = Bun.randomUUIDv7();
    const r2 = Bun.randomUUIDv7();
    await db.insert(schema.messages).values({
      id: m2,
      orgId,
      channelId,
      authorType: "person",
      authorUserId: userId,
      body: "brief 2",
      createdAt: now,
    });
    await db.insert(schema.agentRuns).values({
      id: r2,
      orgId,
      agentId,
      channelId,
      threadRootId: m2,
      triggerMessageId: m2,
      trigger: "mention",
      hop: 1,
      status: "waiting_input",
      background: true,
      transcript: bigTranscript,
      createdAt: now,
      updatedAt: now,
    });
    const [rr2] = await db
      .insert(schema.routineRuns)
      .values({
        orgId,
        routineId: rid,
        agentRunId: r2,
        at: new Date(now.getTime() - 60_000),
        trigger: "schedule",
        status: "started",
        createdAt: new Date(now.getTime() - 60_000),
      })
      .returning();
    const [rrNext] = await db
      .insert(schema.routineRuns)
      .values({
        orgId,
        routineId: rid,
        at: now,
        trigger: "schedule",
        status: "starting",
        createdAt: now,
      })
      .returning();
    const [routineRow] = await db.select().from(schema.routines).where(eq(schema.routines.id, rid));
    const way = await measure(() => makeWayForRun({ db }, routineRow!, rrNext!, now));
    expect(way.result).toBeNull();
    expect(way.stats.wireBytes).toBeLessThan(16_000);
    const [rr2After] = await db.select().from(schema.routineRuns).where(eq(schema.routineRuns.id, rr2!.id));
    expect(rr2After?.status).toBe("superseded");
    expect(rr2After?.code).toBe("waiting_plan");

    // haltRoutineRuns and cancelRun omit multi-MB transcript
    const m3 = Bun.randomUUIDv7();
    const r3 = Bun.randomUUIDv7();
    await db.insert(schema.messages).values({
      id: m3,
      orgId,
      channelId,
      authorType: "person",
      authorUserId: userId,
      body: "brief 3",
    });
    await db.insert(schema.agentRuns).values({
      id: r3,
      orgId,
      agentId,
      channelId,
      threadRootId: m3,
      triggerMessageId: m3,
      trigger: "mention",
      hop: 1,
      status: "running",
      background: true,
      transcript: bigTranscript,
    });
    await db.insert(schema.routineRuns).values({
      orgId,
      routineId: rid,
      agentRunId: r3,
      at: new Date(now.getTime() + 60_000),
      trigger: "schedule",
      status: "started",
    });
    const halted = await measure(() => haltRoutineRuns({ db }, orgId, rid, { code: "paused" }));
    expect(halted.result).toBeGreaterThanOrEqual(1);
    expect(halted.stats.wireBytes).toBeLessThan(16_000);

    const m4 = Bun.randomUUIDv7();
    const r4 = Bun.randomUUIDv7();
    await db.insert(schema.messages).values({
      id: m4,
      orgId,
      channelId,
      authorType: "person",
      authorUserId: userId,
      body: "ask",
    });
    await db.insert(schema.agentRuns).values({
      id: r4,
      orgId,
      agentId,
      channelId,
      threadRootId: m4,
      triggerMessageId: m4,
      trigger: "mention",
      hop: 1,
      status: "queued",
      transcript: bigTranscript,
    });
    const canceled = await measure(() => cancelRun({ db }, userId, orgId, r4, { tell: false }));
    expect(canceled.result.status).toBe("canceled");
    expect(canceled.stats.wireBytes).toBeLessThan(8_000);
  });

  test("2. runUsageDetail omits tool payloads and runsUsage pushes LIMIT and batches toolCalls", async () => {
    const { db, measure } = await openDb();
    const { userId, orgId, agentId, channelId } = await seedBase(db, "ru");
    const t0 = new Date("2026-06-01T12:00:00Z");
    const runIds: string[] = [];
    for (let i = 0; i < 30; i++) {
      const mId = Bun.randomUUIDv7();
      const rId = Bun.randomUUIDv7();
      runIds.push(rId);
      const t = new Date(t0.getTime() + i * 1000);
      await db.insert(schema.messages).values({
        id: mId,
        orgId,
        channelId,
        authorType: "person",
        authorUserId: userId,
        body: `m ${i}`,
        createdAt: t,
      });
      await db.insert(schema.agentRuns).values({
        id: rId,
        orgId,
        agentId,
        channelId,
        threadRootId: mId,
        triggerMessageId: mId,
        trigger: "mention",
        hop: 1,
        status: "done",
        createdAt: t,
        finishedAt: new Date(t.getTime() + 200),
      });
      await db.insert(schema.usageRecords).values({
        orgId,
        agentId,
        runId: rId,
        kind: "agent",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        requestedModel: "claude-sonnet-4-6",
        inputTokens: 100,
        outputTokens: 50,
        costNanoUsd: 500,
        createdAt: t,
      });
      await db.insert(schema.agentRunSteps).values([
        { orgId, runId: rId, seq: 1, kind: "tool_call", data: { name: "search" } },
        { orgId, runId: rId, seq: 2, kind: "tool_call", data: { name: "read" } },
      ]);
    }
    // Add a run pointing to a non-existent channel to verify deleted-channel exclusion parity
    const ghostMsg = Bun.randomUUIDv7();
    const ghostRun = Bun.randomUUIDv7();
    const ghostTime = new Date(t0.getTime() + 99_000);
    await db.insert(schema.agentRuns).values({
      id: ghostRun,
      orgId,
      agentId,
      channelId: Bun.randomUUIDv7(),
      threadRootId: ghostMsg,
      triggerMessageId: ghostMsg,
      trigger: "mention",
      hop: 1,
      status: "done",
      createdAt: ghostTime,
    });
    await db.insert(schema.usageRecords).values({
      orgId,
      agentId,
      runId: ghostRun,
      kind: "agent",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      requestedModel: "claude-sonnet-4-6",
      inputTokens: 10,
      outputTokens: 10,
      costNanoUsd: 10,
      createdAt: ghostTime,
    });

    const heavyRun = runIds[runIds.length - 1]!;
    await db.insert(schema.agentRunSteps).values([
      {
        orgId,
        runId: heavyRun,
        seq: 10,
        kind: "model_call",
        data: {
          turn: 1,
          model: "claude-sonnet-4-6",
          provider: "anthropic",
          inputTokens: 400,
          outputTokens: 80,
          resumed: true,
          extra: "M".repeat(20_000),
        },
      },
      {
        orgId,
        runId: heavyRun,
        seq: 11,
        kind: "model_call",
        data: {
          turn: 2,
          model: "claude-sonnet-4-6",
          provider: "anthropic",
          inputTokens: 300,
          outputTokens: 60,
          resumed: "fresh",
        },
      },
      {
        orgId,
        runId: heavyRun,
        seq: 12,
        kind: "tool_call",
        data: { name: "fetch_web", input: { body: "I".repeat(50_000) } },
      },
      {
        orgId,
        runId: heavyRun,
        seq: 13,
        kind: "tool_result",
        data: { name: "fetch_web", isError: true, images: 2, contentChars: 60_000, content: "O".repeat(60_000) },
      },
    ]);

    const detail = await measure(() => runUsageDetail(db, userId, orgId, heavyRun));
    expect(detail.stats.wireBytes).toBeLessThan(10_000);
    expect(detail.result.calls).toHaveLength(2);
    expect(detail.result.calls[0]?.resumed).toBe(true);
    // Non-boolean resumed values are omitted (matching jsonb_typeof = 'boolean' parity)
    expect(detail.result.calls[1]?.resumed).toBeUndefined();
    const fetchTool = detail.result.tools.find((t) => t.name === "fetch_web");
    expect(fetchTool).toEqual({ name: "fetch_web", calls: 1, errors: 1, images: 2, resultChars: 60_000 });

    const list = await measure(() =>
      runsUsage(db, userId, orgId, {
        from: new Date("2026-06-01T00:00:00Z"),
        to: new Date("2026-06-02T00:00:00Z"),
        limit: 10,
      }),
    );
    expect(list.result.runs).toHaveLength(10);
    expect(list.result.truncated).toBe(true);
    expect(list.result.runs.some((r) => r.runId === ghostRun)).toBe(false);
    expect(list.result.runs[0]?.toolCalls).toBe(3); // 2 initial + 1 fetch_web
    expect(list.result.runs[1]?.toolCalls).toBe(2);
  });

  test("3. runTeamWatch batches paused routines, problems, and reminders with CASE-safe approval filtering", async () => {
    const { db, measure } = await openDb();
    const { userId, orgId, agentId, channelId } = await seedBase(db, "tw");
    await db.insert(schema.agents).values({
      orgId,
      name: "Doug",
      handle: "doug",
      role: "Right hand",
      model: "claude-sonnet-4-6",
      builtin: "right_hand",
      ownerUserId: userId,
    });
    const now = new Date("2026-06-01T14:00:00Z");
    const pausedAt = new Date(now.getTime() - 2 * 3600_000);
    for (let i = 0; i < 8; i++) {
      const rid = Bun.randomUUIDv7();
      await db.insert(schema.routines).values({
        id: rid,
        orgId,
        agentId,
        name: `Paused ${i}`,
        prompt: "p",
        triggerType: "schedule",
        cron: "0 * * * *",
        timezone: "UTC",
        target: { type: "channel", channelId },
        createdByUserId: userId,
        active: false,
        pausedReason: "failing",
        updatedAt: pausedAt,
      });
      await db.insert(schema.routineRuns).values({
        orgId,
        routineId: rid,
        at: new Date(pausedAt.getTime() - 600_000),
        trigger: "schedule",
        status: "failed",
        code: "error",
        finishedAt: new Date(pausedAt.getTime() - 600_000),
      });
    }
    const askCreated = new Date(now.getTime() - 6 * 3600_000);
    const memberIds: string[] = [];
    for (let i = 0; i < 8; i++) {
      const uid = `tw-reg-${i}`;
      memberIds.push(uid);
      await db.insert(schema.users).values({
        id: uid,
        name: `M ${i}`,
        email: `${uid}@example.com`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await db
        .insert(schema.organizationMembers)
        .values({ orgId, userId: uid, role: "member", handle: `m${i}`, timezone: "UTC" });
      await db.insert(schema.notifications).values({
        orgId,
        userId: uid,
        kind: "agent_question",
        groupKey: `q:${uid}`,
        waiting: true,
        // Non-UUID approvalId on non-approval notification must never throw a UUID cast error
        source: { approvalId: "not-a-uuid" },
        latest: { title: "Question" },
        createdAt: askCreated,
        updatedAt: askCreated,
      });
    }
    // Add an undecidable approval (points to missing approval row) for member 0
    const [undecidable] = await db
      .insert(schema.notifications)
      .values({
        orgId,
        userId: memberIds[0]!,
        kind: "approval",
        groupKey: `ap:missing`,
        waiting: true,
        source: { approvalId: Bun.randomUUIDv7() },
        latest: { title: "Old approval" },
        createdAt: askCreated,
        updatedAt: askCreated,
      })
      .returning();

    const watchDeps = { db, pubsub: createMemoryPubSub() } as unknown as JobDeps;
    await runTeamWatch(watchDeps, orgId, now);
    const [uAfter] = await db.select().from(schema.notifications).where(eq(schema.notifications.id, undecidable!.id));
    expect((uAfter?.latest as { reminder?: unknown })?.reminder).toBe(true);

    // Steady-state repeat tick must stay O(1) in SQL and waves
    const steady = await measure(() => runTeamWatch(watchDeps, orgId, now));
    expect(steady.stats.sql).toBeLessThanOrEqual(20);
    expect(steady.stats.waves).toBeLessThanOrEqual(10);
  });

  test("4. usageQueue resolves mayStop in O(1) memory, batches delegated runs, and batches session windows", async () => {
    const { db, measure } = await openDb();
    const { userId, orgId, agentId, channelId } = await seedBase(db, "uq");
    const viewer = `u-view-${Bun.randomUUIDv7()}`;
    await db.insert(schema.users).values({
      id: viewer,
      name: "Viewer",
      email: `${viewer}@example.com`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(schema.organizationMembers).values({ orgId, userId: viewer, role: "member", handle: "viewer" });
    await db
      .update(schema.orgRoles)
      .set({ permissions: ["read", "post", "talk_to_agents"] })
      .where(eq(schema.orgRoles.orgId, orgId));
    await db.insert(schema.channelMembers).values({ orgId, channelId, userId: viewer });
    await db.insert(schema.conversationSessions).values({
      id: Bun.randomUUIDv7(),
      orgId,
      channelId,
      startedBy: userId,
      startedAt: new Date("2026-06-01T10:00:00Z"),
      heldRunIds: [],
      spans: [],
    });

    const tBase = new Date("2026-06-01T11:00:00Z");
    // 20 runs by owner (viewer mayStop = false) + 2 runs by viewer (mayStop = true)
    const ownerRunIds: string[] = [];
    const viewerRunIds: string[] = [];
    for (let i = 0; i < 22; i++) {
      const mId = Bun.randomUUIDv7();
      const rId = Bun.randomUUIDv7();
      const isViewer = i >= 20;
      if (isViewer) viewerRunIds.push(rId);
      else ownerRunIds.push(rId);
      const t = new Date(tBase.getTime() + i * 1000);
      await db.insert(schema.messages).values({
        id: mId,
        orgId,
        channelId,
        authorType: "person",
        authorUserId: isViewer ? viewer : userId,
        body: `ask ${i}`,
        createdAt: t,
      });
      await db.insert(schema.agentRuns).values({
        id: rId,
        orgId,
        agentId,
        channelId,
        threadRootId: mId,
        triggerMessageId: mId,
        trigger: "mention",
        hop: 1,
        status: "waiting_input",
        transcript: { waitingForBrain: { code: "budget", since: String(t.getTime()) } },
        createdAt: t,
      });
    }
    // Delegated run triggered by an agent message whose parent run belongs to viewer (mayStop = true)
    const delMsg = Bun.randomUUIDv7();
    const delRun = Bun.randomUUIDv7();
    const tDel = new Date(tBase.getTime() + 30_000);
    await db.insert(schema.messages).values({
      id: delMsg,
      orgId,
      channelId,
      authorType: "agent",
      authorAgentId: agentId,
      agentRunId: viewerRunIds[0]!,
      body: "delegated",
      createdAt: tDel,
    });
    await db.insert(schema.agentRuns).values({
      id: delRun,
      orgId,
      agentId,
      channelId,
      threadRootId: delMsg,
      triggerMessageId: delMsg,
      trigger: "mention",
      hop: 2,
      status: "waiting_input",
      transcript: { waitingForBrain: { code: "budget", since: String(tDel.getTime()) } },
      createdAt: tDel,
    });

    const q = await measure(() => usageQueue(db, viewer, orgId, agentId));
    expect(q.result.rows).toHaveLength(23);
    expect(q.stats.sql).toBeLessThanOrEqual(12);
    const byId = new Map(q.result.rows.map((r) => [r.runId, r]));
    expect(byId.get(ownerRunIds[0]!)?.mayStop).toBe(false);
    expect(byId.get(viewerRunIds[0]!)?.mayStop).toBe(true);
    expect(byId.get(delRun)?.mayStop).toBe(true);
  });

  test("5. listPortalClients executes constant 4 SQL in 1 wave with exact link and revoke parity", async () => {
    const { db, measure } = await openDb();
    const { userId, orgId } = await seedBase(db, "pc");
    const deps = { db, publicUrl: "https://portal.example.com", secret: "secret-123" };
    const createdClients = [];
    for (let i = 0; i < 20; i++) {
      createdClients.push(await upsertPortalClient(deps, orgId, { client: `c-${i}`, name: `Client ${i}` }, userId));
    }
    // Rotate link on c-0 and revoke link on c-1
    const rotated = await makeClientLink(deps, orgId, createdClients[0]!.id, userId);
    await revokeClientLink(deps, orgId, "c-1");

    const listed = await measure(() => listPortalClients(deps, orgId));
    expect(listed.result).toHaveLength(20);
    expect(listed.stats.sql).toBe(4);
    expect(listed.stats.waves).toBe(1);
    const c0 = listed.result.find((c) => c.client === "c-0");
    const c1 = listed.result.find((c) => c.client === "c-1");
    expect(c0?.link).toBe(rotated);
    expect(c0?.revoked).toBe(false);
    expect(c1?.link).toBeNull();
    expect(c1?.revoked).toBe(true);
  });

  test("6. calendar busy filters old non-recurring events while keeping recurring series, and calendarRange collapses waves", async () => {
    const { db, measure } = await openDb();
    const { userId, orgId, agentId, channelId } = await seedBase(db, "cal");
    const oldStart = new Date("2025-01-10T10:00:00Z");
    for (let i = 0; i < 30; i++) {
      const eid = Bun.randomUUIDv7();
      const s = new Date(oldStart.getTime() + i * 86_400_000);
      await db.insert(schema.calendarEvents).values({
        id: eid,
        orgId,
        title: `Old ${i}`,
        description: "D".repeat(8_000),
        startAt: s,
        endAt: new Date(s.getTime() + 3600_000),
        timezone: "UTC",
        recurrence: "none",
        channelId,
        createdByType: "person",
        createdById: userId,
      });
      await db.insert(schema.calendarAttendees).values({
        orgId,
        eventId: eid,
        attendeeType: "person",
        attendeeId: userId,
        status: "accepted",
      });
    }
    // Old weekly recurring event that MUST still block Monday 10:00-11:00 UTC in June 2026
    const recId = Bun.randomUUIDv7();
    await db.insert(schema.calendarEvents).values({
      id: recId,
      orgId,
      title: "Weekly Standup",
      description: "D".repeat(8_000),
      startAt: new Date("2025-01-06T10:00:00Z"), // Monday
      endAt: new Date("2025-01-06T11:00:00Z"),
      timezone: "UTC",
      recurrence: "weekly",
      channelId,
      createdByType: "person",
      createdById: userId,
    });
    await db.insert(schema.calendarAttendees).values({
      orgId,
      eventId: recId,
      attendeeType: "person",
      attendeeId: userId,
      status: "accepted",
    });
    for (let i = 0; i < 10; i++) {
      await db.insert(schema.routines).values({
        orgId,
        agentId,
        name: `Routine ${i}`,
        prompt: "R".repeat(15_000),
        triggerType: "schedule",
        cron: "0 9 * * 1-5",
        timezone: "UTC",
        target: { type: "channel", channelId },
        createdByUserId: userId,
        active: true,
      });
    }

    const free = await measure(() =>
      findFreeTime(db, orgId, [{ type: "person", id: userId }], {
        durationMinutes: 60,
        from: new Date("2026-06-08T09:00:00Z"), // Monday
        days: 1,
        timezone: "UTC",
      }),
    );
    expect(free.stats.wireBytes).toBeLessThan(8_000);
    // 10:00-11:00 UTC must NOT be offered as free because the weekly recurring series blocks it
    expect(free.result.some((s) => s.start === "2026-06-08T10:00:00.000Z")).toBe(false);
    expect(free.result.some((s) => s.start === "2026-06-08T09:00:00.000Z")).toBe(true);

    const range = await measure(() =>
      calendarRange({ db }, userId, orgId, "2026-06-08T00:00:00Z", "2026-06-14T23:59:59Z"),
    );
    expect(range.stats.waves).toBeLessThanOrEqual(4);
    expect(range.stats.wireBytes).toBeLessThan(25_000);
    // 10 weekday routines x 5 weekdays in the 7-day range
    expect(range.result.routines).toHaveLength(50);
    expect(range.result.events.some((e) => e.id === recId && e.participants.length === 1 && e.rsvp.length === 1)).toBe(
      true,
    );
  });

  test("7. cron dayClock cache and rrule hoisting preserve exact DST transitions and fresh Date instances", () => {
    // Spring-forward: 2026-03-08 America/New_York (02:30 does not exist -> 03:00 EDT = 07:00Z)
    const sf1 = dayClock(2026, 3, 8, "America/New_York")(2, 30);
    const sf2 = dayClock(2026, 3, 8, "America/New_York")(2, 30);
    expect(sf1).not.toBeNull();
    expect(sf2).not.toBeNull();
    expect(sf1).not.toBe(sf2); // must not share mutable Date instance
    expect(sf1?.getTime()).toBe(sf2?.getTime());
    expect(sf1?.toISOString()).toBe("2026-03-08T07:00:00.000Z");

    // Fall-back: 2026-11-01 America/New_York (01:30 occurs twice -> first occurrence 05:30Z)
    const fb1 = dayClock(2026, 11, 1, "America/New_York")(1, 30);
    const fb2 = dayClock(2026, 11, 1, "America/New_York")(1, 30);
    expect(fb1).not.toBeNull();
    expect(fb2).not.toBeNull();
    expect(fb1).not.toBe(fb2);
    expect(fb1?.toISOString()).toBe("2026-11-01T05:30:00.000Z");
    expect(fb2?.toISOString()).toBe(fb1?.toISOString());

    // Normal day repeated calls match and remain mutation-safe
    const n1 = dayClock(2026, 6, 15, "America/New_York")(9, 0);
    n1?.setUTCFullYear(2000);
    const n2 = dayClock(2026, 6, 15, "America/New_York")(9, 0);
    expect(n2?.toISOString()).toBe("2026-06-15T13:00:00.000Z");

    // São Paulo 2018-11-04 skipped midnight transition (00:00 -> 01:00 BRST = 03:00Z)
    const sp = dayClock(2018, 11, 4, "America/Sao_Paulo")(0, 0);
    expect(sp?.toISOString()).toBe("2018-11-04T03:00:00.000Z");

    // ruleOccurrences + cronTimes across spring-forward week
    const occ = ruleOccurrences(
      {
        freq: "weekly",
        interval: 1,
        byWeekday: ["SU", "MO"],
        times: ["09:00"],
        timezone: "America/New_York",
        start: "2026-03-01",
        until: "2026-03-16",
      },
      new Date("2026-03-01T00:00:00Z"),
      new Date("2026-03-16T23:59:59Z"),
      20,
    );
    expect(occ.map((d) => d.toISOString())).toEqual([
      "2026-03-01T14:00:00.000Z", // EST (-5)
      "2026-03-02T14:00:00.000Z", // EST (-5)
      "2026-03-08T13:00:00.000Z", // EDT (-4) after spring-forward
      "2026-03-09T13:00:00.000Z", // EDT (-4)
      "2026-03-15T13:00:00.000Z",
      "2026-03-16T13:00:00.000Z",
    ]);
    const cron = cronTimes(
      "0 9 * * 0,1",
      "America/New_York",
      new Date("2026-03-01T00:00:00Z"),
      new Date("2026-03-10T00:00:00Z"),
    );
    expect([...cron].map((d) => d.toISOString())).toEqual([
      "2026-03-01T14:00:00.000Z",
      "2026-03-02T14:00:00.000Z",
      "2026-03-08T13:00:00.000Z",
      "2026-03-09T13:00:00.000Z",
    ]);
  });

  test("8. teamStatus projects 9 agent columns, batches runsForPerson and handles non-boolean meta.reminder", async () => {
    const { db, measure } = await openDb();
    const { userId, orgId, agentId, channelId } = await seedBase(db, "ts");
    const extraAgents: string[] = [];
    for (let i = 0; i < 15; i++) {
      const aid = Bun.randomUUIDv7();
      extraAgents.push(aid);
      await db.insert(schema.agents).values({
        id: aid,
        orgId,
        name: `Worker ${i}`,
        handle: `w${i}`,
        role: "Worker",
        model: "claude-sonnet-4-6",
        instructions: "I".repeat(12_000),
        ownerUserId: userId,
      });
    }
    const dmId = Bun.randomUUIDv7();
    await db
      .insert(schema.channels)
      .values({ id: dmId, orgId, name: "dm", kind: "dm", dmKey: `a:${agentId}:a:${extraAgents[0]}` });
    const pMsg = Bun.randomUUIDv7();
    const pRun = Bun.randomUUIDv7();
    await db.insert(schema.messages).values({
      id: pMsg,
      orgId,
      channelId,
      authorType: "person",
      authorUserId: userId,
      body: "start",
    });
    await db.insert(schema.agentRuns).values({
      id: pRun,
      orgId,
      agentId,
      channelId,
      threadRootId: pMsg,
      triggerMessageId: pMsg,
      trigger: "mention",
      hop: 1,
      status: "done",
    });
    // 10 DM runs rooted in userId + 1 app-without-id steered by userId + non-boolean meta.reminder
    for (let i = 0; i < 10; i++) {
      const mId = Bun.randomUUIDv7();
      const rId = Bun.randomUUIDv7();
      await db.insert(schema.messages).values({
        id: mId,
        orgId,
        channelId: dmId,
        authorType: "agent",
        authorAgentId: agentId,
        agentRunId: pRun,
        meta: i === 0 ? { reminder: { note: "non-boolean" } } : {},
        body: `consult ${i}`,
      });
      await db.insert(schema.agentRuns).values({
        id: rId,
        orgId,
        agentId: extraAgents[i]!,
        channelId: dmId,
        threadRootId: mId,
        triggerMessageId: mId,
        trigger: "mention",
        hop: 2,
        status: "running",
      });
      await db.insert(schema.agentQuestions).values({
        orgId,
        runId: rId,
        agentId: extraAgents[i]!,
        channelId: dmId,
        toolUseId: `tu-${i}`,
        text: `Q ${i}`,
        status: "open",
        expiresAt: new Date(Date.now() + 3600_000),
      });
    }
    const appMsg = Bun.randomUUIDv7();
    const appRun = Bun.randomUUIDv7();
    await db.insert(schema.messages).values({
      id: appMsg,
      orgId,
      channelId: dmId,
      authorType: "app",
      meta: {}, // no app.id -> unattended -> steeredBy applies
      body: "app",
    });
    await db.insert(schema.agentRuns).values({
      id: appRun,
      orgId,
      agentId: extraAgents[10]!,
      channelId: dmId,
      threadRootId: appMsg,
      triggerMessageId: appMsg,
      trigger: "mention",
      hop: 1,
      status: "running",
      transcript: { steeredBy: userId },
    });

    const status = await measure(() => teamStatus(db, orgId, userId));
    expect(status.stats.wireBytes).toBeLessThan(40_000);
    expect(status.stats.sql).toBeLessThanOrEqual(25);
    expect(status.result).toContain("10 questions from agents, unanswered");
  });

  test("9. mirrorAgentReply caches non-WhatsApp orgs and invalidates on connect, share, unshare, and remove", async () => {
    const { db, measure } = await openDb();
    const { userId, orgId, agentId, channelId } = await seedBase(db, "wa1");
    const org2 = Bun.randomUUIDv7();
    await db.insert(schema.organizations).values({ id: org2, name: "Org WA 2" });
    await db.insert(schema.organizationMembers).values({ orgId: org2, userId, role: "owner", handle: "uwa2" });

    enableCaches(true);
    clearCaches();

    const msg = {
      id: Bun.randomUUIDv7(),
      orgId,
      channelId,
      threadId: null,
      authorType: "agent" as const,
      authorAgentId: agentId,
      body: "Reply",
      createdAt: new Date(),
    };
    const res = await measure(async () => {
      for (let i = 0; i < 20; i++) {
        await mirrorAgentReply({ db, gateway: null, keyWrappers: [], hookBase: "" }, msg);
      }
    });
    expect(res.stats.sql).toBe(1);
    expect(await hasOrgWhatsAppAccount(db, orgId)).toBe(false);
    expect(await hasOrgWhatsAppAccount(db, org2)).toBe(false);

    // Connecting a WhatsApp account invalidates orgId's negative cache
    const fakeGateway = createFakeWhatsAppGateway();
    const keyWrapper = createLocalKeyWrapper("test-secret-for-whatsapp-regression");
    const created = await createWhatsAppAccount(
      { db, gateway: fakeGateway, keyWrappers: [keyWrapper], hookBase: "https://example.com" },
      userId,
      orgId,
      { label: "Main" },
    );
    expect(await hasOrgWhatsAppAccount(db, orgId)).toBe(true);

    // Sharing into org2 invalidates org2's negative cache
    await shareWhatsAppAccount({ db }, userId, orgId, created.id, org2);
    expect(await hasOrgWhatsAppAccount(db, org2)).toBe(true);

    // Unsharing from org2 invalidates org2's positive cache
    await unshareWhatsAppAccount({ db }, userId, orgId, created.id, org2);
    expect(await hasOrgWhatsAppAccount(db, org2)).toBe(false);

    // Re-share and then delete account -> invalidates BOTH orgId and org2
    await shareWhatsAppAccount({ db }, userId, orgId, created.id, org2);
    expect(await hasOrgWhatsAppAccount(db, org2)).toBe(true);
    await removeWhatsAppAccount(
      { db, gateway: fakeGateway, keyWrappers: [keyWrapper], hookBase: "https://example.com" },
      userId,
      orgId,
      created.id,
    );
    expect(await hasOrgWhatsAppAccount(db, orgId)).toBe(false);
    expect(await hasOrgWhatsAppAccount(db, org2)).toBe(false);
  });

  test("10. claimRelayWorkspace resolves free candidate in 2 SQL queries across taken parts", async () => {
    const { db, measure } = await openDb();
    const otherReg = await registerAgentMailRelay(db, { publicUrl: "https://other.example.com" });
    const reg = await registerAgentMailRelay(db, { publicUrl: "https://self.example.com" });
    const [inst] = await db
      .select()
      .from(schema.agentMailRelayInstallations)
      .where(eq(schema.agentMailRelayInstallations.id, reg.instanceId));
    for (let i = 0; i < 30; i++) {
      await db.insert(schema.agentMailRelayWorkspaces).values({
        installationId: otherReg.instanceId,
        remoteOrgId: Bun.randomUUIDv7(),
        workspacePart: i === 0 ? "acme" : `acme${i + 1}`,
      });
    }
    const targetOrg = Bun.randomUUIDv7();
    const peek = await measure(() => claimRelayWorkspace(db, inst!, { orgId: targetOrg, name: "Acme", make: false }));
    expect(peek.result.workspacePart).toBe("acme31");
    expect(peek.stats.sql).toBe(2);
    expect(peek.stats.waves).toBe(2);

    const made = await claimRelayWorkspace(db, inst!, { orgId: targetOrg, name: "Acme", make: true });
    expect(made.workspacePart).toBe("acme31");
    const repeat = await claimRelayWorkspace(db, inst!, { orgId: targetOrg, name: "Acme", make: true });
    expect(repeat.workspacePart).toBe("acme31");
  });

  test("11. listDevices collapses waves to <=3 and deviceOf scopes to target machineId while keeping shareInternet", async () => {
    const { db, measure } = await openDb();
    const { userId, orgId, agentId } = await seedBase(db, "dev");
    const machineIds: string[] = [];
    for (let i = 0; i < 15; i++) {
      const mid = Bun.randomUUIDv7();
      machineIds.push(mid);
      await db.insert(schema.machines).values({
        id: mid,
        orgId,
        name: `Mac ${i}`,
        kind: i === 0 ? "managed" : "connected",
        os: "darwin",
        arch: "arm64",
        hostname: `mac-${i}.local`,
        tokenHash: `h-${i}-${mid}`,
        pairedByUserId: userId,
        online: true,
        lastSeenAt: new Date(),
      });
      await db.insert(schema.machinePhones).values({
        orgId,
        machineId: mid,
        platform: "ios",
        kind: "device",
        serial: `ser-${i}`,
        name: `iPhone ${i}`,
        model: "iPhone 15",
        osVersion: "18.0",
        ownerUserId: userId,
        holder: i === 1 ? { runId: null, agentId, userId, since: new Date().toISOString() } : null,
        lastSeenAt: new Date(),
      });
    }

    const listed = await measure(() => listDevices(db, orgId, userId));
    expect(listed.result.devices).toHaveLength(15);
    expect(listed.stats.waves).toBeLessThanOrEqual(3);

    const updated = await measure(() =>
      updateComputerDevice({ db }, userId, orgId, machineIds[1]!, { name: "Mac 1 Updated" }),
    );
    expect(updated.result.name).toBe("Mac 1 Updated");
    expect(updated.result.shareInternet).not.toBeNull();
    expect(updated.result.phones).toHaveLength(1);
    expect(updated.result.phones[0]?.status).toMatchObject({
      kind: "in_use",
      userName: "User dev",
      agentName: "Agent dev",
    });
    expect(updated.stats.wireBytes).toBeLessThan(6_000);
  });
});
